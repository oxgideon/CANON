-- Version 7: the API alone decides nothing any more. It proposes, or two operators do, and a payment checker with a login,
-- a key and providers of its own confirms, if it finds the same on the chain. The checker alone decides nothing either: it
-- records what the chain shows, and completes a proposal of somebody else. Decisions from before stay as they are.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

UPDATE canon_witness.state SET version = 7;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'canon_witness_checker') THEN CREATE ROLE canon_witness_checker NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA canon_witness TO canon_witness_checker;

ALTER TABLE canon_witness.state ADD COLUMN checker_seen timestamptz;
-- What waits for the checker: at most one proposal by the API and one by two operators for each payment. `data` is what
-- the decision would say, and `seq` the entry that proposed it.
CREATE TABLE canon_witness.intents (
  key text NOT NULL REFERENCES canon_witness.payments (key), origin text NOT NULL CHECK (origin IN ('api', 'operators')), data text NOT NULL, seq bigint NOT NULL UNIQUE,
  PRIMARY KEY (key, origin)
);
-- What the checker found on the chain. None of them is ever changed.
CREATE TABLE canon_witness.facts (key text NOT NULL REFERENCES canon_witness.payments (key), kind text NOT NULL, data text NOT NULL, seq bigint NOT NULL UNIQUE, PRIMARY KEY (key, kind));
-- One transfer pays for one call.
CREATE UNIQUE INDEX ON canon_witness.facts (split_part(data, ' ', 3), split_part(data, ' ', 4)) WHERE kind = 'paid_final';

-- Responses that operators gave up before are their proposals now.
INSERT INTO canon_witness.intents SELECT p.key, 'operators', 'refund ', (SELECT max(h.seq) FROM canon_witness.history h WHERE h.key = p.key AND h.kind = 'close') FROM canon_witness.payments p WHERE p.closed AND p.decision IS NULL;

-- Puts a proposal in the place of an earlier one from the same side. The entry that says so is the newest.
CREATE FUNCTION canon_witness._intend(p_key text, p_origin text, p_data text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO canon_witness.intents SELECT p_key, p_origin, p_data, s.seq FROM canon_witness.state s ON CONFLICT (key, origin) DO UPDATE SET data = excluded.data, seq = excluded.seq
$$;
-- Whether the payer had 30 days to collect the response, by the witness's own clock.
CREATE FUNCTION canon_witness._overdue(p_key text) RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT min(h.at) <= clock_timestamp() - interval '30 days' FROM canon_witness.history h WHERE h.key = p_key AND h.kind IN ('register', 'late')
$$;

-- ----------------------------------------------------------------------------------------------------------- the API

-- As before, and never without a key for the checker, because nothing could be decided then.
CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer, p_seq bigint, p_head text, p_held bigint, p_at bigint, p_signature text) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock(); n bigint;
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this API needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  IF NOT EXISTS (SELECT 1 FROM canon_witness.lists) THEN RAISE EXCEPTION 'there is no list of operators yet' USING ERRCODE = 'CW016'; END IF;
  IF (canon_witness._list()).document::jsonb->'terms'->>'checker' IS NULL THEN RAISE EXCEPTION 'the operators have approved no key for the checker' USING ERRCODE = 'CW018'; END IF;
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

-- As before, and says how long ago the checker was seen.
DROP FUNCTION canon_witness.beat(text, text, bigint, text);
CREATE FUNCTION canon_witness.beat(p_holder text, p_epoch text, p_seq bigint, p_head text) RETURNS TABLE (seq bigint, head text, now_ms double precision, list text, checker_ms double precision)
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
  RETURN QUERY SELECT t.seq, t.head, extract(epoch FROM clock_timestamp())::double precision * 1000, (SELECT '0x' || encode(sha256(convert_to(l.document, 'UTF8')), 'hex') FROM canon_witness.lists l ORDER BY l.version DESC LIMIT 1), extract(epoch FROM clock_timestamp() - t.checker_seen)::double precision * 1000 FROM canon_witness.state t;
END $$;

DROP FUNCTION canon_witness.register_late(text, text, bigint, text, timestamptz, text, bigint, text, text, integer, bigint, text, bigint, text),
  canon_witness.decide(text, text, bigint, text, timestamptz, text, text, text, bigint, text), canon_witness.correct(text, text, bigint, text, timestamptz, text, text, text, bigint, text);
-- What the API would decide: `response <hash>`, `refund `, `void `, or `correct <transaction> <hash>` for a payment that a
-- reorganization moved. Decides nothing. Asking again is safe, and says what was decided meanwhile.
CREATE FUNCTION canon_witness.propose(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_data text, p_at bigint, p_signature text)
RETURNS TABLE (seq bigint, head text, decision text, content_hash text, held text, corrected_transaction text, correction_hash text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE p canon_witness.payments; what text := split_part(p_data, ' ', 1); possible boolean;
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
  IF (p_data ~ '^(response [0-9a-f]{64}|refund |void |correct 0x[0-9a-f]{64} [0-9a-f]{64})$') IS NOT TRUE THEN RAISE EXCEPTION 'this is not a proposal' USING ERRCODE = 'CW012'; END IF;
  IF what = 'correct' THEN
    IF p.decision IS DISTINCT FROM 'response' THEN RAISE EXCEPTION 'only a delivered response can be corrected' USING ERRCODE = 'CW008'; END IF;
    possible := p.correction_hash IS NULL;
  ELSE possible := p.decision IS NULL AND p.held IS NULL AND NOT (what = 'void' AND p.late_transaction IS NOT NULL) AND NOT (what = 'response' AND p.closed);
    IF possible AND what = 'refund' AND NOT p.closed AND canon_witness._overdue(p_key) IS NOT TRUE THEN RAISE EXCEPTION 'the payer can still collect the response' USING ERRCODE = 'CW013'; END IF;
  END IF;
  IF possible AND NOT EXISTS (SELECT 1 FROM canon_witness.intents i WHERE i.key = p_key AND i.origin = 'api' AND i.data = p_data) THEN
    PERFORM canon_witness._append('propose', p_key, p_data, 'api');
    PERFORM canon_witness._signed(p_at, p_signature);
    PERFORM canon_witness._intend(p_key, 'api', p_data);
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, canon_witness._held(p), p.corrected_transaction, p.correction_hash FROM canon_witness.state t;
END $$;

-- ------------------------------------------------------------------------------------------------------- the checker

-- What every change by the checker has to prove: it knows the whole history, and this is the server that operators confirmed.
CREATE FUNCTION canon_witness._checking(p_version integer, p_seq bigint, p_head text) RETURNS canon_witness.state LANGUAGE plpgsql AS $$
DECLARE s canon_witness.state := canon_witness._lock();
BEGIN
  IF p_version IS DISTINCT FROM s.version THEN RAISE EXCEPTION 'the witness has version %, and this checker needs version %', s.version, p_version USING ERRCODE = 'CW011'; END IF;
  IF s.server IS DISTINCT FROM canon_witness._server() THEN RAISE EXCEPTION 'the witness restarted, was restored or was promoted' USING ERRCODE = 'CW001'; END IF;
  IF s.seq <> p_seq OR s.head <> p_head THEN RAISE EXCEPTION 'witness history changed' USING ERRCODE = 'CW004'; END IF;
  RETURN s;
END $$;
-- Records an entry by the checker with its signature.
CREATE FUNCTION canon_witness._checked(p_kind text, p_key text, p_data text, p_at bigint, p_signature text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF (canon_witness._list()).document::jsonb->'terms'->>'checker' IS NULL THEN RAISE EXCEPTION 'the operators have approved no key for the checker' USING ERRCODE = 'CW018'; END IF;
  IF p_at IS NULL OR coalesce(p_signature, '') !~ '^0x[0-9a-f]{130}$' THEN RAISE EXCEPTION 'nobody signed this entry' USING ERRCODE = 'CW018'; END IF;
  PERFORM canon_witness._append(p_kind, p_key, p_data, 'checker');
  INSERT INTO canon_witness.signatures SELECT s.seq, p_at, p_signature FROM canon_witness.state s;
END $$;
-- Two operators agreed to pay it back, and neither key was revoked since.
CREATE FUNCTION canon_witness._repaid(p_key text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.action = 'refund' AND a.target = p_key AND a.seq IS NOT NULL AND NOT a.void)
$$;

-- Says that the checker is there. While it is not, the API charges nobody.
CREATE FUNCTION canon_witness.heartbeat(p_version integer) RETURNS TABLE (seq bigint, head text, now_ms double precision, frozen boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._lock();
BEGIN
  PERFORM canon_witness._checking(p_version, s.seq, s.head);
  UPDATE canon_witness.state SET checker_seen = clock_timestamp();
  RETURN QUERY SELECT s.seq, s.head, extract(epoch FROM clock_timestamp())::double precision * 1000, s.frozen;
END $$;

-- The checker has read and checked everything up to here. It does this when no key of its own has signed anything yet,
-- so that a copy without its signature can be told from one that it knows.
CREATE FUNCTION canon_witness.adopt(p_version integer, p_seq bigint, p_head text, p_at bigint, p_signature text) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._checking(p_version, p_seq, p_head);
BEGIN
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  PERFORM canon_witness._checked('check', '', '', p_at, p_signature);
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

-- A payment that was never registered, and that a finalized block has. It is held until two operators release it.
CREATE FUNCTION canon_witness.record_late(p_version integer, p_seq bigint, p_head text, p_key text, p_valid_before bigint, p_terms text, p_transaction text, p_log_index integer, p_block bigint, p_block_hash text, p_at bigint, p_signature text)
RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._checking(p_version, p_seq, p_head); p canon_witness.payments;
BEGIN
  IF s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  IF (p_transaction ~ '^0x[0-9a-f]{64}$' AND p_block_hash ~ '^0x[0-9a-f]{64}$' AND p_log_index >= 0 AND p_block > 0 AND p_terms <> '' AND p_terms !~ '\s') IS NOT TRUE THEN
    RAISE EXCEPTION 'this is not evidence of a payment' USING ERRCODE = 'CW012';
  END IF;
  p := canon_witness._payment(p_key);
  IF p.key IS NULL THEN
    IF EXISTS (SELECT 1 FROM canon_witness.payments WHERE late_transaction = p_transaction AND late_log_index = p_log_index)
      OR EXISTS (SELECT 1 FROM canon_witness.facts f WHERE f.kind = 'paid_final' AND split_part(f.data, ' ', 3) = p_transaction AND split_part(f.data, ' ', 4) = p_log_index::text) THEN
      RAISE EXCEPTION 'this transfer paid for another call' USING ERRCODE = 'CW012';
    END IF;
    INSERT INTO canon_witness.payments (key, epoch, valid_before, terms, held, late_transaction, late_log_index, late_block, late_block_hash)
      VALUES (p_key, 'checker', p_valid_before, p_terms, 'unregistered', p_transaction, p_log_index, p_block, p_block_hash);
    PERFORM canon_witness._checked('late', p_key, concat_ws(' ', p_valid_before, 'checker', p_terms, p_transaction, p_log_index, p_block, p_block_hash), p_at, p_signature);
  ELSIF p.valid_before <> p_valid_before OR p.terms <> p_terms
    -- One that was registered in time needs no evidence.
    OR (p.late_transaction IS NOT NULL AND (p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash) IS DISTINCT FROM (p_transaction, p_log_index, p_block, p_block_hash)) THEN
    RAISE EXCEPTION 'this contradicts the record of the payment' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

-- What the chain shows about a payment. By itself this decides nothing.
--   paid_seen, paid_final   <recipient> <units> <transaction> <log index> <block> <block hash>: the payment as it was made.
--                           The recipient and the amount can be others than were registered, and then no response is possible
--   never_paid_final        <expired|cancelled|elsewhere> <transaction or -> <block> <block hash>: it can never be made
--   refund_paid_final       <wallet> <units> <transaction> <log index> <block> <block hash>
CREATE FUNCTION canon_witness.state_fact(p_version integer, p_seq bigint, p_head text, p_key text, p_kind text, p_data text, p_at bigint, p_signature text) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._checking(p_version, p_seq, p_head); p canon_witness.payments := canon_witness._payment(p_key); known text := (SELECT f.data FROM canon_witness.facts f WHERE f.key = p_key AND f.kind = p_kind);
BEGIN
  IF p.key IS NULL THEN RAISE EXCEPTION 'the payment was never registered' USING ERRCODE = 'CW008'; END IF;
  IF (CASE WHEN p_kind IN ('paid_seen', 'paid_final', 'refund_paid_final') THEN p_data ~ '^0x[0-9a-f]{40} [1-9]\d{0,77} 0x[0-9a-f]{64} \d{1,9} \d{1,18} 0x[0-9a-f]{64}$'
    WHEN p_kind = 'never_paid_final' THEN p_data ~ '^(expired -|(cancelled|elsewhere) 0x[0-9a-f]{64}) \d{1,18} 0x[0-9a-f]{64}$' END) IS NOT TRUE THEN RAISE EXCEPTION 'this is not a fact' USING ERRCODE = 'CW012'; END IF;
  IF known IS NULL THEN
    -- While everything is stopped, only what operators wait for. Anything else would come between their looking and their approval.
    IF s.frozen AND NOT canon_witness._repaid(p_key) AND NOT EXISTS (SELECT 1 FROM canon_witness.intents i WHERE i.key = p_key AND i.origin = 'operators') THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
    IF (p_kind IN ('paid_seen', 'paid_final') AND EXISTS (SELECT 1 FROM canon_witness.facts f WHERE f.key = p_key AND f.kind = 'never_paid_final'))
      OR (p_kind = 'never_paid_final' AND (p.late_transaction IS NOT NULL OR EXISTS (SELECT 1 FROM canon_witness.facts f WHERE f.key = p_key AND f.kind = 'paid_final')))
      OR (p_kind = 'paid_final' AND EXISTS (SELECT 1 FROM canon_witness.facts f WHERE f.kind = 'paid_final' AND split_part(f.data, ' ', 3) = split_part(p_data, ' ', 3) AND split_part(f.data, ' ', 4) = split_part(p_data, ' ', 4)))
      OR (p_kind = 'refund_paid_final' AND NOT canon_witness._repaid(p_key)) THEN RAISE EXCEPTION 'this contradicts what is on record' USING ERRCODE = 'CW012'; END IF;
    PERFORM canon_witness._checked('fact', p_key, p_kind || ' ' || p_data, p_at, p_signature);
    INSERT INTO canon_witness.facts SELECT p_key, p_kind, p_data, t.seq FROM canon_witness.state t;
  ELSIF known <> p_data THEN RAISE EXCEPTION 'something else is on record, and a fact is never changed' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

-- Completes one exact proposal, which is the one final decision. It takes the facts for it, and nothing at all is decided
-- about a held payment, except that two operators who say it was never made can be right. There is nothing here that the
-- checker could decide without a proposal of somebody else.
CREATE FUNCTION canon_witness.confirm(p_version integer, p_seq bigint, p_head text, p_key text, p_proposal bigint, p_at bigint, p_signature text) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE s canon_witness.state := canon_witness._checking(p_version, p_seq, p_head); p canon_witness.payments := canon_witness._payment(p_key); i canon_witness.intents; what text; seen text; paid text; never text; terms text;
BEGIN
  SELECT * INTO i FROM canon_witness.intents WHERE key = p_key AND seq = p_proposal;
  IF i.key IS NULL THEN RAISE EXCEPTION 'nobody proposes this' USING ERRCODE = 'CW012'; END IF;
  IF s.frozen AND i.origin = 'api' THEN RAISE EXCEPTION 'an operator stopped all payments' USING ERRCODE = 'CW014'; END IF;
  what := split_part(i.data, ' ', 1);
  SELECT max(f.data) FILTER (WHERE f.kind = 'paid_seen'), max(f.data) FILTER (WHERE f.kind = 'paid_final'), max(f.data) FILTER (WHERE f.kind = 'never_paid_final') INTO seen, paid, never FROM canon_witness.facts f WHERE f.key = p_key;
  terms := split_part(p.terms, ',', 3) || ' ' || split_part(p.terms, ',', 4) || ' ';
  IF what = 'correct' THEN
    IF (p.decision = 'response' AND p.correction_hash IS NULL AND starts_with(paid, terms) AND split_part(paid, ' ', 3) = split_part(i.data, ' ', 2)) IS NOT TRUE THEN RAISE EXCEPTION 'the facts do not support this' USING ERRCODE = 'CW012'; END IF;
    UPDATE canon_witness.payments SET corrected_transaction = split_part(i.data, ' ', 2), correction_hash = split_part(i.data, ' ', 3) WHERE key = p_key;
    PERFORM canon_witness._checked('correct', p_key, substr(i.data, 9), p_at, p_signature);
  ELSE
    IF p.decision IS NOT NULL OR (p.held IS NOT NULL AND NOT (what = 'void' AND i.origin = 'operators')) THEN RAISE EXCEPTION 'this payment is held, or was decided' USING ERRCODE = 'CW012'; END IF;
    IF (CASE what WHEN 'response' THEN NOT p.closed AND never IS NULL AND starts_with(coalesce(paid, seen), terms) WHEN 'refund' THEN paid IS NOT NULL AND (p.closed OR canon_witness._overdue(p_key))
      WHEN 'void' THEN never IS NOT NULL AND p.late_transaction IS NULL END) IS NOT TRUE THEN RAISE EXCEPTION 'the facts do not support this' USING ERRCODE = 'CW012'; END IF;
    UPDATE canon_witness.payments SET decision = what, content_hash = nullif(split_part(i.data, ' ', 2), ''), held = NULL WHERE key = p_key;
    PERFORM canon_witness._checked('decide', p_key, i.data, p_at, p_signature);
  END IF;
  DELETE FROM canon_witness.intents WHERE key = p_key;
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

-- What there is to look at: proposals that could be confirmed, responses whose payment was not final yet, and refunds that
-- two operators approved. All of it, a page at a time, or what there is about one payment. `registered` is in seconds, by the witness's own clock.
CREATE FUNCTION canon_witness.work(p_after bigint, p_limit integer, p_key text DEFAULT NULL) RETURNS TABLE (why text, key text, data text, seq bigint, valid_before bigint, terms text, registered double precision, facts jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT w.why, w.key, w.data, w.seq, p.valid_before, p.terms, (SELECT extract(epoch FROM min(h.at))::double precision FROM canon_witness.history h WHERE h.key = w.key AND h.kind IN ('register', 'late')),
    (SELECT jsonb_object_agg(f.kind, f.data) FROM canon_witness.facts f WHERE f.key = w.key)
  FROM (
    SELECT i.origin AS why, i.key, i.data, i.seq FROM canon_witness.intents i JOIN canon_witness.payments q ON q.key = i.key CROSS JOIN canon_witness.state s
      WHERE CASE i.origin WHEN 'api' THEN NOT s.frozen AND (q.held IS NULL OR i.data LIKE 'correct %') ELSE q.held IS NULL OR i.data = 'void ' END
    UNION ALL SELECT 'final', f.key, f.data, f.seq FROM canon_witness.facts f CROSS JOIN canon_witness.state s
      WHERE f.kind = 'paid_seen' AND NOT s.frozen AND NOT EXISTS (SELECT 1 FROM canon_witness.facts o WHERE o.key = f.key AND o.kind IN ('paid_final', 'never_paid_final'))
    UNION ALL SELECT DISTINCT ON (a.target) 'refund', a.target, split_part(a.detail, ' ', 4), a.seq FROM canon_witness.approvals a
      WHERE a.action = 'refund' AND a.seq IS NOT NULL AND NOT a.void AND NOT EXISTS (SELECT 1 FROM canon_witness.facts o WHERE o.key = a.target AND o.kind = 'refund_paid_final')
  ) w JOIN canon_witness.payments p ON p.key = w.key WHERE w.seq > p_after AND (p_key IS NULL OR w.key = p_key) ORDER BY w.seq LIMIT p_limit
$$;

-- --------------------------------------------------------------------------------------------------------- operators

DROP FUNCTION canon_witness.status();
CREATE FUNCTION canon_witness.status() RETURNS TABLE (deployment text, seq bigint, head text, epoch text, holder text, lease_until timestamptz, confirmed_server text, current_server text,
  require_standby boolean, standbys bigint, min_valid_before bigint, held bigint, undecided bigint, frozen boolean, checker_seen timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.deployment, s.seq, s.head, s.epoch, s.holder, s.lease_until, s.server, canon_witness._server(), s.require_standby,
    (SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')), s.min_valid_before,
    (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND payments.held IS NOT NULL), (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL), s.frozen, s.checker_seen
  FROM canon_witness.state s
$$;

DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text, closed boolean, disproved boolean, facts jsonb, proposed jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash, p.closed, p.disproved,
    (SELECT jsonb_object_agg(f.kind, f.data) FROM canon_witness.facts f WHERE f.key = p.key), (SELECT jsonb_object_agg(i.origin, i.data) FROM canon_witness.intents i WHERE i.key = p.key) FROM canon_witness.payments p WHERE p.key = p_key
$$;

-- As before, and `void`: a payment, held or not, was never made. The checker has to find the same before it is so.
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
  IF m->>'action' IN ('release', 'close', 'void', 'disprove') AND EXISTS (SELECT 1 FROM canon_witness.history h WHERE h.key = m->>'target' AND h.seq > p_seq) THEN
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
    DELETE FROM canon_witness.intents i WHERE i.origin = 'operators' AND EXISTS (SELECT 1 FROM canon_witness.approvals a WHERE a.seq = i.seq AND a.void);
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
  IF p_action NOT IN ('confirm', 'release', 'refund', 'close', 'resume', 'import', 'disprove', 'list', 'void') OR p_target IS NULL THEN RAISE EXCEPTION 'unknown action %', p_action; END IF;
  PERFORM canon_witness._fits(p_message);
  IF coalesce(p_signature, '') !~ '^0x[0-9a-f]{130}$' THEN RAISE EXCEPTION 'this is not a signature' USING ERRCODE = 'CW017'; END IF;
  IF p_action = 'confirm' AND s.frozen THEN RAISE EXCEPTION 'an operator stopped all payments. Use resume' USING ERRCODE = 'CW014'; END IF;
  IF p_action IN ('resume', 'import') AND NOT s.frozen THEN RAISE EXCEPTION 'nothing is stopped: freeze it first' USING ERRCODE = 'CW014'; END IF;
  IF p_action = 'release' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NOT NULL AND decision IS NULL) THEN RAISE EXCEPTION 'this payment is not held'; END IF;
  IF p_action = 'close' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND held IS NULL AND decision IS NULL AND (NOT closed OR EXISTS (SELECT 1 FROM canon_witness.intents i WHERE i.key = p_target AND i.origin = 'operators' AND i.data = 'void '))) THEN RAISE EXCEPTION 'this payment is held, decided or closed already, or not on record'; END IF;
  IF p_action = 'void' AND NOT EXISTS (SELECT 1 FROM canon_witness.payments WHERE key = p_target AND decision IS NULL AND late_transaction IS NULL) THEN RAISE EXCEPTION 'this payment is decided, or there is evidence that it was made, or it is not on record'; END IF;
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
    UPDATE canon_witness.payments p SET closed = true WHERE p.key = a.target AND p.decision IS NULL AND p.held IS NULL
      AND (NOT p.closed OR EXISTS (SELECT 1 FROM canon_witness.intents i WHERE i.key = p.key AND i.origin = 'operators' AND i.data = 'void '));
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN RAISE EXCEPTION 'this payment is held, or was decided meanwhile'; END IF;
  ELSIF a.action = 'void' THEN
    SELECT count(*) INTO n FROM canon_witness.payments p WHERE p.key = a.target AND p.decision IS NULL AND p.late_transaction IS NULL;
    IF n = 0 THEN RAISE EXCEPTION 'this payment was decided meanwhile'; END IF;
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
  -- What two operators want is a proposal like any other: the checker has to find the same on the chain.
  IF a.action IN ('close', 'void') THEN PERFORM canon_witness._intend(a.target, 'operators', CASE a.action WHEN 'close' THEN 'refund ' ELSE 'void ' END); END IF;
  RETURN coalesce(done, CASE a.action WHEN 'refund' THEN 'refund approved for ' || a.target WHEN 'close' THEN 'the response is given up for ' || a.target WHEN 'void' THEN 'the checker is asked whether this can never be paid: ' || a.target WHEN 'disprove' THEN 'a refund is possible for ' || a.target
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
    IF kind IN ('copy', 'propose', 'fact', 'check', 'void', 'open', 'fence', 'confirm', 'release', 'refund', 'close', 'resume', 'import', 'disprove', 'list', 'start', 'recover', 'suspend', 'freeze', 'quarantine', 'upgrade', 'downgrade') THEN CONTINUE; END IF;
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
    IF kind IN ('decide', 'correct') THEN DELETE FROM canon_witness.intents WHERE key = k; END IF; -- As when it is confirmed.
    n := n + 1;
    -- As _append does it, but with one change of the state in the end, so that many records do not take ever longer.
    s.seq := s.seq + 1;
    s.head := encode(sha256(convert_to(s.head || E'\n' || s.seq || E'\n' || kind || E'\n' || k || E'\n' || d, 'UTF8')), 'hex');
    INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) VALUES (s.seq, s.head, kind, k, d, p_actor);
  END LOOP;
  UPDATE canon_witness.state SET seq = s.seq, head = s.head;
  RETURN n;
END $$;

REVOKE ALL ON canon_witness.intents, canon_witness.facts FROM PUBLIC;
REVOKE ALL ON FUNCTION canon_witness._intend, canon_witness._overdue, canon_witness._checking, canon_witness._checked, canon_witness._repaid, canon_witness.beat, canon_witness.propose, canon_witness.heartbeat, canon_witness.adopt, canon_witness.record_late,
  canon_witness.state_fact, canon_witness.confirm, canon_witness.work, canon_witness.status, canon_witness.payment FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.beat, canon_witness.propose TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.status, canon_witness.payment TO canon_witness_operator;
GRANT EXECUTE ON FUNCTION canon_witness.heartbeat, canon_witness.adopt, canon_witness.record_late, canon_witness.state_fact, canon_witness.confirm, canon_witness.work,
  canon_witness.about, canon_witness.entries, canon_witness.evidence, canon_witness.operator_lists, canon_witness.imported, canon_witness.payment TO canon_witness_checker;
