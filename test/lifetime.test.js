import assert from 'node:assert/strict';
import test from 'node:test';
import { publicLicenseResponse } from '../lib/license.js';

for (const status of ['trialing', 'active', 'expiring_soon']) {
  test(`lifetime ignores historical trial/period dates for ${status}`, () => {
    for (const date of ['2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
      const row = { license_key: 'LM-TRIAL-TEST', type: 'lifetime', status,
        trial_ends_at: date, related_trial_ends_at: date, current_period_end: date };
      const result = publicLicenseResponse(row);
      assert.equal(result.status, 'active');
      assert.equal(result.active, true);
      assert.equal(result.access_ends_at, null);
      assert.equal(result.days_remaining, null);
      assert.equal(result.license_key, row.license_key);
      assert.equal(result.trial_ends_at, date); // history survives
    }
  });
}

for (const status of ['revoked', 'invalid', 'expired', 'canceled', 'unpaid', 'refunded', 'disputed']) {
  test(`lifetime does not override ${status}`, () => {
    const result = publicLicenseResponse({ type: 'lifetime', status });
    assert.equal(result.status, status);
    assert.equal(result.active, false);
    assert.equal(result.blocked, true);
  });
}
