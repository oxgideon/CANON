-- Undoes version 3. `witness downgrade` runs this in one transaction, and only while the API has written nothing since the
-- upgrade. So no payment was registered late, and no record loses anything.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM canon_witness.payments WHERE late_transaction IS NOT NULL) THEN RAISE EXCEPTION 'payments were registered late, and version 2 cannot keep their evidence'; END IF;
END $$;

DROP FUNCTION canon_witness.register_late(text, text, bigint, text, timestamptz, text, bigint, text, text, integer, bigint, text);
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
  IF p.decision IS NULL AND (p.held IS NULL OR p_decision = 'void') THEN
    UPDATE canon_witness.payments SET decision = p_decision, content_hash = p_content_hash, held = NULL WHERE key = p_key RETURNING * INTO p;
    PERFORM canon_witness._append('decide', p_key, p_decision || ' ' || coalesce(p_content_hash, ''), 'api');
  END IF;
  RETURN QUERY SELECT t.seq, t.head, p.decision, p.content_hash, p.held FROM canon_witness.state t;
END $$;

DROP FUNCTION canon_witness.payment(text);
CREATE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.epoch, p.valid_before, p.terms, p.held, p.decision, p.content_hash FROM canon_witness.payments p WHERE p.key = p_key
$$;

DROP FUNCTION canon_witness.held_payments();
CREATE FUNCTION canon_witness.held_payments() RETURNS TABLE (key text, held text, valid_before bigint, terms text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.key, p.held, p.valid_before, p.terms FROM canon_witness.payments p WHERE p.decision IS NULL AND p.held IS NOT NULL ORDER BY p.valid_before
$$;

DROP FUNCTION canon_witness.quarantine(jsonb, integer);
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

DROP INDEX canon_witness.payments_late_transfer;
ALTER TABLE canon_witness.payments DROP CONSTRAINT payments_late_check, DROP COLUMN late_transaction, DROP COLUMN late_log_index, DROP COLUMN late_block, DROP COLUMN late_block_hash;
UPDATE canon_witness.state SET version = 2;

REVOKE ALL ON FUNCTION canon_witness.payment, canon_witness.held_payments, canon_witness.quarantine FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.payment, canon_witness.held_payments, canon_witness.quarantine TO canon_witness_operator;
