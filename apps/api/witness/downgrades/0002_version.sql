-- Undoes version 2. Every record stays: what goes is the version, and the rule that needs it.
-- `witness downgrade` runs this in one transaction, and only while the API has written nothing since the upgrade.

CREATE OR REPLACE FUNCTION canon_witness._server() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '/' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)
$$;

DROP FUNCTION canon_witness.open(text, text, integer);
DROP FUNCTION canon_witness.about();
ALTER TABLE canon_witness.state DROP COLUMN version;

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

REVOKE ALL ON FUNCTION canon_witness.open FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.open TO canon_witness_api;
