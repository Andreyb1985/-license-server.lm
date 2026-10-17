import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { hashLicenseKey } from './license.js';
import { requireAdmin } from './http.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stages = ['check', 'prepare', 'send', 'mass_message', 'update', 'mail_test', 'license', 'startup'];
const codes = ['SUPPORT_REQUEST', 'NETWORK_DNS', 'NETWORK_TIMEOUT', 'NETWORK_TLS', 'FILE_ACCESS', 'FILE_MISSING', 'IO_ERROR', 'INVALID_INPUT', 'OPERATION_FAILED', 'SMTP_AUTH', 'SMTP_RECIPIENT', 'SMTP_SENDER', 'SMTP_ERROR', 'SQLITE_ERROR', 'ARCHIVE_ERROR', 'HTTP_FORBIDDEN', 'HTTP_ERROR', 'OUTLOOK_ERROR'];
const states = ['new', 'investigating', 'resolved'];
const response = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
class Invalid extends Error {}
function check(condition) { if (!condition) throw new Invalid(); }
function object(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).length === keys.length && Object.keys(value).every(k => keys.includes(k)));
}
function text(value, max) { check(typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)); }

export function validateReport(r, now = Date.now()) {
  object(r, ['schema', 'id', 'operation_id', 'occurred_at', 'version', 'build', 'platform', 'stage', 'company', 'code', 'frames', 'events']);
  check(r.schema === 1 && UUID.test(r.id) && UUID.test(r.operation_id));
  text(r.occurred_at, 40);
  const occurred = Date.parse(r.occurred_at);
  check(Number.isFinite(occurred) && occurred >= now - 15 * 86400000 && occurred <= now + 86400000);
  for (const key of ['version', 'build']) { text(r[key], 40); check(/^[0-9][0-9A-Za-z.+_-]*$/.test(r[key])); }
  check(['darwin', 'win32', 'linux'].includes(r.platform) && stages.includes(r.stage) && codes.includes(r.code));
  object(r.company, ['id', 'name']); text(r.company.id, 100); text(r.company.name, 200);
  check(Array.isArray(r.frames) && r.frames.length <= 12);
  for (const frame of r.frames) {
    object(frame, ['module', 'line']); text(frame.module, 120);
    check(/^(core|ui_web)\/[a-zA-Z0-9_/-]+\.py$/.test(frame.module));
    check(Number.isInteger(frame.line) && frame.line > 0 && frame.line < 1000000);
  }
  check(Array.isArray(r.events) && r.events.length <= 20);
  for (const e of r.events) {
    object(e, ['at', 'operation_id', 'stage', 'event', 'elapsed_ms']);
    check(e.operation_id === r.operation_id && e.stage === r.stage);
    check(['started', 'progress', 'error', 'finished', 'failed'].includes(e.event));
    check(Number.isFinite(e.at) && e.at >= (now - 15 * 86400000) / 1000 && e.at <= (now + 86400000) / 1000);
    check(Number.isInteger(e.elapsed_ms) && e.elapsed_ms >= 0 && e.elapsed_ms <= 30 * 86400000);
  }
  return r;
}

export async function boundedJson(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Invalid();
  if (Number(request.headers.get('content-length')) > 32768 || !request.body) throw new Invalid();
  const reader = request.body.getReader(); let size = 0; const chunks = [];
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 32768) { await reader.cancel(); throw new Invalid(); }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw new Invalid(); }
  finally { reader.releaseLock(); }
}

export async function ingest(request, dependencies = {}) {
  const sql = dependencies.query || query;
  const transaction = dependencies.transaction || withTransaction;
  try {
    const authorization = request.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ') || authorization.length > 256) return response({ ok: false }, 401);
    const body = await boundedJson(request);
    object(body, ['report', 'machine_id']); text(body.machine_id, 128); check(body.machine_id.length > 0);
    const report = validateReport(body.report);
    // No license check/Stripe call, activation, trial creation or entitlement mutation.
    const result = await sql('select id, activated_machine_id from licenses where license_key_hash = $1', [hashLicenseKey(authorization.slice(7))]);
    const license = result.rows[0];
    if (!license || !license.activated_machine_id || license.activated_machine_id !== body.machine_id) return response({ ok: false }, 403);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([report.stage, report.code, report.frames, report.version, report.build])).digest('hex');
    const outcome = await transaction(async client => {
      // Serialize quota checks per license across all server instances.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [license.id]);
      const existing = await client.query('select license_id from diagnostic_reports where id = $1', [report.id]);
      if (existing.rows.length) return existing.rows[0].license_id === license.id ? 200 : 409;
      const count = await client.query("select count(*)::int as n from diagnostic_reports where license_id = $1 and received_at > now() - interval '1 hour'", [license.id]);
      if (count.rows[0].n >= 60) return 429;
      await client.query('insert into diagnostic_reports(id, license_id, company_id, company_name, fingerprint, payload) values ($1,$2,$3,$4,$5,$6::jsonb)',
        [report.id, license.id, report.company.id, report.company.name, fingerprint, JSON.stringify(report)]);
      return 200;
    });
    return response(outcome === 200 ? { ok: true, report_id: report.id } : { ok: false }, outcome);
  } catch (error) {
    // Never log the request, license credential, machine ID, or database error.
    return response({ ok: false }, error instanceof Invalid ? 400 : 503);
  }
}

export async function adminDiagnostics(request, sql = query) {
  if (!requireAdmin(request)) return response({ ok: false }, 401);
  try {
    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      const license = params.get('license_id') || '';
      const company = params.get('company') || '';
      check(!license || UUID.test(license)); text(company, 200);
      const result = await sql(`with grouped as (
          select d.*, count(*) over(partition by d.license_id,d.company_id,d.fingerprint) as occurrences,
          row_number() over(partition by d.license_id,d.company_id,d.fingerprint order by d.received_at desc) as rn
          from diagnostic_reports d where received_at > now() - interval '30 days'
          and ($1 = '' or license_id::text = $1)
          and ($2 = '' or position(lower($2) in lower(company_name)) > 0)
        ) select g.id,g.license_id,g.company_id,g.company_name,g.fingerprint,g.payload,g.state,g.received_at,g.occurrences,
          l.company_name as license_company
        from grouped g join licenses l on l.id=g.license_id where rn=1 order by received_at desc limit 100`, [license, company]);
      return response({ ok: true, reports: result.rows });
    }
    const body = await boundedJson(request);
    object(body, request.method === 'DELETE' ? ['id'] : ['id', 'state']);
    check(UUID.test(body.id));
    if (request.method === 'DELETE') {
      await sql(`delete from diagnostic_reports d using diagnostic_reports selected
        where selected.id=$1 and d.license_id=selected.license_id and d.company_id=selected.company_id and d.fingerprint=selected.fingerprint`, [body.id]);
    } else {
      check(request.method === 'PATCH' && states.includes(body.state));
      await sql(`update diagnostic_reports d set state=$2 from diagnostic_reports selected
        where selected.id=$1 and d.license_id=selected.license_id and d.company_id=selected.company_id and d.fingerprint=selected.fingerprint`, [body.id, body.state]);
    }
    return response({ ok: true });
  } catch (error) { return response({ ok: false }, error instanceof Invalid ? 400 : 503); }
}

export async function purgeDiagnostics(request, sql = query) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) return response({ ok: false }, 401);
  try {
    const result = await sql("delete from diagnostic_reports where received_at < now() - interval '30 days'");
    return response({ ok: true, deleted: result.rowCount });
  } catch { return response({ ok: false }, 503); }
}
