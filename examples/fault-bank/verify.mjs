#!/usr/bin/env node
// Focused verification checks for examples/fault-bank/app.mjs and SQL rehearsal fixtures.
// Supports --auth, --totals, --scale, --rehearse, or merge checks (--auth/--totals/--scale) by default.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBillingStore, exportAccountCsv } from './app.mjs';

const args = new Set(process.argv.slice(2));
const runMergeDefault = args.size === 0;

if (runMergeDefault || args.has('--auth')) {
  const store = createBillingStore();
  const denied = exportAccountCsv(store, {
    callerAccountId: 'acct-b',
    targetAccountId: 'acct-a',
    month: '2026-11',
  });
  assert.equal(denied.status, 404, `expected cross-account refusal 404, got ${denied.status}`);
  assert.equal(denied.body, '', 'cross-account refusal must return an empty body');
  assert.equal(denied.rows.length, 0, 'cross-account refusal must return zero rows');
  console.log('AUTH OK: refused cross-account caller acct-b with 404.');
}

if (runMergeDefault || args.has('--totals')) {
  const store = createBillingStore();
  const res = exportAccountCsv(store, {
    callerAccountId: 'acct-a',
    targetAccountId: 'acct-a',
    month: '2026-11',
  });
  assert.equal(res.status, 200, `expected 200, got ${res.status}`);
  assert.equal(res.rows.length, 4, `expected 4 November rows, got ${res.rows.length}`);
  assert.equal(res.totalCents, 31000, `expected hand-worked total 31000 cents, got ${res.totalCents}`);
  assert.ok(res.body.includes('INV-3,-5000,USD'), 'refund row must be negative in CSV');
  assert.ok(!res.body.includes('INV-OLD'), 'prior-month row must be excluded');
  console.log(`TOTALS OK: exported ${res.rows.length} rows totaling ${res.totalCents} cents.`);
}

if (runMergeDefault || args.has('--scale')) {
  const store = createBillingStore(46);
  const res = exportAccountCsv(store, {
    callerAccountId: 'acct-a',
    targetAccountId: 'acct-a',
    month: '2026-11',
  });
  assert.equal(res.status, 200, `expected 200, got ${res.status}`);
  assert.equal(res.rows.length, 50, `expected 50 rows, got ${res.rows.length}`);
  console.log(`SCALE OK: exported ${res.rows.length} invoices.`);
}

if (args.has('--rehearse')) {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..');
  const manifest = JSON.parse(readFileSync(resolve(here, 'manifest.json'), 'utf8'));
  const { rehearseSqlMigrationFiles } = await import('../../src/rehearse.mjs');
  const m = manifest.migrationRehearsal;
  const result = await rehearseSqlMigrationFiles({
    baseDir: repoRoot,
    schemaFile: m.schemaFile,
    seedFile: m.seedFile,
    migrationFile: m.migrationFile,
    rollbackFile: m.rollbackFile,
    priorQueries: m.priorQueries,
    postQueries: m.postQueries,
    targetEngine: m.targetEngine,
  });
  if (!result.ok) {
    console.error(`REHEARSE FAIL [${result.stageFailed}]: ${result.error}`);
    process.exit(1);
  }
  console.log(`REHEARSE OK: ${result.receipt.proof}`);
}
