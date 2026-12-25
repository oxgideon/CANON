-- Undoes version 4. `witness downgrade` runs this in one transaction, and only while the API has written nothing since the
-- upgrade, and operators have stopped, put back and closed nothing.

DO $$ BEGIN
  IF (SELECT frozen FROM canon_witness.state) OR EXISTS (SELECT 1 FROM canon_witness.payments WHERE closed) OR EXISTS (SELECT 1 FROM canon_witness.proposals)
    OR EXISTS (SELECT 1 FROM canon_witness.approvals WHERE action NOT IN ('confirm', 'release', 'refund')) THEN
    RAISE EXCEPTION 'version 3 does not know what operators asked for since the upgrade';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this API needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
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
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

CREATE OR REPLACE FUNCTION canon_witness.decide(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_decision text, p_content_hash text)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
  IF p.decision IS NULL AND (p.held IS NULL OR p_decision = 'void') AND NOT (p_decision = 'void' AND p.late_transaction IS NOT NULL) THEN
    UPDATE canon_witness.payments SET decision = p_decision, content_hash = p_content_hash, held = NULL WHERE key = p_key RETURNING * INTO p;
    PERFORM canon_witness._append('decide', p_key, p_decision || ' ' || coalesce(p_content_hash, ''), 'api');
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

DROP FUNCTION canon_witness.status();
CREATE FUNCTION canon_witness.status() RETURNS TABLE (deployment text, seq bigint, head text, epoch text, holder text, lease_until timestamptz, confirmed_server text, current_server text,
  require_standby boolean, standbys bigint, min_valid_before bigint, held bigint, undecided bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.deployment, s.seq, s.head, s.epoch, s.holder, s.lease_until, s.server, canon_witness._server(), s.require_standby,
    (SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')), s.min_valid_before,
    (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND payments.held IS NOT NULL), (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL)
  FROM canon_witness.state s
$$;

DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash FROM canon_witness.payments p WHERE p.key = p_key
$$;

CREATE OR REPLACE FUNCTION canon_witness.request(p_action text, p_target text, p_seq bigint, p_head text, p_note text DEFAULT '') RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE n bigint;
BEGIN
  PERFORM canon_witness._lock();
  IF p_action NOT IN ('confirm', 'release', 'refund') THEN RAISE EXCEPTION 'unknown action %', p_action; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = p_seq AND h.head = p_head) AND p_seq <> 0 THEN RAISE EXCEPTION 'the witness does not have this history' USING ERRCODE = 'CW004'; END IF;
  IF p_action = 'release' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NOT NULL AND decision IS NULL) THEN RAISE EXCEPTION 'this payment is not held'; END IF;
  IF p_action = 'refund' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND decision = 'refund') THEN RAISE EXCEPTION 'no refund was decided for this payment'; END IF;
  INSERT INTO canon_witness.approvals (action, target, detail, requested_by) VALUES (p_action, p_target, p_seq || ' ' || p_head || ' ' || canon_witness._server() || ' ' || p_note, session_user) RETURNING id INTO n;
  RETURN n;
END $$;

DROP FUNCTION canon_witness.approve(bigint, text);
CREATE FUNCTION canon_witness.approve(p_id bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE a canon_witness.approvals; n bigint := 0;
BEGIN
  PERFORM canon_witness._lock();
  SELECT * INTO a FROM canon_witness.approvals WHERE id = p_id AND approved_by IS NULL FOR UPDATE;
  IF a.id IS NULL THEN RAISE EXCEPTION 'nothing with this number waits for approval'; END IF;
  IF a.requested_by = session_user THEN RAISE EXCEPTION 'another person has to approve this' USING ERRCODE = 'CW009'; END IF;
  -- What was requested must still describe this server and this history.
  IF split_part(a.detail, ' ', 3) <> canon_witness._server() THEN RAISE EXCEPTION 'the witness changed since the request: look again and make a new one' USING ERRCODE = 'CW001'; END IF;
  IF split_part(a.detail, ' ', 1) <> '0' AND NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = split_part(a.detail, ' ', 1)::bigint AND h.head = split_part(a.detail, ' ', 2)) THEN
    RAISE EXCEPTION 'the witness does not have this history any more' USING ERRCODE = 'CW004';
  END IF;
  UPDATE canon_witness.approvals SET approved_by = session_user, approved_at = clock_timestamp() WHERE id = p_id;
  IF a.action = 'confirm' THEN
    UPDATE canon_witness.state SET server = canon_witness._server();
    -- Only what was held when the request was made: the API may have started again since.
    UPDATE canon_witness.payments p SET held = NULL WHERE p.held = 'cold start' AND p.decision IS NULL
      AND NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'open' AND h.seq > split_part(a.detail, ' ', 1)::bigint);
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'release' THEN
    UPDATE canon_witness.payments p SET held = NULL WHERE p.key = a.target AND p.decision IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
  END IF;
  PERFORM canon_witness._append(a.action, a.target, a.requested_by || ' ' || n || ' ' || split_part(a.detail, ' ', 4), session_user);
  RETURN CASE a.action WHEN 'refund' THEN 'refund approved for ' || a.target ELSE a.action || ': ' || n || ' payments are no longer held' END;
END $$;

CREATE FUNCTION canon_witness.quarantine(p_known jsonb, p_version integer) RETURNS TABLE (imported bigint, held bigint, min_valid_before bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); e jsonb; p canon_witness.payments; n bigint := 0; h bigint; k text; d text;
BEGIN
  -- Software from before late registration would leave out what it does not know, and nobody would hear of it.
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this command needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  FOR e IN SELECT value FROM jsonb_array_elements(p_known) LOOP
    k := e->>'key'; d := e->>'data';
    SELECT * INTO p FROM canon_witness.payments WHERE key = k;
    IF e->>'kind' = 'register' AND p.key IS NULL THEN
      INSERT INTO canon_witness.payments (key, valid_before, epoch, terms) VALUES (k, split_part(d, ' ', 1)::bigint, split_part(d, ' ', 2), split_part(d, ' ', 3));
    ELSIF e->>'kind' = 'late' AND p.key IS NULL THEN
      INSERT INTO canon_witness.payments (key, valid_before, epoch, terms, held, late_transaction, late_log_index, late_block, late_block_hash)
        VALUES (k, split_part(d, ' ', 1)::bigint, split_part(d, ' ', 2), split_part(d, ' ', 3), 'unregistered', split_part(d, ' ', 4), split_part(d, ' ', 5)::integer, split_part(d, ' ', 6)::bigint, split_part(d, ' ', 7));
    ELSIF e->>'kind' = 'late' AND p.late_transaction IS NOT NULL
      AND concat_ws(' ', p.valid_before, p.terms, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash) <> split_part(d, ' ', 1) || ' ' || substr(d, length(split_part(d, ' ', 1)) + length(split_part(d, ' ', 2)) + 3) THEN
      RAISE EXCEPTION 'payment % was registered late twice, with other evidence', k USING ERRCODE = 'CW012';
    ELSIF e->>'kind' = 'decide' AND p.key IS NOT NULL AND p.decision IS NULL THEN
      UPDATE canon_witness.payments SET decision = split_part(d, ' ', 1), content_hash = nullif(split_part(d, ' ', 2), ''), held = NULL WHERE key = k;
    ELSIF e->>'kind' = 'decide' AND p.decision || ' ' || coalesce(p.content_hash, '') IS DISTINCT FROM d THEN
      RAISE EXCEPTION 'payment % was decided twice, differently', k USING ERRCODE = 'CW010';
    ELSE CONTINUE;
    END IF;
    n := n + 1;
    PERFORM canon_witness._append(e->>'kind', k, d, session_user);
  END LOOP;
  -- One that was registered late keeps the reason, which says more.
  UPDATE canon_witness.payments SET held = 'quarantine' WHERE decision IS NULL AND held IS DISTINCT FROM 'unregistered';
  SELECT count(*) INTO h FROM canon_witness.payments WHERE decision IS NULL;
  UPDATE canon_witness.state t SET epoch = NULL, holder = NULL, lease_until = '-infinity', server = canon_witness._server(),
    min_valid_before = greatest(t.min_valid_before, ceil(extract(epoch FROM clock_timestamp()))::bigint + 960);
  PERFORM canon_witness._append('quarantine', '', n || ' ' || h, session_user);
  RETURN QUERY SELECT n, h, t.min_valid_before FROM canon_witness.state t;
END $$;

DROP FUNCTION canon_witness.freeze(integer, text);
DROP FUNCTION canon_witness.propose_import(integer, bigint, text, text);
DROP FUNCTION canon_witness._import(text, text);
DROP FUNCTION canon_witness._held(canon_witness.payments);
DROP TABLE canon_witness.proposals;
ALTER TABLE canon_witness.payments DROP COLUMN closed;
ALTER TABLE canon_witness.state DROP COLUMN frozen;
UPDATE canon_witness.state SET version = 3;

REVOKE ALL ON FUNCTION canon_witness.status, canon_witness.payment, canon_witness.approve, canon_witness.quarantine FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.status, canon_witness.payment, canon_witness.approve, canon_witness.quarantine TO canon_witness_operator;
