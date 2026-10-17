-- Apply separately before enabling diagnostics clients. No license mutation.
create table if not exists diagnostic_reports (
  id uuid primary key,
  license_id uuid not null references licenses(id) on delete cascade,
  company_id text not null,
  company_name text not null,
  fingerprint text not null,
  payload jsonb not null,
  state text not null default 'new' check (state in ('new', 'investigating', 'resolved')),
  received_at timestamptz not null default now()
);
create index if not exists diagnostic_reports_license_received_idx on diagnostic_reports(license_id, received_at desc);
create index if not exists diagnostic_reports_received_idx on diagnostic_reports(received_at);
create index if not exists diagnostic_reports_group_idx on diagnostic_reports(license_id, company_id, fingerprint);

-- Backend-only storage: Supabase can grant public API roles access to new
-- public-schema tables by default. No client-facing RLS policy is intended.
-- The existing server DB role must be the owner or have BYPASSRLS.
alter table diagnostic_reports enable row level security;
revoke all on table diagnostic_reports from public;
do $$
declare api_role text;
begin
  foreach api_role in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = api_role) then
      execute format('revoke all on table diagnostic_reports from %I', api_role);
    end if;
  end loop;
end $$;
