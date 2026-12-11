-- Session search (entries.search) matches words with `content::text ilike '%word%'`: without an index each word
-- scanned every blob, a couple of seconds each, and one search makes several such queries. A trigram index on the
-- text serves ilike, and the join back to entries goes by hash.
create index if not exists entries_hash_idx on entries (hash);

do $$
declare
  ext_schema text;
begin
  begin
    -- One extension per database, in public, shared by every schema (another schema may be creating it at once).
    create extension if not exists pg_trgm with schema public;
  exception when others then
    raise notice 'pg_trgm is not available (%): session search runs without its index', sqlerrm;
  end;
  select n.nspname into ext_schema from pg_extension x join pg_namespace n on n.oid = x.extnamespace where x.extname = 'pg_trgm';
  if ext_schema is not null then
    execute format('create index if not exists blobs_content_trgm_idx on blobs using gin ((content::text) %I.gin_trgm_ops)', ext_schema);
  end if;
end $$;
