import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeDiffImpact, inventoryRepo, renderScanReport, scaffoldPlan, scanChange, validatePlan } from '../src/index.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-scan-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  return dir;
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

test('inventoryRepo detects stacks, test runners, and missing vs. present capabilities', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({
      name: 'demo-app',
      scripts: { test: 'node --test' },
      dependencies: { pino: '^9.0.0', '@opentelemetry/sdk-node': '^0.50.0' },
      devDependencies: { '@playwright/test': '^1.48.0', supertest: '^7.0.0' },
    }));
    writeRel(dir, 'docker-compose.yml', 'services:\n  db:\n    image: postgres:16\n');
    writeRel(dir, '.github/workflows/ci.yml', 'name: CI\n');
    writeRel(dir, 'migrations/001_init.sql', 'CREATE TABLE accounts (id TEXT);\n');

    const inv = inventoryRepo(dir);
    assert.ok(inv.stacks.includes('node'));
    assert.equal(inv.primaryTestCommand, 'npm test');
    assert.equal(inv.capabilities.isolatedDatabase.present, true);
    assert.equal(inv.capabilities.httpBoundaryHarness.present, true);
    assert.equal(inv.capabilities.browserHarness.present, true);
    assert.equal(inv.capabilities.structuredLogs.present, true);
    assert.equal(inv.capabilities.traceCollector.present, true);
    assert.equal(inv.capabilities.migrationTooling.present, true);
    assert.equal(inv.capabilities.ciWorkflows.present, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanChange detects diff-introduced merge and deploy hazards, excludes inapplicable checks, and scaffolds a valid plan', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'billing', scripts: { test: 'node --test' } }));
    writeRel(dir, 'src/routes/export.mjs', `export function handleExport(req, db) {
  if (!req.user || req.user.accountId !== req.params.accountId) return 403;
  return db.query('SELECT * FROM invoices');
}
`);
    writeRel(dir, 'test/export.test.mjs', `import assert from 'node:assert/strict';
assert.equal(1, 1);
assert.equal(2, 2);
assert.equal(3, 3);
`);
    writeRel(dir, 'test/legacy.test.mjs', 'console.log("legacy");\n');
    writeRel(dir, 'spec.md', '# Spec\n- AC-1: Export invoices in `src/routes/export.mjs`\n- AC-2: Refuse cross-account access.\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Introduce multiple real diff hazards on candidate branch:
    // 1. Removed auth guard + N+1 loop + swallowed error + new env var + new external host
    writeRel(dir, 'src/routes/export.mjs', `export async function handleExport(req, db) {
  const bucket = process.env.EXPORT_BUCKET_NAME;
  const rows = [];
  for (const id of req.ids) {
    rows.push(await db.query('SELECT * FROM invoices WHERE id = $1', [id]));
  }
  try {
    await fetch('https://uploads.billing-vendor.example.io/put/' + bucket);
  } catch (e) {}
  return rows;
}
`);
    // 2. Destructive DDL migration
    writeRel(dir, 'migrations/002_drop_old.sql', 'ALTER TABLE invoices DROP COLUMN legacy_total;\nCREATE INDEX idx_inv_month ON invoices(month);\n');
    // 3. Deleted test + skipped test + weakened assertions
    unlinkSync(join(dir, 'test/legacy.test.mjs'));
    writeRel(dir, 'test/export.test.mjs', `import test from 'node:test';
test.skip('temporarily disabled', () => {});
`);
    // 4. Out-of-scope file edit
    writeRel(dir, 'src/unrelated.mjs', 'export const x = 42;\n');

    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'candidate');

    const scan = scanChange(dir, { base: baseSha, head: 'HEAD', specPath: join(dir, 'spec.md') });
    assert.equal(scan.subject.mode, 'spec-and-diff');
    assert.equal(scan.recommendations.posture.risk, 'critical');
    assert.deepEqual(scan.signals.deletedTests, ['test/legacy.test.mjs']);
    assert.equal(scan.signals.skippedTests.length, 1);
    assert.equal(scan.signals.weakenedTests.length, 1);
    assert.equal(scan.signals.removedAuthGuards.length, 1);
    assert.deepEqual(scan.signals.newEnvVars, ['EXPORT_BUCKET_NAME']);
    assert.deepEqual(scan.signals.outboundHosts, ['uploads.billing-vendor.example.io']);
    assert.equal(scan.signals.destructiveDdl.length, 2);
    assert.ok(scan.signals.swallowedErrors.includes('src/routes/export.mjs'));
    assert.ok(scan.signals.possibleNPlusOne.includes('src/routes/export.mjs'));
    assert.ok(scan.signals.outOfScopeFiles.includes('src/unrelated.mjs'));

    // Recommendations cover merge, deploy, post-deploy, exclusions, and capability gaps
    assert.ok(scan.recommendations.mergeReceipts.some(r => r.type === 'tried-to-break-it'));
    assert.ok(scan.recommendations.mergeReceipts.some(r => r.type === 'measured-it'));
    assert.ok(scan.recommendations.deployReceipts.some(r => r.type === 'rehearsed-it'));
    assert.ok(scan.recommendations.postDeployReceipts.some(r => r.type === 'watched-it'));
    assert.ok(scan.recommendations.excludedChecks.some(e => e.reason === 'inapplicable-boundary' && /browser/i.test(e.category)));
    assert.ok(scan.recommendations.capabilityGaps.some(g => g.capability === 'isolated-database'));
    assert.ok(scan.recommendations.capabilityGaps.some(g => g.capability === 'query-telemetry'));

    // Scaffolded plan must validate cleanly without a single structural problem!
    const scaffold = scaffoldPlan(scan);
    const check = validatePlan(scaffold);
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    assert.equal(scaffold.spec, 'spec.md');

    const report = renderScanReport(scan);
    assert.match(report, /CAPABILITY INVENTORY/);
    assert.match(report, /RECOMMENDED DEPLOYMENT-SAFETY RECEIPTS/);
    assert.match(report, /LOW-VALUE \/ INAPPLICABLE CHECKS TO SKIP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanChange inspects uncommitted working-tree changes including untracked files', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');

    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b + 0;\n');
    writeRel(dir, 'src/helper.mjs', 'export const sub = (a, b) => a - b;\n');

    const scan = scanChange(dir, { workingTree: true });
    assert.equal(scan.subject.head, 'working-tree');
    assert.deepEqual(scan.changedFiles.map(f => f.path).sort(), ['src/helper.mjs', 'src/math.mjs']);
    assert.equal(scan.recommendations.posture.risk, 'low');
    assert.equal(validatePlan(scaffoldPlan(scan)).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanChange avoids false positives on regex definitions, package metadata bumps, and non-DB schema files', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'lib', version: '0.1.0' }, null, 2));
    writeRel(dir, 'schema/plan.schema.json', '{"type":"object"}\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');

    writeRel(dir, 'package.json', JSON.stringify({ name: 'lib', version: '0.2.0', description: 'updated' }, null, 2));
    writeRel(dir, 'schema/plan.schema.json', '{"type":"object","title":"v2"}\n');
    writeRel(dir, 'src/rules.mjs', `// Checks for DROP TABLE and dangerouslySetInnerHTML
const DDL_RE = /\\bDROP\\s+TABLE\\b/i;
const HTML_RE = /dangerouslySetInnerHTML/;
export function run(items) {
  const env = process.env.NODE_ENV;
  for (const x of items) {
    if (DDL_RE.test(x) || HTML_RE.test(x)) return env;
  }
  return null;
}
`);
    writeRel(dir, 'examples/sample/migrations/001.sql', 'DROP TABLE old_demo;\n');

    const scan = scanChange(dir, { workingTree: true });
    assert.equal(scan.recommendations.posture.risk, 'low');
    assert.deepEqual(scan.signals.dependencyFiles, []);
    assert.deepEqual(scan.signals.destructiveDdl, []);
    assert.deepEqual(scan.signals.riskyPatterns, []);
    assert.deepEqual(scan.signals.possibleNPlusOne, []);
    assert.deepEqual(scan.signals.newEnvVars, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inventoryRepo detects typecheck/build commands across stacks, separates manual vs automatic CI workflows, and avoids noisy capability matches', () => {
  // 1. Node + TypeScript (package.json scripts) + manual & automatic workflows + noisy files
  const nodeDir = makeTempRepo();
  try {
    writeRel(nodeDir, 'package.json', JSON.stringify({
      name: 'ts-app',
      scripts: { test: 'node --test', typecheck: 'tsc --noEmit', build: 'tsc -p tsconfig.build.json' },
    }));
    writeRel(nodeDir, 'tsconfig.json', '{"compilerOptions":{"strict":true}}\n');
    writeRel(nodeDir, '.github/workflows/ci.yml', 'name: Manual CI\non:\n  workflow_dispatch:\n    inputs:\n      platforms:\n        default: linux\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
    writeRel(nodeDir, '.github/workflows/auto.yml', 'name: Auto\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs:\n  lint:\n    runs-on: ubuntu-latest\n');
    // Noisy files that must NOT trigger deployConfig or migrationTooling
    writeRel(nodeDir, 'packs/stack/docker-compose/pack.json', '{"name":"docker-compose"}\n');
    writeRel(nodeDir, 'packs/stack/terraform/pack.json', '{"name":"terraform"}\n');
    writeRel(nodeDir, 'research/analytics/views.sql', 'SELECT 1;\n');
    writeRel(nodeDir, 'test/fixtures/migrations/001_seed.sql', 'CREATE TABLE t (id INT);\n');
    writeRel(nodeDir, 'priv/repo/migrations/.formatter.exs', '[inputs: ["*.exs"]]\n');
    // Python Playwright test helper must be detected as browserHarness
    writeRel(nodeDir, 'test/support/checkout_browser.py', 'from playwright.sync_api import sync_playwright\n');

    const inv = inventoryRepo(nodeDir);
    assert.equal(inv.typecheckCommand, 'npm run typecheck');
    assert.equal(inv.buildCommand, 'npm run build');
    assert.equal(inv.capabilities.ciWorkflows.present, true);
    assert.equal(inv.capabilities.ciWorkflows.informationalOnly, true);
    assert.deepEqual(inv.capabilities.ciWorkflows.manual, ['.github/workflows/ci.yml']);
    assert.deepEqual(inv.capabilities.ciWorkflows.automatic, ['.github/workflows/auto.yml']);
    assert.equal(inv.capabilities.deployConfig.present, false);
    assert.equal(inv.capabilities.migrationTooling.present, false);
    assert.equal(inv.capabilities.browserHarness.present, true);
    assert.ok(inv.capabilities.browserHarness.evidence.includes('test/support/checkout_browser.py'));
  } finally {
    rmSync(nodeDir, { recursive: true, force: true });
  }

  // 2. tsconfig.json fallback -> npx tsc --noEmit, Cargo.toml -> cargo check, go.mod -> go build ./..., mix.exs -> mix compile --warnings-as-errors
  const cases = [
    { files: { 'tsconfig.json': '{}\n' }, typecheck: 'npx tsc --noEmit', build: null },
    { files: { 'package.json': JSON.stringify({ scripts: { 'type-check': 'tsc --noEmit' } }) }, typecheck: 'npm run type-check', build: null },
    { files: { 'package.json': JSON.stringify({ scripts: { check: 'svelte-check' } }) }, typecheck: 'npm run check', build: null },
    { files: { 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n' }, typecheck: 'cargo check', build: null },
    { files: { 'go.mod': 'module example.com/demo\n\ngo 1.23\n' }, typecheck: null, build: 'go build ./...' },
    { files: { 'mix.exs': 'defmodule Demo.MixProject do\nend\n' }, typecheck: null, build: 'mix compile --warnings-as-errors' },
  ];
  for (const tc of cases) {
    const dir = makeTempRepo();
    try {
      for (const [rel, content] of Object.entries(tc.files)) writeRel(dir, rel, content);
      const inv = inventoryRepo(dir);
      assert.equal(inv.typecheckCommand, tc.typecheck, JSON.stringify(tc));
      assert.equal(inv.buildCommand, tc.build, JSON.stringify(tc));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Caps migrationTooling evidence when many migrations exist
  const manyMigDir = makeTempRepo();
  try {
    for (let i = 1; i <= 25; i += 1) {
      writeRel(manyMigDir, `migrations/${String(i).padStart(3, '0')}_step.sql`, 'SELECT 1;\n');
    }
    const inv = inventoryRepo(manyMigDir);
    assert.equal(inv.capabilities.migrationTooling.present, true);
    assert.ok(inv.capabilities.migrationTooling.evidence.length <= 10);
  } finally {
    rmSync(manyMigDir, { recursive: true, force: true });
  }
});

test('scanChange selects local affectedTestFiles + typecheck/build recommendations and never emits ci-or-operator-owned exclusions', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({
      name: 'local-ci-demo',
      scripts: { test: 'node --test', typecheck: 'tsc --noEmit', build: 'node scripts/build.mjs' },
    }));
    writeRel(dir, '.github/workflows/ci.yml', 'name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
    writeRel(dir, 'src/billing.mjs', 'export function computeInvoiceTotal(items) { return items.reduce((a, b) => a + b, 0); }\n');
    writeRel(dir, 'src/index.mjs', 'export * from "./billing.mjs";\n');
    writeRel(dir, 'src/other.mjs', 'export function formatGreeting(name) { return "hi " + name; }\n');
    writeRel(dir, 'test/billing.test.mjs', 'import { computeInvoiceTotal } from "../src/billing.mjs";\ncomputeInvoiceTotal([1, 2]);\n');
    writeRel(dir, 'test/barrel.test.mjs', 'import { computeInvoiceTotal } from "../src/index.mjs";\ncomputeInvoiceTotal([3]);\n');
    writeRel(dir, 'test/other.test.mjs', 'import { formatGreeting } from "../src/other.mjs";\nformatGreeting("world");\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'src/billing.mjs', 'export function computeInvoiceTotal(items) { return items.reduce((a, b) => a + b, 0); }\n// minor tweak\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'update billing');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });
    assert.deepEqual(impact.affectedTestFiles, ['test/barrel.test.mjs', 'test/billing.test.mjs']);

    const scan = scanChange(dir, { base: baseSha, head: 'HEAD' });
    assert.deepEqual(scan.impact.affectedTestFiles, ['test/barrel.test.mjs', 'test/billing.test.mjs']);

    // Zero centralized-CI deferral exclusions!
    assert.equal(scan.recommendations.excludedChecks.some(e => e.reason === 'ci-or-operator-owned'), false);

    // Concrete local affected-test recommendation naming exact test files & command,
    // with scopePaths covering BOTH changed production files AND affected test files (no stale carry-forward bypass)
    const affectedRec = scan.recommendations.mergeReceipts.find(
      r => r.type === 'ran-it' && r.title.includes('test/barrel.test.mjs') && r.title.includes('test/billing.test.mjs'),
    );
    assert.ok(affectedRec, 'expected local affected test recommendation');
    assert.equal(affectedRec.command, 'node --test test/barrel.test.mjs test/billing.test.mjs');
    assert.deepEqual(affectedRec.scopePaths, ['src/billing.mjs', 'test/barrel.test.mjs', 'test/billing.test.mjs']);

    // Concrete local typecheck + build recommendation
    const compileRec = scan.recommendations.mergeReceipts.find(
      r => r.type === 'ran-it' && r.command === 'npm run typecheck && npm run build',
    );
    assert.ok(compileRec, 'expected local typecheck/build recommendation');

    // Scaffolded plan preserves targeted local commands and validates cleanly
    const scaffold = scaffoldPlan(scan);
    const check = validatePlan(scaffold);
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    assert.ok(scaffold.gates.some(g => g.command === 'node --test test/barrel.test.mjs test/billing.test.mjs'));
    assert.ok(scaffold.gates.some(g => g.command === 'npm run typecheck && npm run build'));
    assert.equal(scaffold.excludedChecks.some(e => e.reason === 'ci-or-operator-owned'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanChange and analyzeDiffImpact avoid real-repo dogfood false positives (moved guards, test surfaces, metadata URLs, mix.exs assets, Rust cfg(test), Phoenix *_html.ex)', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2));
    writeRel(dir, 'mix.exs', `defmodule Demo.MixProject do
  defp aliases do
    ["assets.build": ["esbuild default"]]
  end
  defp deps do
    [{:phoenix, "~> 1.7"}]
  end
end
`);
    writeRel(dir, 'src/signup.mjs', `export async function startSignup(tokenResponse) {
  if (!tokenResponse.ok) throw new Error("Unable to start signup session");
  return fetch('/api/signup/status');
}
`);
    writeRel(dir, 'src/billing-access.mjs', `export function checkAccess(req) {
  if (!req.session) return 401;
  return 200;
}
`);
    writeRel(dir, 'test/app_web/controllers/order_controller_test.exs', 'defmodule OrderControllerTest do\n  use ExUnit.Case\nend\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // 1. Moved guard (exact line refactored into helper in same file) + relative fetch('/...')
    writeRel(dir, 'src/signup.mjs', `function assertTokenOk(tokenResponse) {
  if (!tokenResponse.ok) throw new Error("Unable to start signup session");
}
export async function startSignup(tokenResponse) {
  assertTokenOk(tokenResponse);
  return fetch('/api/signup/status');
}
`);
    // 2. Genuinely removed guard in non-auth-named, non-route-named file -> MUST still flag AND include in auth scopePaths
    writeRel(dir, 'src/billing-access.mjs', `export function checkAccess(req) {
  return 200;
}
`);
    // 3. Test file inside controllers/ -> must stay in 'tests', NOT leak into 'routes-api'
    writeRel(dir, 'test/app_web/controllers/order_controller_test.exs', 'defmodule OrderControllerTest do\n  use ExUnit.Case\n  test "ok" do assert true end\nend\n');
    // 4. Metadata URLs in package.json, .github/FUNDING.yml, and JSON Schema -> must NOT trigger outboundHosts or post-deploy watched-it
    writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', version: '1.0.1', funding: 'https://opencollective.com/demo-pkg' }, null, 2));
    writeRel(dir, '.github/FUNDING.yml', 'custom: https://sponsor.demo-project.org\n');
    writeRel(dir, 'schemas/config.json', JSON.stringify({ $id: 'https://schemas.demo-project.org/v1/config.json', type: 'object' }, null, 2));
    // 5. Non-dep edit in mix.exs -> must NOT trigger dependencyFiles
    writeRel(dir, 'mix.exs', `defmodule Demo.MixProject do
  defp aliases do
    ["assets.build": ["esbuild default", "tailwind default"]]
  end
  defp deps do
    [{:phoenix, "~> 1.7"}]
  end
end
`);
    // 6. Rust file with inline #[cfg(test)] and thin Phoenix *_html.ex modules -> NOT flagged in untestedModules
    writeRel(dir, 'crates/core/src/calc.rs', `pub fn double(x: i32) -> i32 { x * 2 }

#[cfg(test)]
mod tests {
  use super::*;
  #[test]
  fn doubles() { assert_eq!(double(2), 4); }
}
`);
    writeRel(dir, 'lib/app_web/controllers/page_html.ex', `defmodule AppWeb.PageHTML do
  use AppWeb, :html
  embed_templates "page_html/*"
end
`);
    writeRel(dir, 'lib/app_web/controllers/order_html.ex', `defmodule AppWeb.OrderHTML do
  use AppWeb, :html
  def format_code(id), do: "ORD-#{id}"
end
`);

    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'dogfood-regressions');

    const scan = scanChange(dir, { base: baseSha, head: 'HEAD' });

    // Moved guard in src/signup.mjs NOT flagged; genuinely removed guard in src/billing-access.mjs IS flagged and in auth scopePaths
    assert.equal(scan.signals.removedAuthGuards.some(s => s.startsWith('src/signup.mjs:')), false);
    assert.equal(scan.signals.removedAuthGuards.length, 1);
    assert.ok(scan.signals.removedAuthGuards[0].startsWith('src/billing-access.mjs:'));
    assert.deepEqual(scan.signals.authFiles, []);
    const authRec = scan.recommendations.mergeReceipts.find(r => r.title === 'Unauthorized or cross-tenant caller is refused');
    assert.ok(authRec);
    assert.deepEqual(authRec.scopePaths, ['src/billing-access.mjs']);

    // Test file does NOT leak into routes-api
    assert.equal((scan.filesBySurface['routes-api'] || []).includes('test/app_web/controllers/order_controller_test.exs'), false);
    assert.ok((scan.filesBySurface.tests || []).includes('test/app_web/controllers/order_controller_test.exs'));

    // Metadata URLs & relative fetch do NOT trigger outboundHosts, httpClientFiles, or bogus watched-it
    assert.deepEqual(scan.signals.outboundHosts, []);
    assert.deepEqual(scan.signals.httpClientFiles, []);
    assert.deepEqual(scan.recommendations.postDeployReceipts, []);

    // Non-dep mix.exs edit does NOT trigger dependencyFiles
    assert.deepEqual(scan.signals.dependencyFiles, []);

    // Rust inline #[cfg(test)] and thin/controller-paired Phoenix *_html.ex are NOT flagged as untested
    assert.equal(scan.impact.untestedModules.some(m => m.file === 'crates/core/src/calc.rs'), false);
    assert.equal(scan.impact.untestedModules.some(m => m.file === 'lib/app_web/controllers/page_html.ex'), false);
    assert.equal(scan.impact.untestedModules.some(m => m.file === 'lib/app_web/controllers/order_html.ex'), false);
    // Paired controller test IS selected in affectedTestFiles for order_html.ex!
    assert.ok(scan.impact.affectedTestFiles.includes('test/app_web/controllers/order_controller_test.exs'));

    // Adding an actual Elixir dependency in mix.exs MUST still trigger dependencyFiles
    writeRel(dir, 'mix.exs', `defmodule Demo.MixProject do
  defp aliases do
    ["assets.build": ["esbuild default", "tailwind default"]]
  end
  defp deps do
    [{:phoenix, "~> 1.7"}, {:jason, "~> 1.4"}]
  end
end
`);
    const depScan = scanChange(dir, { workingTree: true });
    assert.deepEqual(depScan.signals.dependencyFiles, ['mix.exs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('affectedTestFiles filters out non-runnable support/helper/screen files and falls back to full suite when >20 tests match', () => {
  // 1. Non-runnable helpers/screens/conftest/support files must be excluded across stacks
  const filterDir = makeTempRepo();
  try {
    writeRel(filterDir, 'package.json', JSON.stringify({ name: 'multi', scripts: { test: 'node --test' } }));
    writeRel(filterDir, 'lib/orders.ex', 'defmodule Orders do\n  def total_order(x), do: x\nend\n');
    writeRel(filterDir, 'test/support/order_case.ex', 'defmodule OrderCase do\n  alias Orders\n  def run, do: Orders.total_order(1)\nend\n');
    writeRel(filterDir, 'test/parity/screens/admin_org.exs', 'Orders.total_order(2)\n');
    writeRel(filterDir, 'test/orders_test.exs', 'defmodule OrdersTest do\n  use ExUnit.Case\n  test "ok" do assert Orders.total_order(1) == 1 end\nend\n');
    writeRel(filterDir, 'app/calc.py', 'def compute_fee(n):\n    return n\n');
    writeRel(filterDir, 'test/conftest.py', 'from app.calc import compute_fee\n');
    writeRel(filterDir, 'test/test_calc.py', 'from app.calc import compute_fee\ndef test_fee(): assert compute_fee(1) == 1\n');
    writeRel(filterDir, 'crates/lib/src/engine.rs', 'pub fn run_engine(v: i32) -> i32 { v }\n');
    writeRel(filterDir, 'tests/support/mod.rs', 'pub fn helper() { let _ = run_engine(1); }\n');
    writeRel(filterDir, 'tests/engine.rs', '#[test]\nfn works() { assert_eq!(run_engine(1), 1); }\n');
    writeRel(filterDir, 'src/invoice.mjs', 'export function formatInvoice(id) { return id; }\n');
    writeRel(filterDir, 'test/helpers/invoice_mock.mjs', 'import { formatInvoice } from "../../src/invoice.mjs";\nexport const m = () => formatInvoice("1");\n');
    writeRel(filterDir, 'test/invoice.test.mjs', 'import { formatInvoice } from "../src/invoice.mjs";\nformatInvoice("1");\n');

    git(filterDir, 'add', '.');
    git(filterDir, 'commit', '-m', 'base');
    const baseSha = git(filterDir, 'rev-parse', 'HEAD');

    writeRel(filterDir, 'lib/orders.ex', 'defmodule Orders do\n  def total_order(x), do: x + 0\nend\n');
    writeRel(filterDir, 'app/calc.py', 'def compute_fee(n):\n    return n + 0\n');
    writeRel(filterDir, 'crates/lib/src/engine.rs', 'pub fn run_engine(v: i32) -> i32 { v + 0 }\n');
    writeRel(filterDir, 'src/invoice.mjs', 'export function formatInvoice(id) { return String(id); }\n');
    git(filterDir, 'add', '-A');
    git(filterDir, 'commit', '-m', 'touch-all');

    const impact = analyzeDiffImpact(filterDir, { base: baseSha, head: 'HEAD' });
    assert.deepEqual(impact.affectedTestFiles, [
      'test/invoice.test.mjs',
      'test/orders_test.exs',
      'test/test_calc.py',
      'tests/engine.rs',
    ]);
  } finally {
    rmSync(filterDir, { recursive: true, force: true });
  }

  // 2. When >20 runnable tests are affected, do NOT silently truncate to 20 — fall back to primaryTestCommand
  const wideDir = makeTempRepo();
  try {
    writeRel(wideDir, 'package.json', JSON.stringify({ name: 'wide', scripts: { test: 'npm run test:all' } }));
    writeRel(wideDir, 'src/shared.mjs', 'export function sharedHelper(x) { return x; }\n');
    for (let i = 1; i <= 22; i += 1) {
      const idx = String(i).padStart(2, '0');
      writeRel(wideDir, `test/suite_${idx}.test.mjs`, `import { sharedHelper } from '../src/shared.mjs';\nsharedHelper(${i});\n`);
    }
    git(wideDir, 'add', '.');
    git(wideDir, 'commit', '-m', 'base');
    const baseSha = git(wideDir, 'rev-parse', 'HEAD');

    writeRel(wideDir, 'src/shared.mjs', 'export function sharedHelper(x) { return x * 1; }\n');
    git(wideDir, 'add', '.');
    git(wideDir, 'commit', '-m', 'edit-shared');

    const scan = scanChange(wideDir, { base: baseSha, head: 'HEAD' });
    assert.equal(scan.impact.affectedTestFiles.length, 22);
    const affectedRec = scan.recommendations.mergeReceipts.find(
      r => r.type === 'ran-it' && r.title.startsWith('Run affected local tests:'),
    );
    assert.ok(affectedRec, 'expected affected test recommendation');
    assert.equal(affectedRec.command, 'npm test');
    assert.ok(affectedRec.scopePaths.includes('src/shared.mjs'));
    assert.equal(affectedRec.scopePaths.length, 23);
  } finally {
    rmSync(wideDir, { recursive: true, force: true });
  }
});

// node --test --test-name-pattern='shell-sensitive' test/scan.test.mjs
test('shell-sensitive test paths are quoted or fall back to the project command', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
    writeRel(dir, 'src/view.mjs', 'export const view = 1;');
    const testSource = 'import { view } from "../../src/view.mjs";\nconsole.log(view);';
    writeRel(dir, 'test/(app)/view.test.mjs', testSource);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    writeRel(dir, 'src/view.mjs', 'export const view = 2;');
    const command = () => scanChange(dir, { workingTree: true }).recommendations.mergeReceipts
      .find(r => r.title.startsWith('Run affected local test')).command;
    assert.equal(command(), 'node --test "test/(app)/view.test.mjs"');
    writeRel(dir, 'test/$route/view.test.mjs', testSource);
    assert.equal(command(), inventoryRepo(dir).primaryTestCommand);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
