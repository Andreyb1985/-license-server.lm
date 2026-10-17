import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { ingest, validateReport, boundedJson, adminDiagnostics, purgeDiagnostics } from '../lib/diagnostics.js';

process.env.LICENSE_SECRET = 'synthetic-test-secret-not-production';
process.env.ADMIN_SECRET = 'synthetic-admin';
process.env.CRON_SECRET = 'synthetic-cron';
const id = '11111111-2222-3333-4444-555555555555';
const licenseId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
function report() {
  return { schema: 1, id, operation_id: '12345678-1234-1234-1234-123456789012',
    occurred_at: new Date().toISOString(), version: '2.0.3', build: '2026.09.03.1', platform: 'win32',
    stage: 'send', company: { id: 'example', name: 'Beispielunternehmen' }, code: 'NETWORK_DNS',
    frames: [{ module: 'core/mailer.py', line: 42 }], events: [] };
}
function request(r = report(), opts = {}) {
  return new Request('https://example.invalid/api/diagnostics', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer LM-TRIAL-SYNTHETIC', ...opts.headers },
    body: JSON.stringify({ report:r, machine_id: 'test-machine', ...opts.body }) });
}
function db({ machine = 'test-machine', existing = null, count = 0 } = {}) {
  const calls = [];
  const sql = async (text, params) => {
    calls.push({ text, params });
    if (text.includes('from licenses')) return { rows: [{ id: licenseId, activated_machine_id: machine }] };
    if (text.includes('select license_id')) return { rows: existing ? [{ license_id: existing }] : [] };
    if (text.includes('count(*)')) return { rows: [{ n: count }] };
    return { rows: [], rowCount: 1 };
  };
  return { calls, query: sql, transaction: fn => fn({ query:sql }) };
}

test('migration keeps diagnostics backend-only, including Supabase default grants', () => {
  const sql = readFileSync(new URL('../migrations/005_diagnostics.sql', import.meta.url), 'utf8');
  assert.match(sql, /alter table diagnostic_reports enable row level security/i);
  assert.match(sql, /revoke all on table diagnostic_reports from public/i);
  assert.match(sql, /array\['anon', 'authenticated'\]/);
  assert.match(sql, /revoke all on table diagnostic_reports from %I/);
  assert.doesNotMatch(sql, /create policy|disable row level security|update licenses|delete from licenses/i);
});

test('ingestion authenticates binding, preserves license, stores no credentials', async () => {
  const store = db(); const res = await ingest(request(), store);
  assert.equal(res.status, 200); assert.deepEqual(await res.json(), {ok:true,report_id:id});
  assert.ok(store.calls.some(c => c.text.includes('pg_advisory_xact_lock')));
  const insert = store.calls.find(c => c.text.startsWith('insert'));
  assert.equal(insert.params[1], licenseId);
  assert.equal(insert.params[3], 'Beispielunternehmen');
  assert.ok(!JSON.stringify(store.calls).includes('LM-TRIAL-SYNTHETIC'));
  assert.ok(!JSON.stringify(insert).includes('test-machine'));
  assert.ok(!store.calls.some(c => /update licenses|insert into licenses/.test(c.text)));
});

test('no auth, wrong device and unbound licenses are rejected', async () => {
  for (const machine of ['other', null, '']) {
    const store = db({machine}); assert.equal((await ingest(request(), store)).status, 403);
    assert.equal(store.calls.length, 1);
  }
  const store = db(); assert.equal((await ingest(request(undefined, {headers:{Authorization:''}}), store)).status,401);
  assert.equal(store.calls.length,0);
});

test('retry is idempotent, foreign report ID is not accessible, quota persists in DB', async () => {
  for (const [options, expected] of [[{existing:licenseId,count:90},200],[{existing:id},409],[{count:60},429]]) {
    const store = db(options);
    assert.equal((await ingest(request(),store)).status,expected);
    assert.ok(!store.calls.some(c => c.text.startsWith('insert')));
  }
});

test('strict schema rejects raw log, local path, password and unexpected field', async () => {
  const mutations = [r=>{r.raw_log='private';}, r=>{r.password='private';},
    r=>{r.frames[0].module='C:/Users/name/payroll.pdf';},r=>{r.frames[0].module='core/../private.py';},
    r=>{r.frames[0].locals={password:'private'};},r=>{r.company.name='a'.repeat(201);},
    r=>{r.code='private error message';},r=>{r.events=[{message:'private'}];},
    r=>{r.occurred_at='2020-01-01T00:00:00Z';}];
  for (const mutate of mutations) {
    const r=report(); mutate(r); const store=db();
    assert.equal((await ingest(request(r),store)).status,400);
    assert.equal(store.calls.length,0);
  }
  assert.equal(validateReport(report()).company.name,'Beispielunternehmen');
});

test('stream limit applies even without content-length', async () => {
  const req = new Request('https://example.invalid', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({x:'x'.repeat(40000)})});
  await assert.rejects(boundedJson(req));
});

test('database failures do not disclose exceptions or credentials', async () => {
  const res = await ingest(request(), {query:async()=>{throw Error('connection password private');}});
  assert.equal(res.status,503); assert.deepEqual(await res.json(),{ok:false});
});

test('admin and retention require separate authorization', async () => {
  const noSql = async()=>{throw Error('must not execute');};
  assert.equal((await adminDiagnostics(new Request('https://example.invalid'),noSql)).status,401);
  assert.equal((await purgeDiagnostics(new Request('https://example.invalid'),noSql)).status,401);
  let queried='';
  const sql=async(text,params)=>{queried=text;return {rows:[],rowCount:3};};
  const admin=new Request('https://example.invalid?company=example', {headers:{Authorization:'Bearer synthetic-admin'}});
  assert.equal((await adminDiagnostics(admin,sql)).status,200);
  assert.match(queried,/limit 100/); assert.match(queried,/30 days/);
  const cron=new Request('https://example.invalid', {headers:{Authorization:'Bearer synthetic-cron'}});
  assert.deepEqual(await (await purgeDiagnostics(cron,sql)).json(),{ok:true,deleted:3});
  assert.match(queried,/delete from diagnostic_reports/);
});

test('admin group status update and deletion are parameterized', async () => {
  for (const method of ['PATCH','DELETE']) {
    const calls=[]; const sql=async(text,params)=>{calls.push({text,params});return {rows:[]};};
    const req=new Request('https://example.invalid', {method, headers:{Authorization:'Bearer synthetic-admin','Content-Type':'application/json'},
      body:JSON.stringify(method==='PATCH'?{id,state:'resolved'}:{id})});
    assert.equal((await adminDiagnostics(req,sql)).status,200);
    assert.equal(calls[0].params[0],id);
    assert.match(calls[0].text,/license_id=selected.license_id/);
  }
});
