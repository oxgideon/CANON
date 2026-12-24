-- The witness: a small Postgres database, apart from CANON's own, that holds the one final decision about each payment.
-- It must run at a different provider account than the primary database, so that no single failure or restore affects both.
-- See "The witness" in docs/ARCHITECTURE.md. Install it with `pnpm --filter @canon/api witness install`.
--
-- Every rule is enforced here and not only in the API: roles get no access to the tables, only to these functions.
-- Each change adds an entry to `history`. An entry's `head` is a hash over the entry and the head before it, and every
-- change made by the API states the head it expects. So a witness that lost entries refuses the running API, even if
-- it was restored without a restart.

CREATE SCHEMA canon_witness;
REVOKE ALL ON SCHEMA canon_witness FROM PUBLIC;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'canon_witness_api') THEN CREATE ROLE canon_witness_api NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'canon_witness_operator') THEN CREATE ROLE canon_witness_operator NOLOGIN; END IF;
END $$;

CREATE TABLE canon_witness.state (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  deployment text NOT NULL,
  -- Refuse every change unless a synchronous standby is configured.
  require_standby boolean NOT NULL,
  seq bigint NOT NULL DEFAULT 0,
  head text NOT NULL DEFAULT repeat('0', 64),
  -- Random, and new at every start of the API. Payments name it, so none from before a loss can pass for a new one.
  epoch text,
  holder text,
  lease_until timestamptz NOT NULL DEFAULT '-infinity',
  -- The server process and timeline last seen or confirmed. A change means a restart, a restore or a promotion.
  server text,
  -- Unix seconds. After a loss, an authorization has to expire later than this to be accepted.
  min_valid_before bigint NOT NULL DEFAULT 0
);

CREATE TABLE canon_witness.payments (
  key text PRIMARY KEY,
  epoch text NOT NULL,
  valid_before bigint NOT NULL,
  -- payer, asset, recipient and amount, as registered
  terms text NOT NULL,
  -- Set while an operator has to look at it first. Then neither a response nor a refund can be decided.
  held text,
  decision text CHECK (decision IN ('response', 'refund', 'void')),
  -- Hash of the exact signed response.
  content_hash text,
  corrected_transaction text,
  correction_hash text,
  CHECK ((decision = 'response') = (content_hash IS NOT NULL) OR decision IS NULL)
);
CREATE INDEX ON canon_witness.payments (key) WHERE decision IS NULL;

CREATE TABLE canon_witness.history (
  seq bigint PRIMARY KEY,
  head text NOT NULL UNIQUE,
  kind text NOT NULL,
  key text NOT NULL,
  data text NOT NULL,
  -- 'api', or the login name of an operator
  actor text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON canon_witness.history (key);

-- What one operator asked for and another has to approve.
CREATE TABLE canon_witness.approvals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action text NOT NULL,
  target text NOT NULL,
  detail text NOT NULL,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by text CHECK (approved_by <> requested_by),
  approved_at timestamptz
);

-- ---------------------------------------------------------------------------------------------------------- internal

CREATE FUNCTION canon_witness._server() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '/' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)
$$;

CREATE FUNCTION canon_witness._append(p_kind text, p_key text, p_data text, p_actor text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state;
BEGIN
  SELECT * INTO STRICT s FROM canon_witness.state FOR UPDATE;
  s.seq := s.seq + 1;
  s.head := encode(sha256(convert_to(s.head || E'\n' || s.seq || E'\n' || p_kind || E'\n' || p_key || E'\n' || p_data, 'UTF8')), 'hex');
  UPDATE canon_witness.state SET seq = s.seq, head = s.head;
  INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) VALUES (s.seq, s.head, p_kind, p_key, p_data, p_actor);
END $$;

-- Locks the state, so that changes happen one at a time, and makes sure that a change is on the standby before it counts.
CREATE FUNCTION canon_witness._lock() RETURNS canon_witness.state LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state;
BEGIN
  SELECT * INTO STRICT s FROM canon_witness.state FOR UPDATE;
  PERFORM set_config('synchronous_commit', 'on', true);
  IF s.require_standby AND current_setting('synchronous_standby_names') = '' THEN
    RAISE EXCEPTION 'the witness has no synchronous standby' USING ERRCODE = 'CW007';
  END IF;
  RETURN s;
END $$;

-- What every change by the API has to prove: it holds the lease, knows the whole history, and is not late.
CREATE FUNCTION canon_witness._enter(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state := canon_witness._lock();
BEGIN
  IF s.server IS DISTINCT FROM canon_witness._server() THEN RAISE EXCEPTION 'the witness restarted, was restored or was promoted' USING ERRCODE = 'CW001'; END IF;
  IF s.holder IS DISTINCT FROM p_holder OR s.epoch IS DISTINCT FROM p_epoch THEN RAISE EXCEPTION 'another instance decides payments' USING ERRCODE = 'CW002'; END IF;
  IF s.seq <> p_seq OR s.head <> p_head THEN RAISE EXCEPTION 'witness history changed' USING ERRCODE = 'CW004'; END IF;
  IF clock_timestamp() > least(p_deadline, s.lease_until) THEN RAISE EXCEPTION 'too late' USING ERRCODE = 'CW003'; END IF;
END $$;

-- A payment whose row was lost, although the history has it, must not pass for a new one.
CREATE FUNCTION canon_witness._payment(p_key text) RETURNS canon_witness.payments LANGUAGE plpgsql AS $$
DECLARE p canon_witness.payments;
BEGIN
  SELECT * INTO p FROM canon_witness.payments WHERE key = p_key;
  IF (p.key IS NULL AND EXISTS (SELECT 1 FROM canon_witness.history WHERE key = p_key))
    OR (p.decision IS NULL AND EXISTS (SELECT 1 FROM canon_witness.history WHERE key = p_key AND kind = 'decide')) THEN
    RAISE EXCEPTION 'witness history changed: a payment does not match it' USING ERRCODE = 'CW004';
  END IF;
  RETURN p;
END $$;

-- ----------------------------------------------------------------------------------------------------------- the API

-- Starts an epoch. The API that calls this may not know what an earlier one decided last, so everything undecided is
-- held until operators confirm that nothing was lost.
CREATE FUNCTION canon_witness.open(p_holder text, p_epoch text) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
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

-- Renews the lease. The history may have grown by what operators did, and by nothing else.
CREATE FUNCTION canon_witness.beat(p_holder text, p_epoch text, p_seq bigint, p_head text) RETURNS TABLE (seq bigint, head text, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock();
BEGIN
  IF s.server IS DISTINCT FROM canon_witness._server() THEN RAISE EXCEPTION 'the witness restarted, was restored or was promoted' USING ERRCODE = 'CW001'; END IF;
  IF s.holder IS DISTINCT FROM p_holder OR s.epoch IS DISTINCT FROM p_epoch THEN RAISE EXCEPTION 'another instance decides payments' USING ERRCODE = 'CW002'; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = p_seq AND h.head = p_head)
    OR EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq > p_seq AND h.actor = 'api')
    OR s.seq <> (SELECT max(h.seq) FROM canon_witness.history h) THEN
    RAISE EXCEPTION 'witness history changed' USING ERRCODE = 'CW004';
  END IF;
  UPDATE canon_witness.state SET lease_until = clock_timestamp() + interval '10 seconds';
  RETURN QUERY SELECT t.seq, t.head, extract(epoch FROM clock_timestamp())::double precision * 1000 FROM canon_witness.state t;
END $$;

-- Ends the lease early, so that the next instance need not wait for it.
CREATE FUNCTION canon_witness.leave(p_holder text, p_epoch text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE canon_witness.state SET lease_until = '-infinity' WHERE holder = p_holder AND epoch = p_epoch
$$;

-- After a lost reply: once this is in, nothing that was sent earlier can still take effect.
CREATE FUNCTION canon_witness.fence(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  PERFORM canon_witness._append('fence', '', '', 'api');
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

-- Records a payment before it is charged. Returns the earlier record if there is one. Only a payment that names the
-- current epoch may be new: any other has to be on record.
CREATE FUNCTION canon_witness.register(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_valid_before bigint, p_terms text, p_new boolean)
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
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

-- The one final decision about a payment. The first one stands, and is what every later call returns. `void` means that
-- a finalized block shows that the payment never happened, which is also true of a held one.
CREATE FUNCTION canon_witness.decide(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_decision text, p_content_hash text)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
  IF p.decision IS NULL AND (p.held IS NULL OR p_decision = 'void') THEN
    UPDATE canon_witness.payments SET decision = p_decision, content_hash = p_content_hash, held = NULL WHERE key = p_key RETURNING * INTO p;
    PERFORM canon_witness._append('decide', p_key, p_decision || ' ' || coalesce(p_content_hash, ''), 'api');
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

-- Records that a reorganization moved the payment of a delivered response. Once for each payment.
CREATE FUNCTION canon_witness.correct(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_transaction text, p_hash text)
RETURNS TABLE (seq bigint, head text, corrected_transaction text, correction_hash text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.decision IS DISTINCT FROM 'response' THEN RAISE EXCEPTION 'only a delivered response can be corrected' USING ERRCODE = 'CW008'; END IF;
  IF p.correction_hash IS NULL THEN
    UPDATE canon_witness.payments SET corrected_transaction = p_transaction, correction_hash = p_hash WHERE key = p_key RETURNING * INTO p;
    PERFORM canon_witness._append('correct', p_key, p_transaction || ' ' || p_hash, 'api');
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.corrected_transaction, p.correction_hash FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.entries(p_after bigint, p_limit integer) RETURNS TABLE (seq bigint, head text, kind text, key text, data text, actor text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT h.seq, h.head, h.kind, h.key, h.data, h.actor FROM canon_witness.history h WHERE h.seq > p_after ORDER BY h.seq LIMIT p_limit
$$;

-- --------------------------------------------------------------------------------------------------------- operators
-- Each operator has a login of their own, because `session_user` is what tells two people apart.

CREATE FUNCTION canon_witness.status() RETURNS TABLE (deployment text, seq bigint, head text, epoch text, holder text, lease_until timestamptz, confirmed_server text, current_server text,
  require_standby boolean, standbys bigint, min_valid_before bigint, held bigint, undecided bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.deployment, s.seq, s.head, s.epoch, s.holder, s.lease_until, s.server, canon_witness._server(), s.require_standby,
    (SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')), s.min_valid_before,
    (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND payments.held IS NOT NULL), (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL)
  FROM canon_witness.state s
$$;

CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash FROM canon_witness.payments p WHERE p.key = p_key
$$;

CREATE FUNCTION canon_witness.held_payments() RETURNS TABLE (key text, held text, valid_before bigint, terms text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.held, p.valid_before, p.terms FROM canon_witness.payments p WHERE p.decision IS NULL AND p.held IS NOT NULL ORDER BY p.valid_before
$$;

CREATE FUNCTION canon_witness.pending_approvals() RETURNS TABLE (id bigint, action text, target text, detail text, requested_by text, requested_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id, a.action, a.target, a.detail, a.requested_by, a.requested_at FROM canon_witness.approvals a WHERE a.approved_by IS NULL ORDER BY a.id
$$;

-- `confirm`: nothing was lost up to this entry. `release`: one payment was investigated, and may be decided as usual.
-- `refund`: one payment that was decided for a refund may be paid back.
CREATE FUNCTION canon_witness.request(p_action text, p_target text, p_seq bigint, p_head text, p_note text DEFAULT '') RETURNS bigint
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

-- Who agreed to the refund of a payment, and from which wallet. The first agreement stands: the refund's nonce protects
-- against paying twice from one wallet, and not from two.
CREATE FUNCTION canon_witness.refund_approval(p_key text) RETURNS TABLE (requested_by text, approved_by text, wallet text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.requested_by, a.approved_by, split_part(a.detail, ' ', 4) FROM canon_witness.approvals a WHERE a.action = 'refund' AND a.target = p_key AND a.approved_by IS NOT NULL ORDER BY a.id LIMIT 1
$$;

-- Records may have been lost. Everything undecided is held for good, what the primary database still knows is put back,
-- and no authorization that could have been seen before is accepted again: each lasts at most 900 seconds, and the
-- clocks involved may differ by 60. One person may do this, because it only ever stops things.
CREATE FUNCTION canon_witness.quarantine(p_known jsonb) RETURNS TABLE (imported bigint, held bigint, min_valid_before bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE e jsonb; p canon_witness.payments; n bigint := 0; h bigint; k text; d text;
BEGIN
  PERFORM canon_witness._lock();
  FOR e IN SELECT value FROM jsonb_array_elements(p_known) LOOP
    k := e->>'key'; d := e->>'data';
    SELECT * INTO p FROM canon_witness.payments WHERE key = k;
    IF e->>'kind' = 'register' AND p.key IS NULL THEN
      INSERT INTO canon_witness.payments (key, valid_before, epoch, terms) VALUES (k, split_part(d, ' ', 1)::bigint, split_part(d, ' ', 2), split_part(d, ' ', 3));
    ELSIF e->>'kind' = 'decide' AND p.key IS NOT NULL AND p.decision IS NULL THEN
      UPDATE canon_witness.payments SET decision = split_part(d, ' ', 1), content_hash = nullif(split_part(d, ' ', 2), ''), held = NULL WHERE key = k;
    ELSIF e->>'kind' = 'decide' AND p.decision || ' ' || coalesce(p.content_hash, '') IS DISTINCT FROM d THEN
      RAISE EXCEPTION 'payment % was decided twice, differently', k USING ERRCODE = 'CW010';
    ELSE CONTINUE;
    END IF;
    n := n + 1;
    PERFORM canon_witness._append(e->>'kind', k, d, session_user);
  END LOOP;
  UPDATE canon_witness.payments SET held = 'quarantine' WHERE decision IS NULL;
  GET DIAGNOSTICS h = ROW_COUNT;
  UPDATE canon_witness.state t SET epoch = NULL, holder = NULL, lease_until = '-infinity', server = canon_witness._server(),
    min_valid_before = greatest(t.min_valid_before, ceil(extract(epoch FROM clock_timestamp()))::bigint + 960);
  PERFORM canon_witness._append('quarantine', '', n || ' ' || h, session_user);
  RETURN QUERY SELECT n, h, t.min_valid_before FROM canon_witness.state t;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA canon_witness FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA canon_witness FROM PUBLIC;
GRANT USAGE ON SCHEMA canon_witness TO canon_witness_api, canon_witness_operator;
GRANT EXECUTE ON FUNCTION canon_witness.open, canon_witness.beat, canon_witness.leave, canon_witness.fence, canon_witness.register, canon_witness.decide, canon_witness.correct, canon_witness.entries TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.status, canon_witness.entries, canon_witness.payment, canon_witness.held_payments, canon_witness.pending_approvals, canon_witness.request, canon_witness.approve, canon_witness.refund_approval, canon_witness.quarantine TO canon_witness_operator;
