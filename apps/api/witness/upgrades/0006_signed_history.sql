-- Version 6: the API signs each entry that it makes, with a key that two operators approved in their list, before the entry
-- is recorded. A signature covers all of the history before it. It shows that the API proposed the entry, and not that
-- anyone paid. Postgres cannot check it, so it keeps it, and the API and every command check it, each for itself.
-- Entries from before the first list with such a key stay as they are: unsigned, and adopted by whoever approved that list.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

UPDATE canon_witness.state SET version = 6;

CREATE TABLE canon_witness.signatures (seq bigint PRIMARY KEY REFERENCES canon_witness.history (seq), at bigint NOT NULL, signature text NOT NULL);

-- Keeps the signature of the newest entry.
CREATE FUNCTION canon_witness._signed(p_at bigint, p_signature text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF (canon_witness._list()).document::jsonb->'terms'->>'historyKey' IS NULL THEN RAISE EXCEPTION 'the operators have approved no key for the history' USING ERRCODE = 'CW018'; END IF;
  IF p_at IS NULL OR coalesce(p_signature, '') !~ '^0x[0-9a-f]{130}$' THEN RAISE EXCEPTION 'nobody signed this entry' USING ERRCODE = 'CW018'; END IF;
  INSERT INTO canon_witness.signatures SELECT s.seq, p_at, p_signature FROM canon_witness.state s;
END $$;

-- ----------------------------------------------------------------------------------------------------------- the API

-- What the next `open` has to say.
CREATE FUNCTION canon_witness.opening() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND held IS NULL
$$;

-- For software from before, which does not sign. It gets the answer that it knows.
CREATE OR REPLACE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'the witness has a later version than %', p_version USING ERRCODE = 'CW011';
END $$;

-- As before, and what the API signed has to be what happens: the entry it follows, and how many payments it holds.
CREATE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer, p_seq bigint, p_head text, p_held bigint, p_at bigint, p_signature text) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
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

-- As before, each with the signature of the entry that it makes.
DROP FUNCTION canon_witness.fence(text, text, bigint, text, timestamptz), canon_witness.register(text, text, bigint, text, timestamptz, text, bigint, text, boolean),
  canon_witness.register_late(text, text, bigint, text, timestamptz, text, bigint, text, text, integer, bigint, text), canon_witness.decide(text, text, bigint, text, timestamptz, text, text, text),
  canon_witness.correct(text, text, bigint, text, timestamptz, text, text, text);
CREATE FUNCTION canon_witness.fence(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_at bigint, p_signature text) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM canon_witness._enter(p_holder, p_epoch, p_seq, p_head, p_deadline);
  PERFORM canon_witness._append('fence', '', '', 'api');
  PERFORM canon_witness._signed(p_at, p_signature);
  RETURN QUERY SELECT t.seq, t.head FROM canon_witness.state t;
END $$;

CREATE FUNCTION canon_witness.register(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_valid_before bigint, p_terms text, p_new boolean, p_at bigint, p_signature text)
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
    PERFORM canon_witness._signed(p_at, p_signature);
  ELSIF p.valid_before <> p_valid_before OR p.terms <> p_terms THEN RAISE EXCEPTION 'the record of this payment has other terms' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, canon_witness._held(p) FROM canon_witness.state t;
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

-- As before. The actor of an entry comes with its signature, if it has one.
CREATE OR REPLACE FUNCTION canon_witness.entries(p_after bigint, p_limit integer) RETURNS TABLE (seq bigint, head text, kind text, key text, data text, actor text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT h.seq, h.head, h.kind, h.key, h.data, concat_ws(' ', h.actor, s.at, s.signature) FROM canon_witness.history h LEFT JOIN canon_witness.signatures s ON s.seq = h.seq WHERE h.seq > p_after ORDER BY h.seq LIMIT p_limit
$$;

-- What operators signed to put back, for whoever wants to check it against the entries that it made.
CREATE FUNCTION canon_witness.imported(p_seq bigint) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.records FROM canon_witness.proposals p JOIN canon_witness.approvals a ON a.id = p.id WHERE a.seq = p_seq AND a.action = 'import'
$$;

-- --------------------------------------------------------------------------------------------------------- operators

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

REVOKE ALL ON canon_witness.signatures FROM PUBLIC;
REVOKE ALL ON FUNCTION canon_witness._signed, canon_witness.opening, canon_witness.open(text, text, integer, bigint, text, bigint, bigint, text), canon_witness.fence, canon_witness.register, canon_witness.register_late, canon_witness.decide, canon_witness.correct, canon_witness.imported FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.opening, canon_witness.open(text, text, integer, bigint, text, bigint, bigint, text), canon_witness.fence, canon_witness.register, canon_witness.register_late, canon_witness.decide, canon_witness.correct, canon_witness.imported TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.imported TO canon_witness_operator;
