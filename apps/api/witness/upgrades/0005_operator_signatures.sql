-- Version 5: an operator approves with a key as well as a login. What two of them sign is one message, which names the
-- deployment, the chain, the action, its target and content, the history they looked at, the list of operators, a number
-- that can be used once, and an hour at most. The witness checks who, when, once and where. Postgres cannot check the
-- signatures, so it keeps them, and the API and every command of the operators check them, each for itself.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

UPDATE canon_witness.state SET version = 5;

-- Every list of operators there ever was, exactly as it was hashed: see packages/core/src/authority.ts.
CREATE TABLE canon_witness.lists (version bigint PRIMARY KEY, hash text NOT NULL UNIQUE, document text NOT NULL);

-- Approvals from before have none of these. They stay as they are, and nothing new rests on them.
ALTER TABLE canon_witness.approvals ADD COLUMN request_id text UNIQUE;
ALTER TABLE canon_witness.approvals ADD COLUMN message jsonb;
-- Of each person, by the name that the list has for them.
ALTER TABLE canon_witness.approvals ADD COLUMN signatures jsonb;
-- The entry of the history that this approval made.
ALTER TABLE canon_witness.approvals ADD COLUMN seq bigint;
-- A key that approved this was revoked, and is not trusted at that entry.
ALTER TABLE canon_witness.approvals ADD COLUMN void boolean NOT NULL DEFAULT false;
-- `void` was decided, and the chain shows that the payment was made. The decision stays. A refund becomes possible.
ALTER TABLE canon_witness.payments ADD COLUMN disproved boolean NOT NULL DEFAULT false;

CREATE FUNCTION canon_witness._list() RETURNS canon_witness.lists LANGUAGE sql STABLE AS $$ SELECT * FROM canon_witness.lists ORDER BY version DESC LIMIT 1 $$;

-- The person on the newest list who has this login, and may approve now.
CREATE FUNCTION canon_witness._person(p_login text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE l canon_witness.lists := canon_witness._list(); o jsonb; at bigint := extract(epoch FROM clock_timestamp())::bigint;
BEGIN
  IF l.version IS NULL THEN RAISE EXCEPTION 'there is no list of operators yet' USING ERRCODE = 'CW016'; END IF;
  SELECT e INTO o FROM jsonb_array_elements(l.document::jsonb->'operators') e WHERE e->>'login' = p_login;
  IF o IS NULL THEN RAISE EXCEPTION '% is not on the list of operators', p_login USING ERRCODE = 'CW016'; END IF;
  IF at < (o->>'from')::bigint OR at >= (o->>'until')::bigint THEN RAISE EXCEPTION '% cannot approve anything at this time: the list says from when, and until when', o->>'person' USING ERRCODE = 'CW016'; END IF;
  IF EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'suspend' AND h.key = o->>'person' AND h.data = l.version::text) THEN
    RAISE EXCEPTION '% is suspended until there is a new list', o->>'person' USING ERRCODE = 'CW016';
  END IF;
  RETURN o->>'person';
END $$;

-- What any signed message has to say to count here and now.
CREATE FUNCTION canon_witness._fits(m jsonb) RETURNS void LANGUAGE plpgsql AS $$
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

-- The parts of a new list that the witness can judge. The API and the commands check all of it.
CREATE FUNCTION canon_witness._new_list(m jsonb, p_document text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE l canon_witness.lists := canon_witness._list(); d jsonb := p_document::jsonb; old jsonb := l.document::jsonb; o jsonb; n bigint;
  wait bigint := CASE m->>'action' WHEN 'recover' THEN 259200 WHEN 'list' THEN 86400 END;
BEGIN
  IF '0x' || encode(sha256(convert_to(p_document, 'UTF8')), 'hex') IS DISTINCT FROM m->>'content' THEN RAISE EXCEPTION 'another list was signed' USING ERRCODE = 'CW015'; END IF;
  IF (d->>'version')::bigint IS DISTINCT FROM coalesce(l.version, 0) + 1 OR d->>'previous' IS DISTINCT FROM l.hash OR d->>'version' IS DISTINCT FROM m->>'target'
    OR d->>'deployment' IS DISTINCT FROM m->>'deployment' OR d->>'chainId' IS DISTINCT FROM m->>'chainId' THEN RAISE EXCEPTION 'this does not follow the newest list' USING ERRCODE = 'CW017'; END IF;
  SELECT count(*) INTO n FROM jsonb_array_elements(d->'operators');
  IF n < (CASE WHEN l.version IS NULL THEN 3 ELSE 2 END) OR (SELECT count(DISTINCT e->>'person') <> n OR count(DISTINCT e->>'login') <> n OR count(DISTINCT e->>'key') <> n FROM jsonb_array_elements(d->'operators') e) THEN
    RAISE EXCEPTION 'there are too few operators, or one is there twice' USING ERRCODE = 'CW017';
  END IF;
  FOR o IN SELECT e FROM jsonb_array_elements(d->'operators') e LOOP
    IF (o->>'until')::bigint > greatest((o->>'from')::bigint, (m->>'issuedAt')::bigint) + 7776000 THEN RAISE EXCEPTION '% would count for more than 90 days', o->>'person' USING ERRCODE = 'CW017'; END IF;
    IF NOT coalesce(old->'operators' @> jsonb_build_array(o - 'until'), false) AND (o->>'from')::bigint < (m->>'issuedAt')::bigint + wait THEN RAISE EXCEPTION '% is new, and has to wait', o->>'person' USING ERRCODE = 'CW017'; END IF;
  END LOOP;
  IF m->>'action' = 'recover' AND (d->'terms' <> old->'terms' OR d->'rpc' <> old->'rpc' OR d->'recovery' <> old->'recovery') THEN RAISE EXCEPTION 'a recovery can change nothing but the operators' USING ERRCODE = 'CW017'; END IF;
END $$;

-- Puts a new list in force. What a revoked key approved after the last entry at which it is trusted counts no longer:
-- everything undecided is held, a response that it gave up is not given up, and a refund needs a new approval.
CREATE FUNCTION canon_witness._install_list(p_document text) RETURNS bigint LANGUAGE plpgsql AS $$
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

-- ----------------------------------------------------------------------------------------------------------- the API

-- As before, and never without a list of operators.
CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this API needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.lists) THEN RAISE EXCEPTION 'there is no list of operators yet' USING ERRCODE = 'CW016'; END IF;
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

-- As before, and says what the newest list is, computed from the list itself each time.
DROP FUNCTION canon_witness.beat(text, text, bigint, text);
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

-- What proves the approvals in the history, for whoever wants to check them.
CREATE FUNCTION canon_witness.evidence(p_after bigint) RETURNS TABLE (seq bigint, message jsonb, signatures jsonb, at double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.seq, a.message, a.signatures, extract(epoch FROM h.at)::double precision FROM canon_witness.approvals a JOIN canon_witness.history h ON h.seq = a.seq WHERE a.seq > p_after ORDER BY a.seq
$$;
CREATE FUNCTION canon_witness.operator_lists() RETURNS TABLE (version bigint, document text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT l.version, l.document FROM canon_witness.lists l ORDER BY l.version $$;

-- --------------------------------------------------------------------------------------------------------- operators

DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text, closed boolean, disproved boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash, p.closed, p.disproved FROM canon_witness.payments p WHERE p.key = p_key
$$;

-- One operator says that another must not approve anything for now. It ends with the next list, which takes two others.
CREATE FUNCTION canon_witness.suspend(p_person text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE l canon_witness.lists;
BEGIN
  PERFORM canon_witness._lock();
  PERFORM canon_witness._person(session_user);
  l := canon_witness._list();
  IF NOT l.document::jsonb->'operators' @> jsonb_build_array(jsonb_build_object('person', p_person)) THEN RAISE EXCEPTION '% is not on the list of operators', p_person USING ERRCODE = 'CW016'; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.kind = 'suspend' AND h.key = p_person AND h.data = l.version::text) THEN
    PERFORM canon_witness._append('suspend', p_person, l.version::text, session_user);
  END IF;
END $$;

DROP FUNCTION canon_witness.pending_approvals();
CREATE FUNCTION canon_witness.pending_approvals() RETURNS TABLE (id bigint, action text, target text, detail text, requested_by text, requested_at timestamptz, message jsonb, signatures jsonb, payload text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id, a.action, a.target, a.detail, a.requested_by, a.requested_at, a.message, a.signatures, p.records FROM canon_witness.approvals a LEFT JOIN canon_witness.proposals p ON p.id = a.id
  WHERE a.approved_by IS NULL AND a.request_id IS NOT NULL ORDER BY a.id
$$;

DROP FUNCTION canon_witness.propose_import(integer, bigint, text, text);
DROP FUNCTION canon_witness.request(text, text, bigint, text, text);
-- The first of two operators hands in the message and their signature of it. `p_payload` is what an import puts back, or
-- the new list. `disprove`: a payment that was called void was made. `list`: there are new operators, or other terms.
CREATE FUNCTION canon_witness.request(p_version integer, p_message jsonb, p_signature text, p_payload text DEFAULT NULL) RETURNS bigint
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

DROP FUNCTION canon_witness.approve(bigint, text);
-- The second operator signs the same message. `p_content` is what they arrived at themselves.
CREATE FUNCTION canon_witness.approve(p_id bigint, p_content text, p_signature text) RETURNS text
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

-- The first list, which everyone on it signed, or one that the three recovery keys signed while everything is stopped.
-- Only the owner of the witness can run this. It decides nothing, and an API accepts it only if its own settings do.
CREATE FUNCTION canon_witness.establish(p_version integer, p_message jsonb, p_signatures jsonb, p_document text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state := canon_witness._lock(); n bigint; p_action text := p_message->>'action';
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this command needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF p_action NOT IN ('start', 'recover') OR (p_action = 'start') <> NOT EXISTS (SELECT 1 FROM canon_witness.lists) THEN RAISE EXCEPTION 'the first list starts the operators, and only a later one can recover them' USING ERRCODE = 'CW017'; END IF;
  IF p_action = 'recover' AND NOT s.frozen THEN RAISE EXCEPTION 'the operators can be recovered only while everything is stopped' USING ERRCODE = 'CW014'; END IF;
  PERFORM canon_witness._fits(p_message);
  PERFORM canon_witness._new_list(p_message, p_document);
  n := canon_witness._install_list(p_document);
  PERFORM canon_witness._append(p_action, p_message->>'target', p_action || ' ' || n || ' ' || (p_message->>'content'), session_user);
  INSERT INTO canon_witness.approvals (action, target, detail, requested_by, approved_by, approved_at, request_id, message, signatures, seq)
    VALUES (p_action, p_message->>'target', (p_message->>'seq') || ' ' || substr(p_message->>'head', 3) || ' ' || canon_witness._server() || ' ', p_action, session_user, clock_timestamp(), p_message->>'requestId', p_message, p_signatures, (SELECT t.seq FROM canon_witness.state t));
  RETURN n;
END $$;

DROP FUNCTION canon_witness.refund_approval(text);
-- Who agreed to the refund of a payment, and from which wallet, with signatures that still count. `others` are wallets
-- that it was agreed to pay from earlier: the nonce protects against paying twice from one wallet, and not from two.
CREATE FUNCTION canon_witness.refund_approval(p_key text) RETURNS TABLE (requested_by text, approved_by text, wallet text, content text, others text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.requested_by, a.approved_by, split_part(a.detail, ' ', 4), a.message->>'content',
    ARRAY(SELECT DISTINCT split_part(o.detail, ' ', 4) FROM canon_witness.approvals o WHERE o.action = 'refund' AND o.target = p_key AND o.approved_by IS NOT NULL AND lower(split_part(o.detail, ' ', 4)) <> lower(split_part(a.detail, ' ', 4)))
  FROM canon_witness.approvals a WHERE a.action = 'refund' AND a.target = p_key AND a.seq IS NOT NULL AND NOT a.void ORDER BY a.id DESC LIMIT 1
$$;

REVOKE ALL ON canon_witness.lists FROM PUBLIC;
REVOKE ALL ON FUNCTION canon_witness._list, canon_witness._person, canon_witness._fits, canon_witness._new_list, canon_witness._install_list, canon_witness.beat, canon_witness.evidence, canon_witness.operator_lists,
  canon_witness.payment, canon_witness.suspend, canon_witness.pending_approvals, canon_witness.request, canon_witness.approve, canon_witness.establish, canon_witness.refund_approval FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.beat, canon_witness.evidence, canon_witness.operator_lists TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.evidence, canon_witness.operator_lists, canon_witness.payment, canon_witness.suspend, canon_witness.pending_approvals, canon_witness.request, canon_witness.approve, canon_witness.refund_approval TO canon_witness_operator;
