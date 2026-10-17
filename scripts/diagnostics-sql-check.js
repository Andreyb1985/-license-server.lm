// Print a rollback-only integration check for the Supabase SQL editor.
// No credentials, network connections or production-license writes.
import { readFileSync } from 'node:fs';
const migration = readFileSync(new URL('../migrations/005_diagnostics.sql', import.meta.url), 'utf8');
console.log(`begin;
set local lock_timeout = '3s';
set local statement_timeout = '20s';
create schema diagnostics_release_check_20261017;
set local search_path = diagnostics_release_check_20261017, pg_catalog;
create table licenses (id uuid primary key, company_name text, license_key_hash text, activated_machine_id text);
${migration}
insert into licenses values ('11111111-1111-4111-8111-111111111111', 'Synthetic verification', 'not-a-real-key', 'synthetic-device');
insert into diagnostic_reports(id,license_id,company_id,company_name,fingerprint,payload)
values ('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111','test','Synthetic verification','synthetic-fingerprint','{"code":"SUPPORT_REQUEST"}');
select pg_advisory_xact_lock(hashtextextended('11111111-1111-4111-8111-111111111111',0));
do $$
declare n int;
begin
  if not (select relrowsecurity from pg_class where oid='diagnostic_reports'::regclass) then raise exception 'RLS not enabled'; end if;
  if has_table_privilege('anon','diagnostic_reports','SELECT') or has_table_privilege('authenticated','diagnostic_reports','INSERT') then raise exception 'Public API access remains'; end if;
  select count(*) into n from pg_indexes where schemaname=current_schema() and tablename='diagnostic_reports';
  if n <> 4 then raise exception 'Missing indexes'; end if;
  begin
    insert into diagnostic_reports select * from diagnostic_reports;
    raise exception 'Duplicate UUID accepted';
  exception when unique_violation then null; end;
  begin
    update diagnostic_reports set state='invalid';
    raise exception 'Invalid state accepted';
  exception when check_violation then null; end;
  begin
    update diagnostic_reports set license_id='33333333-3333-4333-8333-333333333333';
    raise exception 'Missing license accepted';
  exception when foreign_key_violation then null; end;
  select count(*) into n from diagnostic_reports where license_id='11111111-1111-4111-8111-111111111111' and received_at > now()-interval '1 hour';
  if n <> 1 then raise exception 'Quota query failed'; end if;
end $$;
with grouped as (
  select d.*,count(*) over(partition by d.license_id,d.company_id,d.fingerprint) as occurrences,
    row_number() over(partition by d.license_id,d.company_id,d.fingerprint order by d.received_at desc) as rn
  from diagnostic_reports d where received_at > now()-interval '30 days'
  and (''='' or license_id::text='') and (''='' or position(lower('') in lower(company_name))>0)
) select g.id,g.payload,g.occurrences,l.company_name as license_company
from grouped g join licenses l on l.id=g.license_id where rn=1 order by received_at desc limit 100;
update diagnostic_reports d set state='resolved' from diagnostic_reports selected
where selected.id='22222222-2222-4222-8222-222222222222' and d.license_id=selected.license_id and d.company_id=selected.company_id and d.fingerprint=selected.fingerprint;
do $$ begin
  if not exists(select 1 from diagnostic_reports where state='resolved') then raise exception 'Group update failed'; end if;
end $$;
delete from diagnostic_reports where received_at < now()-interval '30 days';
do $$ begin
  if (select count(*) from diagnostic_reports) <> 1 then raise exception 'Retention removed recent report'; end if;
end $$;
update diagnostic_reports set received_at=now()-interval '31 days';
delete from diagnostic_reports where received_at < now()-interval '30 days';
do $$ begin
  if exists(select 1 from diagnostic_reports) then raise exception 'Retention failed'; end if;
end $$;
rollback;
select to_regnamespace('diagnostics_release_check_20261017') is null as rollback_verified,
  to_regclass('public.diagnostic_reports') is not null as production_table_exists;`);
