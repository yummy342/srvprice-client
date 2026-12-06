'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rem = require('../lib/reminders');

test('reminders：按到期日窗口筛选（含已过期）', () => {
  const now = new Date('2026-12-04T00:00:00Z');
  const doc = { items: [
    { quota_id: 'a', vendor_key: 'v', vendor_display: 'V', validity: { expires_at: '2026-12-10T00:00:00Z' }, status: 'available', notes: '' },
    { quota_id: 'b', vendor_key: 'v', vendor_display: 'V', validity: { expires_at: '2027-02-01T00:00:00Z' }, status: 'available', notes: '' },
    { quota_id: 'c', vendor_key: 'v', vendor_display: 'V', validity: { expires_at: '2026-12-01T00:00:00Z' }, status: 'available', notes: '' }
  ] };
  const got = rem.computeExpiryReminders(doc, now, 30);
  assert.deepStrictEqual(got.map((x) => x.quota_id), ['a', 'c']);
  assert.strictEqual(got[0].days_left, 6);
  assert.strictEqual(got[1].type, 'expired');
});

test('reminders：已领取 + validity_days 倒计时', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rem-'));
  const prev = process.env.SRVPRICE_CLIENT_HOME;
  process.env.SRVPRICE_CLIENT_HOME = dir;
  try {
    fs.writeFileSync(path.join(dir, 'free-quota-claims.json'), JSON.stringify([{
      at: '2026-12-01T00:00:00Z',
      results: [{ vendor: 'x', status: 'claimed' }]
    }]));
    const catalog = { items: [{ vendor: 'x', label: 'X', validity_days: 31, notes: '' }] };
    const got = rem.computeClaimReminders(catalog, new Date('2026-12-15T00:00:00Z'), 30);
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].vendor, 'x');
    assert.strictEqual(got[0].expires_at, '2027-01-01T00:00:00.000Z');
    assert.strictEqual(got[0].days_left, 17);
  } finally {
    if (prev === undefined) delete process.env.SRVPRICE_CLIENT_HOME;
    else process.env.SRVPRICE_CLIENT_HOME = prev;
  }
});
