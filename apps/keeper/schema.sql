-- The journal of one keeper: see Keepers in docs/ARCHITECTURE.md. Each of the two has a database of its own, in another
-- organization. Entries are only ever added, and each has the hash of the one before it. The keeper's program checks every
-- signature and the payment before it adds anything. What is here makes sure that, whatever that program does, no payment
-- gets a second outcome and nothing is changed or taken back.
CREATE SCHEMA canon_keeper;
REVOKE ALL ON SCHEMA canon_keeper FROM PUBLIC;

CREATE TABLE canon_keeper.state (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  frozen text,
  epoch bigint NOT NULL DEFAULT 1,
  seq bigint NOT NULL DEFAULT 0,
  head text NOT NULL DEFAULT '0x' || repeat('0', 64),
  -- The last entry that the checker compared with the witness. It never goes back.
  checked bigint NOT NULL DEFAULT 0
);
INSERT INTO canon_keeper.state DEFAULT VALUES;

CREATE TABLE canon_keeper.entries (
  seq bigint PRIMARY KEY,
  head text NOT NULL UNIQUE,
  epoch bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('list', 'archive', 'response', 'refund', 'unreadable', 'freeze', 'reopen')),
  payment text NOT NULL,
  request text NOT NULL UNIQUE,
  body text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX entries_one_each ON canon_keeper.entries (payment, kind) WHERE kind IN ('response', 'refund', 'unreadable');

-- The encrypted text of each response. Only the payer can open it.
CREATE TABLE canon_keeper.texts (payment text PRIMARY KEY, sealed text NOT NULL);
CREATE TABLE canon_keeper.archives (hash text PRIMARY KEY, document text NOT NULL);

CREATE FUNCTION canon_keeper._same() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'entries are never changed or removed'; END $$;
CREATE TRIGGER entries_stay BEFORE UPDATE OR DELETE OR TRUNCATE ON canon_keeper.entries FOR EACH STATEMENT EXECUTE FUNCTION canon_keeper._same();
CREATE TRIGGER texts_stay BEFORE UPDATE OR DELETE OR TRUNCATE ON canon_keeper.texts FOR EACH STATEMENT EXECUTE FUNCTION canon_keeper._same();
CREATE TRIGGER archives_stay BEFORE UPDATE OR DELETE OR TRUNCATE ON canon_keeper.archives FOR EACH STATEMENT EXECUTE FUNCTION canon_keeper._same();

CREATE FUNCTION canon_keeper._has(p_payment text, p_kind text) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT EXISTS (SELECT 1 FROM canon_keeper.entries WHERE payment = p_payment AND kind = p_kind) $$;

-- Adds exactly the entry that the program worked out, or nothing. Returns why it did not. `p_seen` and `p_seen_head`: the
-- entry that whoever signed this had seen. The same entry again changes nothing.
CREATE FUNCTION canon_keeper.append(p_seq bigint, p_head text, p_epoch bigint, p_kind text, p_payment text, p_request text, p_body text, p_seen bigint, p_seen_head text, p_text text, p_expires bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_keeper.state; e canon_keeper.entries;
BEGIN
  SELECT * INTO STRICT s FROM canon_keeper.state FOR UPDATE;
  SELECT * INTO e FROM canon_keeper.entries WHERE request = p_request;
  IF FOUND THEN RETURN CASE WHEN (e.seq, e.head) = (p_seq, p_head) THEN 'ok' ELSE 'used' END; END IF;
  IF p_seq <> s.seq + 1 OR p_epoch <> s.epoch THEN RETURN 'moved'; END IF;
  IF p_head <> '0x' || encode(sha256(convert_to(concat_ws(E'\n', s.head, p_seq, p_epoch, p_kind, p_payment, p_request, p_body), 'UTF8')), 'hex') THEN RETURN 'another history'; END IF;
  IF p_expires IS NOT NULL AND extract(epoch FROM clock_timestamp()) >= p_expires THEN RETURN 'expired'; END IF;
  IF p_seen IS NOT NULL AND NOT (p_seen = 0 AND p_seen_head = '0x' || repeat('0', 64)) AND NOT EXISTS (SELECT 1 FROM canon_keeper.entries WHERE seq = p_seen AND head = p_seen_head) THEN RETURN 'another history'; END IF;
  IF s.frozen IS NOT NULL AND p_kind NOT IN ('list', 'freeze', 'reopen') THEN RETURN 'frozen'; END IF;
  IF (p_kind IN ('response', 'refund', 'unreadable')) <> (p_payment ~ '^0x[0-9a-f]{64}$') THEN RETURN 'refused'; END IF;
  -- One outcome for each payment. A refund can follow a response only after everyone could see that it cannot be read.
  IF p_kind = 'response' AND (p_text IS NULL OR canon_keeper._has(p_payment, 'refund')) THEN RETURN 'other outcome'; END IF;
  IF p_kind = 'refund' AND canon_keeper._has(p_payment, 'response') AND NOT canon_keeper._has(p_payment, 'unreadable') THEN RETURN 'other outcome'; END IF;
  IF p_kind = 'unreadable' AND (NOT canon_keeper._has(p_payment, 'response') OR canon_keeper._has(p_payment, 'refund')) THEN RETURN 'other outcome'; END IF;
  IF p_kind IN ('response', 'refund', 'unreadable') AND canon_keeper._has(p_payment, p_kind) THEN RETURN 'other outcome'; END IF;
  IF p_kind = 'reopen' AND s.frozen IS NULL THEN RETURN 'not frozen'; END IF;
  IF p_kind = 'archive' AND NOT EXISTS (SELECT 1 FROM canon_keeper.archives WHERE hash = p_body) THEN RETURN 'refused'; END IF;
  INSERT INTO canon_keeper.entries (seq, head, epoch, kind, payment, request, body) VALUES (p_seq, p_head, p_epoch, p_kind, p_payment, p_request, p_body);
  IF p_kind = 'response' THEN INSERT INTO canon_keeper.texts VALUES (p_payment, p_text); END IF;
  UPDATE canon_keeper.state SET seq = p_seq, head = p_head,
    frozen = CASE p_kind WHEN 'freeze' THEN left(p_body, 1000) WHEN 'reopen' THEN NULL ELSE frozen END,
    epoch = epoch + (p_kind = 'reopen')::int;
  RETURN 'ok';
END $$;

-- What the checker compared with the witness. False if it is from before the last one, or about something else.
CREATE FUNCTION canon_keeper.compared(p_seq bigint, p_head text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s canon_keeper.state;
BEGIN
  SELECT * INTO STRICT s FROM canon_keeper.state FOR UPDATE;
  IF p_seq < s.checked OR NOT EXISTS (SELECT 1 FROM canon_keeper.entries WHERE seq = p_seq AND head = p_head) THEN RETURN false; END IF;
  UPDATE canon_keeper.state SET checked = p_seq;
  RETURN true;
END $$;

CREATE FUNCTION canon_keeper.add_archive(p_document text) RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO canon_keeper.archives VALUES ('0x' || encode(sha256(convert_to(p_document, 'UTF8')), 'hex'), p_document) ON CONFLICT DO NOTHING;
  SELECT '0x' || encode(sha256(convert_to(p_document, 'UTF8')), 'hex') $$;
CREATE FUNCTION canon_keeper.now_at() RETURNS canon_keeper.state LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT * FROM canon_keeper.state $$;
CREATE FUNCTION canon_keeper.entries_after(p_seq bigint, p_limit int) RETURNS SETOF canon_keeper.entries LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT * FROM canon_keeper.entries WHERE seq > p_seq ORDER BY seq LIMIT least(p_limit, 500) $$;
CREATE FUNCTION canon_keeper.text_of(p_payment text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT sealed FROM canon_keeper.texts WHERE payment = p_payment $$;
CREATE FUNCTION canon_keeper.archive_of(p_hash text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT document FROM canon_keeper.archives WHERE hash = p_hash $$;

DO $$ BEGIN CREATE ROLE canon_keeper_service NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA canon_keeper FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA canon_keeper FROM PUBLIC;
GRANT USAGE ON SCHEMA canon_keeper TO canon_keeper_service;
GRANT EXECUTE ON FUNCTION canon_keeper.append, canon_keeper.compared, canon_keeper.add_archive, canon_keeper.now_at, canon_keeper.entries_after, canon_keeper.text_of, canon_keeper.archive_of TO canon_keeper_service;
