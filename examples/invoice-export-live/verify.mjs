#!/usr/bin/env node
// Focused verification check for the live invoice export example.
// Run via: node src/cli.mjs tap --max-queries 5 --no-error-logs -- node examples/invoice-export-live/verify.mjs
import assert from 'node:assert/strict';
import { createFixtureDb, exportInvoices } from './export-service.mjs';

const mode = process.argv.includes('--buggy') ? 'buggy' : 'fixed';
const scale = process.argv.includes('--scale');
const db = createFixtureDb(scale ? 50 : 4);

if (scale) {
  const res = exportInvoices(db, { callerAccountId: 'acct-a', targetAccountId: 'acct-a', month: '2026-11' }, { mode });
  assert.equal(res.status, 200);
  assert.equal(res.rows.length, 50);
  console.log(`Exported ${res.rows.length} invoices (total=${res.totalCents} cents).`);
} else {
  // 1. Account isolation (tried-to-break-it)
  const cross = exportInvoices(db, { callerAccountId: 'acct-b', targetAccountId: 'acct-a', month: '2026-11' }, { mode });
  assert.equal(cross.status, 404, `expected cross-account refusal 404, got ${cross.status}`);
  assert.equal(cross.body, '');

  // 2. Hand-worked totals with refund subtracted (compared-it): 10000 + 25000 - 5000 + 1000 = 31000
  const ok = exportInvoices(db, { callerAccountId: 'acct-a', targetAccountId: 'acct-a', month: '2026-11' }, { mode });
  assert.equal(ok.status, 200);
  assert.equal(ok.rows.length, 4);
  assert.equal(ok.totalCents, 31000, `expected hand-worked total 31000, got ${ok.totalCents}`);
  assert.ok(!ok.body.includes('INV-OLD'), 'prior month row leaked into export');
  console.log(`Refused acct-b with 404; exported 4 rows totaling ${ok.totalCents} cents.`);
}
