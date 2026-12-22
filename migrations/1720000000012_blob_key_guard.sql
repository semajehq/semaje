-- Storage keys are never reused (docs/job-durability.md).
-- Once a blob row is deleted, its key is retired here and can never be attached to a new row, so the
-- stored object can be removed after the deleting transaction commits without racing a new producer.
-- Every insert/update of audio_blobs.storage_key, from any producer, goes through the trigger below:
--   * it serializes on the key (transaction advisory lock, also taken by the deleter in
--     storage/src/blobs.ts), then rejects a retired key, a key a live row already uses, or a key
--     that does not contain the row's own id (producers build keys with audioKey(org, id, ext)).
-- Existing rows are not rewritten or rejected: legacy duplicate keys stay valid, and the deleter keeps
-- an object while any other row still uses its key.
-- Relies on READ COMMITTED (the default): the checks after the lock see rows committed while waiting.
CREATE TABLE IF NOT EXISTS audio_blob_retired_keys (
  storage_key text PRIMARY KEY,
  retired_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audio_blobs_storage_key_idx ON audio_blobs (storage_key);

CREATE OR REPLACE FUNCTION audio_blobs_storage_key_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7311, hashtext(NEW.storage_key));
  IF position(NEW.id::text IN NEW.storage_key) = 0 THEN
    RAISE EXCEPTION 'storage key % does not contain blob id %', NEW.storage_key, NEW.id
      USING ERRCODE = '23514', CONSTRAINT = 'audio_blobs_storage_key_guard';
  END IF;
  IF EXISTS (SELECT 1 FROM audio_blob_retired_keys WHERE storage_key = NEW.storage_key) THEN
    RAISE EXCEPTION 'storage key % was retired and cannot be reused', NEW.storage_key
      USING ERRCODE = '23505', CONSTRAINT = 'audio_blobs_storage_key_guard';
  END IF;
  IF EXISTS (SELECT 1 FROM audio_blobs WHERE storage_key = NEW.storage_key AND id <> NEW.id) THEN
    RAISE EXCEPTION 'storage key % is already in use', NEW.storage_key
      USING ERRCODE = '23505', CONSTRAINT = 'audio_blobs_storage_key_guard';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS audio_blobs_storage_key_guard ON audio_blobs;
CREATE TRIGGER audio_blobs_storage_key_guard
  BEFORE INSERT OR UPDATE OF storage_key ON audio_blobs
  FOR EACH ROW EXECUTE FUNCTION audio_blobs_storage_key_guard();
