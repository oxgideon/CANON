-- Version 3: a payment that was taken, although CANON stopped before it could register it, gets a record after all. The API
-- proves to itself, with two RPC providers, that a finalized block has it. The witness cannot look at the chain. So it
-- trusts the API for that, keeps the evidence for people to check, and holds the payment until two of them release it.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

UPDATE canon_witness.state SET version = 3;

ALTER TABLE canon_witness.payments
  -- Where the payment is on the chain. Set only for one that was registered late.
  ADD COLUMN late_transaction text,
  ADD COLUMN late_log_index integer,
  ADD COLUMN late_block bigint,
  ADD COLUMN late_block_hash text,
  ADD CONSTRAINT payments_late_check CHECK (num_nonnulls(late_transaction, late_log_index, late_block, late_block_hash) IN (0, 4));
-- One transfer pays for one call.
CREATE UNIQUE INDEX payments_late_transfer ON canon_witness.payments (late_transaction, late_log_index);

-- Records a payment that was already taken. It is always held, and `confirm` does not free it: that says that nothing was
-- lost, and here something is missing. Asking again returns the record, and anything that contradicts it changes nothing.
CREATE FUNCTION canon_witness.register_late(p_holder text, p_epoch text, p_seq bigint, p_head text, p_deadline timestamptz, p_key text, p_valid_before bigint, p_terms text,
  p_transaction text, p_log_index integer, p_block bigint, p_block_hash text)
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
  ELSIF p.valid_before <> p_valid_before OR p.terms <> p_terms
    -- One that was registered in time needs no evidence.
    OR (p.late_transaction IS NOT NULL AND (p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash) IS DISTINCT FROM (p_transaction, p_log_index, p_block, p_block_hash)) THEN
    RAISE EXCEPTION 'this contradicts the record of the payment' USING ERRCODE = 'CW012';
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

-- As before, and the terms have to be the ones on record.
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

-- As before, except that a payment registered late can never be void: there is evidence that it was made.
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

-- As before, with the evidence.
DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash FROM canon_witness.payments p WHERE p.key = p_key
$$;

DROP FUNCTION canon_witness.held_payments();
CREATE FUNCTION canon_witness.held_payments() RETURNS TABLE (key text, held text, valid_before bigint, terms text, late_transaction text, late_log_index integer, late_block bigint, late_block_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.held, p.valid_before, p.terms, p.late_transaction, p.late_log_index, p.late_block, p.late_block_hash FROM canon_witness.payments p WHERE p.decision IS NULL AND p.held IS NOT NULL ORDER BY p.valid_before
$$;

-- As before, for the version that the caller names. It puts back late registrations too.
DROP FUNCTION canon_witness.quarantine(jsonb);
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

REVOKE ALL ON FUNCTION canon_witness.register_late, canon_witness.payment, canon_witness.held_payments, canon_witness.quarantine FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.payment, canon_witness.held_payments, canon_witness.quarantine TO canon_witness_operator;
GRANT EXECUTE ON FUNCTION canon_witness.register_late TO canon_witness_api;
