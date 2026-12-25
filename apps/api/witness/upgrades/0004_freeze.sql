-- Version 4: stopping and putting records back are two things. One operator can stop everything, and that is all one can
-- do. It takes two to go on, to put records back, and to give up a response. The API can no longer end a hold by calling
-- a payment void, nor decide a refund before the payer had 30 days to collect the response.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

UPDATE canon_witness.state SET version = 4;

-- While this is set no epoch can begin, so nothing is registered or decided.
ALTER TABLE canon_witness.state ADD COLUMN frozen boolean NOT NULL DEFAULT false;
-- Two operators gave up the response. What is left is a refund, or `void` if the payment is undone.
ALTER TABLE canon_witness.payments ADD COLUMN closed boolean NOT NULL DEFAULT false;
-- What an import would put back: a line for each record, with its kind, key and data, separated by tabs.
CREATE TABLE canon_witness.proposals (id bigint PRIMARY KEY REFERENCES canon_witness.approvals (id), records text NOT NULL);

-- What the API has to be told about a payment.
CREATE FUNCTION canon_witness._held(p canon_witness.payments) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(p.held, CASE WHEN p.closed AND p.decision IS NULL THEN 'closed' END)
$$;

-- ----------------------------------------------------------------------------------------------------------- the API

-- As before, and never while frozen.
CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this API needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  IF s.server IS NULL THEN UPDATE canon_witness.state SET server = canon_witness._server();
  ELSIF s.server <> canon_witness._server() THEN RAISE EXCEPTION 'the witness restarted, was restored or was promoted' USING ERRCODE = 'CW001'; END IF;
  IF s.holder <> p_holder AND s.lease_until > clock_timestamp() THEN RAISE EXCEPTION 'another instance decides payments' USING ERRCODE = 'CW002'; END IF;
  IF EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'open' AND h.key = p_epoch) THEN RAISE EXCEPTION 'an epoch cannot be used twice'; END IF;
  UPDATE canon_witness.payments SET held = 'cold start' WHERE decision IS NULL AND held IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE canon_witness.state SET holder = p_holder, epoch = p_epoch, lease_until = clock_timestamp() + interval '10 seconds';
  PERFORM canon_witness._append('open', p_epoch, n::text, 'api');
  RETURN QUERY SELECT t.deployment, t.seq, t.head, n, t.min_valid_before, extract(epoch FROM clock_timestamp())::double precision * 1000 FROM canon_witness.state t;
END $$;

-- As before, and says when operators gave up the response.
CREATE OR REPLACE FUNCTION canon_witness.register(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_valid_before bigint, p_terms text, p_new boolean)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments; s canon_witness.state;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN
    IF NOT p_new THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
    SELECT * INTO STRICT s FROM canon_witness.state;
    IF p_valid_before <= s.min_valid_before THEN RAISE EXCEPTION 'the authorization may be from before a loss of records' USING ERRCODE = 'CW005'; END IF;
    IF p_valid_before > extract(epoch FROM clock_timestamp()) + 900 THEN RAISE EXCEPTION 'the authorization is valid for more than 900 seconds' USING ERRCODE = 'CW005'; END IF;
    INSERT INTO canon_witness.payments (key, epoch, valid_before, terms) VALUES (p_key, p_epoch, p_valid_before, p_terms);
    PERFORM canon_witness._append('register', p_key, p_valid_before || ' ' || p_epoch || ' ' || p_terms, 'api');
  ELSIF p.valid_before <> p_valid_before OR p.terms <> p_terms THEN RAISE EXCEPTION 'the record of this payment has other terms' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, canon_witness._held(p) FROM canon_witness.state t;
END $$;

-- The one final decision. Nothing at all is decided about a held payment, `void` included: the API says that a payment
-- was never made, and the witness cannot check it, so that must not end a hold. A refund takes two operators who gave up
-- the response, or 30 days by the witness's own clock.
CREATE OR REPLACE FUNCTION canon_witness.decide(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_decision text, p_content_hash text)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
  IF p.decision IS NULL AND p.held IS NULL AND NOT (p_decision = 'void' AND p.late_transaction IS NOT NULL) AND NOT (p_decision = 'response' AND p.closed) THEN
    IF p_decision = 'refund' AND NOT p.closed
      AND (SELECT min(h.at) FROM canon_witness.history h WHERE h.key = p_key AND h.kind IN ('register', 'late')) > clock_timestamp() - interval '30 days' THEN
      RAISE EXCEPTION 'the payer can still collect the response' USING ERRCODE = 'CW013';
    END IF;
    UPDATE canon_witness.payments SET decision = p_decision, content_hash = p_content_hash WHERE key = p_key RETURNING * INTO p;
    PERFORM canon_witness._append('decide', p_key, p_decision || ' ' || coalesce(p_content_hash, ''), 'api');
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, canon_witness._held(p) FROM canon_witness.state t;
END $$;

-- --------------------------------------------------------------------------------------------------------- operators

DROP FUNCTION canon_witness.status();
CREATE FUNCTION canon_witness.status() RETURNS TABLE (deployment text, seq bigint, head text, epoch text, holder text, lease_until timestamptz, confirmed_server text, current_server text,
  require_standby boolean, standbys bigint, min_valid_before bigint, held bigint, undecided bigint, frozen boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.deployment, s.seq, s.head, s.epoch, s.holder, s.lease_until, s.server, canon_witness._server(), s.require_standby,
    (SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')), s.min_valid_before,
    (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND payments.held IS NOT NULL), (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL), s.frozen
  FROM canon_witness.state s
$$;

DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text, closed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash, p.closed FROM canon_witness.payments p WHERE p.key = p_key
$$;

-- Ends the API's epoch, holds what is undecided, and lets no other epoch begin. One operator may do this, because it only
-- stops things: a payment that is held already keeps its reason, and nothing is put back or decided.
CREATE FUNCTION canon_witness.freeze(p_version integer, p_reason text DEFAULT '') RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this command needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.frozen THEN RETURN 0; END IF;
  UPDATE canon_witness.payments SET held = 'frozen' WHERE decision IS NULL AND held IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE canon_witness.state SET frozen = true, epoch = NULL, holder = NULL, lease_until = '-infinity';
  PERFORM canon_witness._append('freeze', '', n || ' ' || p_reason, session_user);
  RETURN n;
END $$;

-- Puts records back, all of them or none. One that differs in any way from what is here refuses everything.
-- Give it the actor as `text`: `session_user` sorts by other rules, and then no key would be looked up in its index.
-- Without the setting, Postgres plans for the few rows there are at first, and then reads all of them for each record.
CREATE FUNCTION canon_witness._import(p_records text, p_actor text) RETURNS bigint LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE line text; kind text; k text; d text; f text[]; p canon_witness.payments; n bigint := 0; s canon_witness.state;
BEGIN
  SELECT * INTO STRICT s FROM canon_witness.state FOR UPDATE;
  FOR line IN SELECT l.line FROM string_to_table(p_records, E'\n') WITH ORDINALITY l (line, i) WHERE p_records <> '' ORDER BY l.i LOOP
    f := string_to_array(line, E'\t');
    IF cardinality(f) <> 3 THEN RAISE EXCEPTION 'this is not a record: %', left(line, 100) USING ERRCODE = 'CW012'; END IF;
    kind := f[1]; k := f[2]; d := f[3];
    IF NOT coalesce(k <> '' AND CASE kind WHEN 'register' THEN d ~ '^\d{1,18} \S+ \S+$' WHEN 'late' THEN d ~ '^\d{1,18} \S+ \S+ 0x[0-9a-f]{64} \d{1,9} \d{1,18} 0x[0-9a-f]{64}$'
      WHEN 'decide' THEN d ~ '^(response \S+|refund |void )$' WHEN 'correct' THEN d ~ '^\S+ \S+$' END, false) THEN
      RAISE EXCEPTION 'this is not a record: %', left(line, 100) USING ERRCODE = 'CW012';
    END IF;
    p := canon_witness._payment(k);
    f := string_to_array(d, ' ');
    IF kind = 'register' THEN
      IF p.key IS NOT NULL THEN
        IF p.late_transaction IS NOT NULL OR concat_ws(' ', p.valid_before, p.epoch, p.terms) <> d THEN RAISE EXCEPTION 'payment % is on record with other terms', k USING ERRCODE = 'CW010'; END IF;
        CONTINUE;
      END IF;
      INSERT INTO canon_witness.payments (key, valid_before, epoch, terms) VALUES (k, f[1]::bigint, f[2], f[3]);
    ELSIF kind = 'late' THEN
      IF p.key IS NOT NULL THEN
        -- It can have been registered late again, in another epoch, and is the same record all the same.
        IF p.late_transaction IS NULL OR concat_ws(' ', p.valid_before, p.terms, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash) <> concat_ws(' ', f[1], f[3], f[4], f[5], f[6], f[7]) THEN
          RAISE EXCEPTION 'payment % is on record with other evidence', k USING ERRCODE = 'CW010';
        END IF;
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM canon_witness.payments o WHERE o.late_transaction = f[4] AND o.late_log_index = f[5]::integer) THEN
        RAISE EXCEPTION 'payment %: this transfer paid for another call', k USING ERRCODE = 'CW010';
      END IF;
      INSERT INTO canon_witness.payments (key, valid_before, epoch, terms, held, late_transaction, late_log_index, late_block, late_block_hash)
        VALUES (k, f[1]::bigint, f[2], f[3], 'unregistered', f[4], f[5]::integer, f[6]::bigint, f[7]);
    ELSIF p.key IS NULL THEN RAISE EXCEPTION 'payment % is not on record, so nothing can have been decided about it', k USING ERRCODE = 'CW012';
    ELSIF kind = 'decide' THEN
      IF p.decision IS NOT NULL THEN
        IF p.decision || ' ' || coalesce(p.content_hash, '') <> d THEN RAISE EXCEPTION 'payment % was decided twice, differently', k USING ERRCODE = 'CW010'; END IF;
        CONTINUE;
      END IF;
      IF (f[1] = 'void' AND p.late_transaction IS NOT NULL) OR (f[1] = 'response' AND p.closed) THEN RAISE EXCEPTION 'payment %: this decision contradicts its record', k USING ERRCODE = 'CW010'; END IF;
      UPDATE canon_witness.payments SET decision = f[1], content_hash = nullif(f[2], ''), held = NULL WHERE key = k;
    ELSE
      IF p.decision IS DISTINCT FROM 'response' THEN RAISE EXCEPTION 'payment % has no response to correct', k USING ERRCODE = 'CW010'; END IF;
      IF p.correction_hash IS NOT NULL THEN
        IF p.corrected_transaction || ' ' || p.correction_hash <> d THEN RAISE EXCEPTION 'payment % was corrected twice, differently', k USING ERRCODE = 'CW010'; END IF;
        CONTINUE;
      END IF;
      UPDATE canon_witness.payments SET corrected_transaction = f[1], correction_hash = f[2] WHERE key = k;
    END IF;
    n := n + 1;
    -- As _append does it, but with one change of the state in the end, so that many records do not take ever longer.
    s.seq := s.seq + 1;
    s.head := encode(sha256(convert_to(s.head || E'\n' || s.seq || E'\n' || kind || E'\n' || k || E'\n' || d, 'UTF8')), 'hex');
    INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) VALUES (s.seq, s.head, kind, k, d, p_actor);
  END LOOP;
  UPDATE canon_witness.state SET seq = s.seq, head = s.head;
  RETURN n;
END $$;

-- The first of two operators says what to put back. Another has to arrive at the same records from a copy of their own.
CREATE FUNCTION canon_witness.propose_import(p_version integer, p_seq bigint, p_head text, p_records text) RETURNS TABLE (id bigint, digest text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint; d text := encode(sha256(convert_to(p_records, 'UTF8')), 'hex'); me text := session_user;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this command needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF NOT s.frozen THEN RAISE EXCEPTION 'records can be put back only while everything is stopped: freeze it first' USING ERRCODE = 'CW014'; END IF;
  IF s.seq <> p_seq OR s.head <> p_head THEN RAISE EXCEPTION 'the history changed: look again' USING ERRCODE = 'CW004'; END IF;
  -- Does all of it, and undoes it, so that a contradiction shows at once.
  BEGIN
    PERFORM canon_witness._import(p_records, me);
    RAISE EXCEPTION 'undo' USING ERRCODE = 'CW099';
  EXCEPTION WHEN SQLSTATE 'CW099' THEN NULL;
  END;
  INSERT INTO canon_witness.approvals (action, target, detail, requested_by) VALUES ('import', d, p_seq || ' ' || p_head || ' ' || canon_witness._server() || ' ', session_user) RETURNING approvals.id INTO n;
  INSERT INTO canon_witness.proposals VALUES (n, p_records);
  RETURN QUERY SELECT n, d;
END $$;

-- `confirm`: nothing was lost up to this entry. `release`: one payment was investigated, and may be decided as usual.
-- `close`: the response of one payment is given up. `refund`: one payment that was decided for a refund may be paid back.
-- `resume`: nothing is missing, so the stop can end.
CREATE OR REPLACE FUNCTION canon_witness.request(p_action text, p_target text, p_seq bigint, p_head text, p_note text DEFAULT '') RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_action NOT IN ('confirm', 'release', 'refund', 'close', 'resume') THEN RAISE EXCEPTION 'unknown action %', p_action; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = p_seq AND h.head = p_head) AND p_seq <> 0 THEN RAISE EXCEPTION 'the witness does not have this history' USING ERRCODE = 'CW004'; END IF;
  IF p_action = 'confirm' AND s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments. Use resume' USING ERRCODE = 'CW014'; END IF;
  IF p_action = 'resume' AND NOT s.frozen THEN RAISE EXCEPTION 'nothing is stopped'; END IF;
  IF p_action = 'resume' AND (s.seq <> p_seq OR s.head <> p_head) THEN RAISE EXCEPTION 'the history changed: look again' USING ERRCODE = 'CW004'; END IF;
  IF p_action = 'release' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NOT NULL AND decision IS NULL) THEN RAISE EXCEPTION 'this payment is not held'; END IF;
  IF p_action = 'close' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NULL AND decision IS NULL AND NOT closed) THEN RAISE EXCEPTION 'this payment is held, decided or closed already, or not on record'; END IF;
  IF p_action = 'refund' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND decision = 'refund') THEN RAISE EXCEPTION 'no refund was decided for this payment'; END IF;
  INSERT INTO canon_witness.approvals (action, target, detail, requested_by) VALUES (p_action, p_target, p_seq || ' ' || p_head || ' ' || canon_witness._server() || ' ' || p_note, session_user) RETURNING id INTO n;
  RETURN n;
END $$;

-- `p_digest` is what the second operator found for an import.
DROP FUNCTION canon_witness.approve(bigint);
CREATE FUNCTION canon_witness.approve(p_id bigint, p_digest text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_witness.state := canon_witness._lock(); a canon_witness.approvals; n bigint := 0; h bigint; at_seq bigint; me text := session_user;
BEGIN
  SELECT * INTO a FROM canon_witness.approvals WHERE id = p_id AND approved_by IS NULL FOR UPDATE;
  IF a.id IS NULL THEN RAISE EXCEPTION 'nothing with this number waits for approval'; END IF;
  IF a.requested_by = session_user THEN RAISE EXCEPTION 'another person has to approve this' USING ERRCODE = 'CW009'; END IF;
  -- What was requested must still describe this server and this history.
  IF split_part(a.detail, ' ', 3) <> canon_witness._server() THEN RAISE EXCEPTION 'the witness changed since the request: look again and make a new one' USING ERRCODE = 'CW001'; END IF;
  at_seq := split_part(a.detail, ' ', 1)::bigint;
  IF at_seq <> 0 AND NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = at_seq AND h.head = split_part(a.detail, ' ', 2)) THEN
    RAISE EXCEPTION 'the witness does not have this history any more' USING ERRCODE = 'CW004';
  END IF;
  IF a.action IN ('import', 'resume') AND (NOT s.frozen OR s.seq <> at_seq) THEN RAISE EXCEPTION 'the history changed since the request: look again and make a new one' USING ERRCODE = 'CW004'; END IF;
  IF a.action = 'confirm' AND s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments. Use resume' USING ERRCODE = 'CW014'; END IF;
  IF a.action IN ('release', 'close') AND EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.key = a.target AND h.seq > at_seq) THEN
    RAISE EXCEPTION 'something happened to this payment since the request: look again and make a new one' USING ERRCODE = 'CW004';
  END IF;
  UPDATE canon_witness.approvals SET approved_by = session_user, approved_at = clock_timestamp() WHERE id = p_id;
  IF a.action = 'confirm' THEN
    UPDATE canon_witness.state SET server = canon_witness._server();
    -- Only what was held when the request was made: the API may have started again since.
    UPDATE canon_witness.payments p SET held = NULL WHERE p.held = 'cold start' AND p.decision IS NULL
      AND NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'open' AND h.seq > at_seq);
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'release' THEN
    UPDATE canon_witness.payments p SET held = NULL WHERE p.key = a.target AND p.decision IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'close' THEN
    UPDATE canon_witness.payments p SET closed = true WHERE p.key = a.target AND p.decision IS NULL AND p.held IS NULL AND NOT p.closed;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN RAISE EXCEPTION 'this payment is held, or was decided meanwhile'; END IF;
  ELSIF a.action = 'resume' THEN
    UPDATE canon_witness.payments p SET held = NULL WHERE p.held IN ('frozen', 'cold start') AND p.decision IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    UPDATE canon_witness.state SET frozen = false, server = canon_witness._server();
  ELSIF a.action = 'import' THEN
    IF p_digest IS DISTINCT FROM a.target THEN RAISE EXCEPTION 'your own copy gives other records than were proposed' USING ERRCODE = 'CW015'; END IF;
    n := canon_witness._import((SELECT records FROM canon_witness.proposals WHERE id = p_id), me);
    -- What else was lost nobody knows. So each payment without a decision waits for its own release, and no authorization
    -- that could have been seen before is accepted again: each lasts at most 900 seconds, and clocks may differ by 60.
    UPDATE canon_witness.payments SET held = 'quarantine' WHERE decision IS NULL AND held IS DISTINCT FROM 'unregistered';
    SELECT count(*) INTO h FROM canon_witness.payments WHERE decision IS NULL;
    UPDATE canon_witness.state t SET server = canon_witness._server(), min_valid_before = greatest(t.min_valid_before, ceil(extract(epoch FROM clock_timestamp()))::bigint + 960);
    PERFORM canon_witness._append('import', a.target, a.requested_by || ' ' || n || ' ' || h, session_user);
    RETURN n || ' records put back, ' || h || ' payments held';
  END IF;
  PERFORM canon_witness._append(a.action, a.target, a.requested_by || ' ' || n || ' ' || split_part(a.detail, ' ', 4), session_user);
  RETURN CASE a.action WHEN 'refund' THEN 'refund approved for ' || a.target WHEN 'close' THEN 'the response is given up for ' || a.target ELSE a.action || ': ' || n || ' payments are no longer held' END;
END $$;

-- One login could put back decisions that were never made. `freeze`, and an import by two, take its place.
DROP FUNCTION canon_witness.quarantine(jsonb, integer);

REVOKE ALL ON canon_witness.proposals FROM PUBLIC;
REVOKE ALL ON FUNCTION canon_witness._held, canon_witness._import, canon_witness.status, canon_witness.payment, canon_witness.freeze, canon_witness.propose_import, canon_witness.approve FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.status, canon_witness.payment, canon_witness.freeze, canon_witness.propose_import, canon_witness.approve TO canon_witness_operator;
