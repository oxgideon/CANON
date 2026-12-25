-- Back to version 6, in which the API decides alone. `witness downgrade` refuses once an API or a checker has used version 7.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM canon_witness.facts) OR EXISTS (SELECT 1 FROM canon_witness.history WHERE kind = 'propose' OR actor = 'checker') OR EXISTS (SELECT 1 FROM canon_witness.approvals WHERE action = 'void') THEN
    RAISE EXCEPTION 'version 6 does not know the checker';
  END IF;
END $$;

DROP FUNCTION canon_witness.propose, canon_witness.heartbeat, canon_witness.adopt, canon_witness.record_late, canon_witness.state_fact, canon_witness.confirm, canon_witness.work, canon_witness.beat, canon_witness.status, canon_witness.payment;
DROP FUNCTION canon_witness._intend, canon_witness._overdue, canon_witness._checking, canon_witness._checked, canon_witness._repaid;
-- What operators gave up stays given up: that is on record with the payment as well.
DROP TABLE canon_witness.intents, canon_witness.facts;
ALTER TABLE canon_witness.state DROP COLUMN checker_seen;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA canon_witness FROM canon_witness_checker;
REVOKE USAGE ON SCHEMA canon_witness FROM canon_witness_checker;
UPDATE canon_witness.state SET version = 6;

CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer, p_seq bigint, p_head text, p_held bigint, p_at bigint, p_signature text) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this API needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.lists) THEN RAISE EXCEPTION 'there is no list of operators yet' USING ERRCODE = 'CW016'; END IF;
  IF s.seq <> p_seq OR s.head <> p_head THEN RAISE EXCEPTION 'the history grew meanwhile' USING ERRCODE = 'CW018'; END IF;
  IF s.server IS NULL THEN UPDATE canon_witness.state SET server = canon_witness._server();
  ELSIF s.server <> canon_witness._server() THEN RAISE EXCEPTION 'the witness restarted, was restored or was promoted' USING ERRCODE = 'CW001'; END IF;
  IF s.holder <> p_holder AND s.lease_until > clock_timestamp() THEN RAISE EXCEPTION 'another instance decides payments' USING ERRCODE = 'CW002'; END IF;
  IF EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'open' AND h.key = p_epoch) THEN RAISE EXCEPTION 'an epoch cannot be used twice'; END IF;
  UPDATE canon_witness.payments SET held = 'cold start' WHERE decision IS NULL AND held IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n IS DISTINCT FROM p_held THEN RAISE EXCEPTION 'this holds % payments, and % was signed', n, p_held USING ERRCODE = 'CW018'; END IF;
  UPDATE canon_witness.state SET holder = p_holder, epoch = p_epoch, lease_until = clock_timestamp() + interval '10 seconds';
  PERFORM canon_witness._append('open', p_epoch, n::text, 'api');
  PERFORM canon_witness._signed(p_at, p_signature);
  RETURN QUERY SELECT t.deployment, t.seq, t.head, n, t.min_valid_before, extract(epoch FROM clock_timestamp())::double precision * 1000 FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.beat(p_holder text, p_epoch text, p_seq bigint, p_head text) RETURNS TABLE (seq bigint, head text, now_ms double precision, list text)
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
  RETURN QUERY SELECT t.seq, t.head, extract(epoch FROM clock_timestamp())::double precision * 1000, (SELECT '0x' || encode(sha256(convert_to(l.document, 'UTF8')), 'hex') FROM canon_witness.lists l ORDER BY l.version DESC LIMIT 1) FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.register_late(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_valid_before bigint, p_terms text,
  p_transaction text, p_log_index integer, p_block bigint, p_block_hash text, p_at bigint, p_signature text)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  IF (p_transaction ~ '^0x[0-9a-f]{64}$' AND p_block_hash ~ '^0x[0-9a-f]{64}$' AND p_log_index >= 0 AND p_block > 0 AND p_terms <> '' AND p_terms !~ '\s') IS NOT TRUE THEN
    RAISE EXCEPTION 'this is not evidence of a payment' USING ERRCODE = 'CW012';
  END IF;
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN
    IF EXISTS (SELECT 1 FROM canon_witness.payments WHERE late_transaction = p_transaction AND late_log_index = p_log_index) THEN
      RAISE EXCEPTION 'this transfer paid for another call' USING ERRCODE = 'CW012';
    END IF;
    INSERT INTO canon_witness.payments (key, epoch, valid_before, terms, held, late_transaction, late_log_index, late_block, late_block_hash)
      VALUES (p_key, p_epoch, p_valid_before, p_terms, 'unregistered', p_transaction, p_log_index, p_block, p_block_hash) RETURNING * INTO p;
    PERFORM canon_witness._append('late', p_key, concat_ws(' ', p_valid_before, p_epoch, p_terms, p_transaction, p_log_index, p_block, p_block_hash), 'api');
    PERFORM canon_witness._signed(p_at, p_signature);
  ELSIF p.valid_before <> p_valid_before OR p.terms <> p_terms
    -- One that was registered in time needs no evidence.
    OR (p.late_transaction IS NOT NULL AND (p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash) IS DISTINCT FROM (p_transaction, p_log_index, p_block, p_block_hash)) THEN
    RAISE EXCEPTION 'this contradicts the record of the payment' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.decide(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_decision text, p_content_hash text, p_at bigint, p_signature text)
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
    PERFORM canon_witness._signed(p_at, p_signature);
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, canon_witness._held(p) FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.correct(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_transaction text, p_hash text, p_at bigint, p_signature text)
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
    PERFORM canon_witness._signed(p_at, p_signature);
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.corrected_transaction, p.correction_hash FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.status() RETURNS TABLE (deployment text, seq bigint, head text, epoch text, holder text, lease_until timestamptz, confirmed_server text, current_server text,
  require_standby boolean, standbys bigint, min_valid_before bigint, held bigint, undecided bigint, frozen boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.deployment, s.seq, s.head, s.epoch, s.holder, s.lease_until, s.server, canon_witness._server(), s.require_standby,
    (SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')), s.min_valid_before,
    (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND payments.held IS NOT NULL), (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL), s.frozen
  FROM canon_witness.state s
$$;

CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text, closed boolean, disproved boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash, p.closed, p.disproved FROM canon_witness.payments p WHERE p.key = p_key
$$;

CREATE OR REPLACE FUNCTION canon_witness._fits(m jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state; l canon_witness.lists := canon_witness._list(); at bigint := extract(epoch FROM clock_timestamp())::bigint; p_seq bigint := (m->>'seq')::bigint;
BEGIN
  SELECT * INTO STRICT s FROM canon_witness.state;
  IF NOT coalesce(m ?& ARRAY['deployment', 'chainId', 'action', 'target', 'content', 'seq', 'head', 'listVersion', 'listHash', 'requestId', 'issuedAt', 'expiresAt'], false) OR EXISTS (SELECT 1 FROM jsonb_each(m) e WHERE e.value = 'null')
    OR m->>'requestId' !~ '^0x[0-9a-f]{64}$' OR m->>'content' !~ '^0x[0-9a-f]{64}$' THEN RAISE EXCEPTION 'this approval cannot be read' USING ERRCODE = 'CW017'; END IF;
  IF m->>'deployment' IS DISTINCT FROM s.deployment OR (l.version IS NOT NULL AND m->>'chainId' IS DISTINCT FROM l.document::jsonb->>'chainId') THEN RAISE EXCEPTION 'this was signed for another deployment or chain' USING ERRCODE = 'CW017'; END IF;
  IF (m->>'listVersion')::bigint IS DISTINCT FROM coalesce(l.version, 0) OR m->>'listHash' IS DISTINCT FROM coalesce(l.hash, '0x' || repeat('0', 64)) THEN RAISE EXCEPTION 'this names another list of operators than the newest' USING ERRCODE = 'CW017'; END IF;
  IF (m->>'expiresAt')::bigint - (m->>'issuedAt')::bigint NOT BETWEEN 1 AND 3600 THEN RAISE EXCEPTION 'an approval is valid for an hour at most' USING ERRCODE = 'CW017'; END IF;
  IF at > (m->>'expiresAt')::bigint OR at < (m->>'issuedAt')::bigint - 60 THEN RAISE EXCEPTION 'this approval has expired, or is from the future' USING ERRCODE = 'CW017'; END IF;
  IF NOT coalesce(CASE WHEN p_seq = 0 THEN m->>'head' = '0x' || repeat('0', 64) ELSE EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = p_seq AND '0x' || h.head = m->>'head') END, false) THEN
    RAISE EXCEPTION 'the witness does not have this history' USING ERRCODE = 'CW004';
  END IF;
  IF m->>'action' IN ('import', 'resume', 'list', 'start', 'recover') AND s.seq <> p_seq THEN RAISE EXCEPTION 'the history changed since this was signed: look again and make a new one' USING ERRCODE = 'CW004'; END IF;
  IF m->>'action' IN ('release', 'close', 'disprove') AND EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.key = m->>'target' AND h.seq > p_seq) THEN
    RAISE EXCEPTION 'something happened to this payment since this was signed: look again and make a new one' USING ERRCODE = 'CW004';
  END IF;
  IF m->>'action' = 'confirm' AND EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'open' AND h.seq > p_seq) THEN
    RAISE EXCEPTION 'the API started again since this was signed: look again and make a new one' USING ERRCODE = 'CW004';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION canon_witness._install_list(p_document text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE d jsonb := p_document::jsonb; r jsonb; n bigint := 0;
BEGIN
  INSERT INTO canon_witness.lists VALUES ((d->>'version')::bigint, '0x' || encode(sha256(convert_to(p_document, 'UTF8')), 'hex'), p_document);
  FOR r IN SELECT e FROM jsonb_array_elements(d->'revoked') e WHERE e->>'version' = d->>'version' LOOP
    IF NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.seq = (r->>'seq')::bigint AND '0x' || h.head = r->>'head') THEN RAISE EXCEPTION 'the last trusted entry is not in the history' USING ERRCODE = 'CW004'; END IF;
    UPDATE canon_witness.approvals a SET void = true WHERE a.signatures ? (r->>'person') AND a.seq > (r->>'seq')::bigint;
    UPDATE canon_witness.payments p SET closed = false WHERE p.closed AND p.decision IS NULL AND EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.action = 'close' AND a.target = p.key AND a.void)
      AND NOT EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.action = 'close' AND a.target = p.key AND NOT a.void AND a.seq IS NOT NULL);
    UPDATE canon_witness.payments p SET disproved = false WHERE p.disproved AND EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.action = 'disprove' AND a.target = p.key AND a.void)
      AND NOT EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.action = 'disprove' AND a.target = p.key AND NOT a.void AND a.seq IS NOT NULL);
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(d->'revoked') e WHERE e->>'version' = d->>'version') THEN
    UPDATE canon_witness.payments SET held = 'revoked' WHERE decision IS NULL AND (held IS NULL OR held IN ('cold start', 'frozen'));
    GET DIAGNOSTICS n = ROW_COUNT;
  END IF;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION canon_witness.request(p_version integer, p_message jsonb, p_signature text, p_payload text DEFAULT NULL) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_witness.state := canon_witness._lock(); n bigint; me text := session_user; p_person text; p_action text := p_message->>'action'; p_target text := p_message->>'target'; wallet text;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this command needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  p_person := canon_witness._person(me);
  IF p_action NOT IN ('confirm', 'release', 'refund', 'close', 'resume', 'import', 'disprove', 'list') OR p_target IS NULL THEN RAISE EXCEPTION 'unknown action %', p_action; END IF;
  PERFORM canon_witness._fits(p_message);
  IF coalesce(p_signature, '') !~ '^0x[0-9a-f]{130}$' THEN RAISE EXCEPTION 'this is not a signature' USING ERRCODE = 'CW017'; END IF;
  IF p_action = 'confirm' AND s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments. Use resume' USING ERRCODE = 'CW014'; END IF;
  IF p_action IN ('resume', 'import') AND NOT s.frozen THEN RAISE EXCEPTION 'nothing is stopped: freeze it first' USING ERRCODE = 'CW014'; END IF;
  IF p_action = 'release' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NOT NULL AND decision IS NULL) THEN RAISE EXCEPTION 'this payment is not held'; END IF;
  IF p_action = 'close' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NULL AND decision IS NULL AND NOT closed) THEN RAISE EXCEPTION 'this payment is held, decided or closed already, or not on record'; END IF;
  IF p_action = 'refund' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND (decision = 'refund' OR disproved)) THEN RAISE EXCEPTION 'no refund was decided for this payment'; END IF;
  IF p_action = 'disprove' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND decision = 'void' AND NOT disproved) THEN RAISE EXCEPTION 'this payment was not called void'; END IF;
  IF p_action = 'refund' THEN
    wallet := (SELECT l.document FROM canon_witness._list() l)::jsonb->'terms'->>'refundWallet';
    IF wallet IS NULL THEN RAISE EXCEPTION 'the list of operators names no refund wallet' USING ERRCODE = 'CW017'; END IF;
  END IF;
  IF p_action = 'import' THEN
    IF '0x' || encode(sha256(convert_to(p_payload, 'UTF8')), 'hex') IS DISTINCT FROM p_message->>'content' OR '0x' || p_target IS DISTINCT FROM p_message->>'content' THEN RAISE EXCEPTION 'other records were signed' USING ERRCODE = 'CW015'; END IF;
    -- Does all of it, and undoes it, so that a contradiction shows at once.
    BEGIN
      PERFORM canon_witness._import(p_payload, me);
      RAISE EXCEPTION 'undo' USING ERRCODE = 'CW099';
    EXCEPTION WHEN SQLSTATE 'CW099' THEN NULL;
    END;
  END IF;
  IF p_action = 'list' THEN PERFORM canon_witness._new_list(p_message, p_payload); END IF;
  INSERT INTO canon_witness.approvals (action, target, detail, requested_by, request_id, message, signatures)
    VALUES (p_action, p_target, (p_message->>'seq') || ' ' || substr(p_message->>'head', 3) || ' ' || canon_witness._server() || ' ' || coalesce(wallet, ''), session_user, p_message->>'requestId', p_message, jsonb_build_object(p_person, p_signature)) RETURNING id INTO n;
  IF p_action IN ('import', 'list') THEN INSERT INTO canon_witness.proposals VALUES (n, p_payload); END IF;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION canon_witness.approve(p_id bigint, p_content text, p_signature text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_witness.state := canon_witness._lock(); a canon_witness.approvals; n bigint := 0; h bigint; me text := session_user; p_person text; payload text; done text;
BEGIN
  SELECT * INTO a FROM canon_witness.approvals WHERE id = p_id AND approved_by IS NULL AND request_id IS NOT NULL FOR UPDATE;
  IF a.id IS NULL THEN RAISE EXCEPTION 'nothing with this number waits for approval'; END IF;
  p_person := canon_witness._person(me);
  IF a.requested_by = session_user OR a.signatures ? p_person THEN RAISE EXCEPTION 'another person has to approve this' USING ERRCODE = 'CW009'; END IF;
  -- Whoever asked must still be allowed to.
  PERFORM canon_witness._person(a.requested_by);
  IF split_part(a.detail, ' ', 3) <> canon_witness._server() THEN RAISE EXCEPTION 'the witness changed since the request: look again and make a new one' USING ERRCODE = 'CW001'; END IF;
  PERFORM canon_witness._fits(a.message);
  IF coalesce(p_signature, '') !~ '^0x[0-9a-f]{130}$' THEN RAISE EXCEPTION 'this is not a signature' USING ERRCODE = 'CW017'; END IF;
  IF p_content IS DISTINCT FROM a.message->>'content' THEN RAISE EXCEPTION 'you arrived at something else than was asked for' USING ERRCODE = 'CW015'; END IF;
  IF a.action IN ('import', 'resume') AND NOT s.frozen THEN RAISE EXCEPTION 'nothing is stopped' USING ERRCODE = 'CW014'; END IF;
  IF a.action = 'confirm' AND s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments. Use resume' USING ERRCODE = 'CW014'; END IF;
  SELECT records INTO payload FROM canon_witness.proposals WHERE id = p_id;
  IF a.action = 'confirm' THEN
    UPDATE canon_witness.state SET server = canon_witness._server();
    UPDATE canon_witness.payments p SET held = NULL WHERE p.held = 'cold start' AND p.decision IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'release' THEN
    UPDATE canon_witness.payments p SET held = NULL WHERE p.key = a.target AND p.decision IS NULL AND p.held IS NOT NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'close' THEN
    UPDATE canon_witness.payments p SET closed = true WHERE p.key = a.target AND p.decision IS NULL AND p.held IS NULL AND NOT p.closed;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN RAISE EXCEPTION 'this payment is held, or was decided meanwhile'; END IF;
  ELSIF a.action = 'disprove' THEN
    UPDATE canon_witness.payments p SET disproved = true WHERE p.key = a.target AND p.decision = 'void' AND NOT p.disproved;
    GET DIAGNOSTICS n = ROW_COUNT;
  ELSIF a.action = 'resume' THEN
    UPDATE canon_witness.payments p SET held = NULL WHERE p.held IN ('frozen', 'cold start') AND p.decision IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    UPDATE canon_witness.state SET frozen = false, server = canon_witness._server();
  ELSIF a.action = 'list' THEN
    PERFORM canon_witness._new_list(a.message, payload);
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(payload::jsonb->'revoked') r WHERE r->>'version' = payload::jsonb->>'version' AND (r->>'person' = p_person OR a.signatures ? (r->>'person'))) THEN
      RAISE EXCEPTION 'two others have to revoke an operator' USING ERRCODE = 'CW009';
    END IF;
    n := canon_witness._install_list(payload);
  ELSIF a.action = 'import' THEN
    n := canon_witness._import(payload, me);
    -- What else was lost nobody knows. So each payment without a decision waits for its own release, and no authorization
    -- that could have been seen before is accepted again: each lasts at most 900 seconds, and clocks may differ by 60.
    UPDATE canon_witness.payments SET held = 'quarantine' WHERE decision IS NULL AND held IS DISTINCT FROM 'unregistered';
    SELECT count(*) INTO h FROM canon_witness.payments WHERE decision IS NULL;
    UPDATE canon_witness.state t SET server = canon_witness._server(), min_valid_before = greatest(t.min_valid_before, ceil(extract(epoch FROM clock_timestamp()))::bigint + 960);
    done := n || ' records put back, ' || h || ' payments held';
  END IF;
  PERFORM canon_witness._append(a.action, a.target, a.requested_by || ' ' || n || ' ' || CASE a.action WHEN 'import' THEN h::text WHEN 'list' THEN a.message->>'content' ELSE split_part(a.detail, ' ', 4) END, session_user);
  UPDATE canon_witness.approvals SET approved_by = session_user, approved_at = clock_timestamp(), signatures = a.signatures || jsonb_build_object(p_person, p_signature), seq = (SELECT t.seq FROM canon_witness.state t) WHERE id = p_id;
  RETURN coalesce(done, CASE a.action WHEN 'refund' THEN 'refund approved for ' || a.target WHEN 'close' THEN 'the response is given up for ' || a.target WHEN 'disprove' THEN 'a refund is possible for ' || a.target
    WHEN 'list' THEN 'list ' || a.target || ' is in force, and ' || n || ' more payments are held' ELSE a.action || ': ' || n || ' payments are no longer held' END);
END $$;

CREATE OR REPLACE FUNCTION canon_witness._import(p_records text, p_actor text) RETURNS bigint LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE line text; kind text; k text; d text; f text[]; p canon_witness.payments; n bigint := 0; s canon_witness.state;
BEGIN
  SELECT * INTO STRICT s FROM canon_witness.state FOR UPDATE;
  FOR line IN SELECT l.line FROM string_to_table(p_records, E'\n') WITH ORDINALITY l (line, i) WHERE p_records <> '' ORDER BY l.i LOOP
    f := string_to_array(line, E'\t');
    IF cardinality(f) <> 3 THEN RAISE EXCEPTION 'this is not a record: %', left(line, 100) USING ERRCODE = 'CW012'; END IF;
    kind := f[1]; k := f[2]; d := f[3];
    -- A copy is whole parts of the history, each with a signature by the API at its end. The API and the commands check
    -- those. What was not a record is there for the signature alone, and is not put back.
    IF kind IN ('copy', 'open', 'fence', 'confirm', 'release', 'refund', 'close', 'resume', 'import', 'disprove', 'list', 'start', 'recover', 'suspend', 'freeze', 'quarantine', 'upgrade', 'downgrade') THEN CONTINUE; END IF;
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

REVOKE ALL ON FUNCTION canon_witness.beat, canon_witness.register_late, canon_witness.decide, canon_witness.correct, canon_witness.status, canon_witness.payment FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.beat, canon_witness.register_late, canon_witness.decide, canon_witness.correct TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.status, canon_witness.payment TO canon_witness_operator;
