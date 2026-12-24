-- Version 2: the witness knows its own version, and starts an epoch only for an API that was made for it.
-- `witness upgrade` runs this in one transaction, and checks every record before and after. Never run it by hand.

ALTER TABLE canon_witness.state ADD COLUMN version integer;
UPDATE canon_witness.state SET version = 2;
ALTER TABLE canon_witness.state ALTER COLUMN version SET NOT NULL;

-- An upgrade counts as another server, so it stops the API, and voids what operators asked for before it, until two of
-- them have confirmed.
CREATE OR REPLACE FUNCTION canon_witness._server() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '/' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8) || '/v' || (SELECT version FROM canon_witness.state)
$$;

-- What anyone has to know before anything else.
CREATE FUNCTION canon_witness.about() RETURNS TABLE (version integer, deployment text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.version, s.deployment FROM canon_witness.state s
$$;

-- As before, for the version that the caller names. The form without a version is gone, so an API from before versions
-- existed can start no epoch, and every other change needs one.
DROP FUNCTION canon_witness.open(text, text);
CREATE FUNCTION canon_witness.open(p_holder text, p_epoch text, p_version integer) RETURNS TABLE (deployment text, seq bigint, head text, held bigint, min_valid_before bigint, now_ms double precision)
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

REVOKE ALL ON FUNCTION canon_witness.open, canon_witness.about FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon_witness.open, canon_witness.about TO canon_witness_api;
GRANT EXECUTE ON FUNCTION canon_witness.about TO canon_witness_operator;
