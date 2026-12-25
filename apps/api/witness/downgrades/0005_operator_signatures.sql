-- Back to version 4, which knows no signatures. This is possible only while there is no list of operators, and `witness
-- downgrade` refuses otherwise: version 4 could not tell a signed approval from one that rests on a login alone.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM canon_witness.lists) OR EXISTS (SELECT 1 FROM canon_witness.approvals WHERE request_id IS NOT NULL OR void) OR EXISTS (SELECT 1 FROM canon_witness.payments WHERE disproved) THEN
    RAISE EXCEPTION 'version 4 does not know what operators signed';
  END IF;
END $$;

DROP FUNCTION canon_witness.beat(text, text, bigint, text), canon_witness.payment(text), canon_witness.pending_approvals(), canon_witness.refund_approval(text), canon_witness.request(integer, jsonb, text, text),
  canon_witness.approve(bigint, text, text), canon_witness.establish(integer, jsonb, jsonb, text), canon_witness.suspend(text), canon_witness.evidence(bigint), canon_witness.operator_lists(),
  canon_witness._install_list(text), canon_witness._new_list(jsonb, text), canon_witness._fits(jsonb), canon_witness._person(text), canon_witness._list();
DROP TABLE canon_witness.lists;
ALTER TABLE canon_witness.approvals DROP COLUMN request_id, DROP COLUMN message, DROP COLUMN signatures, DROP COLUMN seq, DROP COLUMN void;
ALTER TABLE canon_witness.payments DROP COLUMN disproved;
UPDATE canon_witness.state SET version = 4;

CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer)
 RETURNS TABLE(deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
END $function$
;

CREATE OR REPLACE FUNCTION canon_witness.beat(p_holder text, p_epoch text, p_seq bigint, p_head text)
 RETURNS TABLE(seq bigint, head text, now_ms double precision)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
END $function$
;

CREATE OR REPLACE FUNCTION canon_witness.payment(p_key text)
 RETURNS TABLE(key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text, closed boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash, p.closed FROM canon_witness.payments p WHERE p.key = p_key
$function$
;

CREATE OR REPLACE FUNCTION canon_witness.pending_approvals()
 RETURNS TABLE(id bigint, action text, target text, detail text, requested_by text, requested_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT a.id, a.action, a.target, a.detail, a.requested_by, a.requested_at FROM canon_witness.approvals a WHERE a.approved_by IS NULL ORDER BY a.id
$function$
;

CREATE OR REPLACE FUNCTION canon_witness.request(p_action text, p_target text, p_seq bigint, p_head text, p_note text DEFAULT ''::text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
END $function$
;

CREATE OR REPLACE FUNCTION canon_witness.propose_import(p_version integer, p_seq bigint, p_head text, p_records text)
 RETURNS TABLE(id bigint, digest text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
END $function$
;

CREATE OR REPLACE FUNCTION canon_witness.approve(p_id bigint, p_digest text DEFAULT NULL::text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
END $function$
;

CREATE OR REPLACE FUNCTION canon_witness.refund_approval(p_key text)
 RETURNS TABLE(requested_by text, approved_by text, wallet text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT a.requested_by, a.approved_by, split_part(a.detail, ' ', 4) FROM canon_witness.approvals a WHERE a.action = 'refund' AND a.target = p_key AND a.approved_by IS NOT NULL ORDER BY a.id LIMIT 1
$function$
;

REVOKE ALL ON FUNCTION canon_witness.beat, canon_witness.payment, canon_witness.pending_approvals, canon_witness.request, canon_witness.propose_import, canon_witness.approve, canon_witness.refund_approval FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.beat TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.payment, canon_witness.pending_approvals, canon_witness.request, canon_witness.propose_import, canon_witness.approve, canon_witness.refund_approval TO canon_witness_operator;
