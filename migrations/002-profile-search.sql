-- Run explicitly with npm run migrate:search before using keyword search.
-- The initial generated-column backfill briefly locks profiles; retries are safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SELECT pg_advisory_xact_lock(742019002);
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE OR REPLACE FUNCTION profile_search_document(handle text, full_name text, bio text, payload jsonb)
RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('simple', coalesce(handle, '') || ' ' || coalesce(full_name, '')), 'A')
    || setweight(to_tsvector('simple', coalesce(bio, '')), 'B')
    || setweight(to_tsvector('simple', coalesce((
      SELECT string_agg(concat_ws(' ', entry->'publication'->>'name', entry->'publication'->>'hero_text'), ' ')
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'publicationUsers') = 'array'
        THEN payload->'publicationUsers' ELSE '[]'::jsonb END) AS entry
    ), '')), 'C');
$$;

ALTER TABLE profiles ADD COLUMN IF NOT EXISTS search_document tsvector
  GENERATED ALWAYS AS (profile_search_document(username, full_name, description, payload)) STORED;
CREATE INDEX IF NOT EXISTS profiles_search_document_idx ON profiles USING gin(search_document);
CREATE INDEX IF NOT EXISTS profiles_username_trgm_idx ON profiles USING gin(lower(username) public.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS profiles_name_trgm_idx ON profiles USING gin(lower(full_name) public.gin_trgm_ops);
COMMIT;
