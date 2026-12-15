import assert from 'node:assert/strict';
import test from 'node:test';
import { adminLicenseStatus, publicLicenseResponse } from '../lib/license.js';

const past = '2020-11-30T15:23:45.000Z';
const future = '2099-12-01T00:00:00Z';
const trial = { type: 'trial', status: 'trialing', trial_ends_at: past };

test('admin reads an expired trial without having to edit it, including on reload', () => {
  const stored = Object.freeze({ ...trial, trial_ends_at: new Date(past) });
  for (const row of [stored, { ...stored, note: 'test' }, JSON.parse(JSON.stringify(stored))]) {
    assert.deepEqual(adminLicenseStatus(row), { status: 'expired', stored_status: 'trialing' });
    assert.equal(publicLicenseResponse(row).status, 'expired');
  }
  assert.equal(adminLicenseStatus({ ...stored, trial_ends_at: future }).status, 'trialing');
});

test('trial expiry uses the exact timestamp and applies only to trial licenses', () => {
  for (const status of ['active', 'expiring_soon', 'trialing']) {
    assert.equal(adminLicenseStatus({ ...trial, status }).status, 'expired');
    assert.equal(adminLicenseStatus({ ...trial, status, trial_ends_at: null }).status, status);
    assert.equal(adminLicenseStatus({ ...trial, status, type: 'subscription' }).status, status);
    assert.equal(adminLicenseStatus({ ...trial, status, type: 'lifetime' }).status, 'active');
  }
  for (const status of ['revoked', 'expired', 'invalid', 'canceled', 'unpaid', 'past_due', 'disputed', 'refunded']) {
    for (const type of ['trial', 'subscription', 'lifetime']) {
      assert.equal(adminLicenseStatus({ ...trial, status, type }).status, status);
    }
  }
});

test('a related trial cannot override a payment restriction in the admin editor', () => {
  const row = { type: 'subscription', status: 'past_due', related_trial_ends_at: future };
  assert.equal(publicLicenseResponse(row).status, 'trialing');
  assert.deepEqual(adminLicenseStatus(row), { status: 'past_due', stored_status: 'past_due' });
});
