# Optional desktop support reports

Server release preparation, 2026-10-17. Desktop distribution is separate.

- The migration enables RLS and revokes direct `PUBLIC`, `anon` and
  `authenticated` access. The server uses its existing privileged PostgreSQL
  connection; browser clients must use the authenticated diagnostics API.
- SQL integration check: `node scripts/diagnostics-sql-check.js` prints a script
  for the SQL editor. It creates an isolated schema, checks constraints,
  indexes, RLS, grouping, status updates and retention, then rolls everything
  back. It does not read or modify production licenses. This check passed on
  the target PostgreSQL project on 2026-10-17; rollback was verified.
- The pre-existing uncommitted Lifetime changes are not part of this release.
- Migration 005 was applied through the authenticated Supabase SQL editor to
  project `twyqafrtqtyzcgugqyas` on 2026-10-17. Verified RLS enabled, no direct
  read access for anon/authenticated, four indexes and zero report rows.
  Existing licenses were not modified. This project previously had no managed
  migration history; this is a manually applied SQL migration.

1. Apply `migrations/005_diagnostics.sql` to an isolated PostgreSQL database and test first. Do not use production `local.env` for automated tests.
2. Existing environment variables: `DATABASE_URL`, `LICENSE_SECRET`, `ADMIN_SECRET`, `CRON_SECRET`. No Stripe calls or license state changes are part of diagnostics.
3. `POST /api/diagnostics`: bearer license key + JSON `{machine_id, report}`; exact machine binding required. 32 KiB streaming limit, strict payload allowlist, unique report UUID, transaction/advisory-lock rate limit (60 new reports/license/hour).
4. `/api/admin/diagnostics` uses existing admin authentication, supports GET filters and grouped reports, PATCH status (new/investigating/resolved), DELETE group. The admin page has a Fehlerdiagnose panel. Company is client-reported, not an authority claim about the license owner.
5. Daily retention cron `/api/cron/purge-diagnostics` authenticates with `CRON_SECRET` and deletes reports older than 30 days. Confirm the schedule executes on the target deployment and monitor failures.
6. Configure infrastructure abuse limits, restricted admin access, log scrubbing and access-log/backup retention before rollout. Do not log Authorization headers or request bodies. Review the public privacy notice and Store privacy declarations.
7. Publish server/schema before distributing the updated desktop. Verify a synthetic client→HTTPS→PostgreSQL→admin round trip, including restart/offline retries, consent off, wrong machine and repeated UUID.

Reports contain version/build/platform, time, error code, application module/line (no raw exception text or locals), safe operation events, and the affected company ID/name. Authentication credentials and machine ID are not stored in diagnostic payloads. Never add employee data, mail text/recipients, documents or absolute file paths.

Release verification: clean staged source `node --test` (49 passing),
`NEXT_TELEMETRY_DISABLED=1 npm run build` and `git diff --check` passed.
The working checkout has 60 passing tests including the unrelated Lifetime
tests; those are deliberately excluded from the diagnostics release.
SQL behaviour was additionally verified with the rollback-only check above.
Deployed HTTPS transport/admin and daily cron still require post-deploy checks.
