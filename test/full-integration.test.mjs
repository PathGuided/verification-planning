import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as api from '../src/index.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(repoRoot, 'src', 'cli.mjs');

function runCli(args, { cwd = repoRoot, env = process.env, input = undefined, timeout = 60_000 } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeTempGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

test('src/index.mjs re-exports all unified core, attestation, verdict, proxy, probe, impact, eval, rehearse, policy, pr-sync, and MCP APIs', () => {
  const expectedExports = [
    'validatePlan',
    'assessPlan',
    'renderMarkdownReceipts',
    'scanChange',
    'runWithTelemetry',
    'runPlanGates',
    'createEgressProxy',
    'prepareAutoProbes',
    'analyzeDiffImpact',
    'extractSymbols',
    'extractDroppedSchemaIdentifiers',
    'evaluatePlanExecution',
    'loadFaultBankManifest',
    'renderEvalReport',
    'rehearseSqlMigration',
    'rehearseSqlMigrationFiles',
    'applyRehearsalToGate',
    'POLICY_PROFILES',
    'evaluatePolicy',
    'RECEIPT_MARKER_START',
    'RECEIPT_MARKER_END',
    'upsertReceiptBlock',
    'syncReceiptFile',
    'runCaseworkProbe',
    'MCP_TOOLS',
    'handleMcpRequest',
    'startMcpServer',
    'canonicalJson',
    'sha256Hex',
    'gateDefinitionDigest',
    'generateSigningKeyPair',
    'createExecutionReceipt',
    'verifyExecutionReceipt',
    'exportInTotoTestResult',
    'exportSlsaVsa',
    'SAFETY_CONTRACT_SCHEMA',
    'buildSafetyContract',
    'decideDeploySafety',
  ];
  for (const name of expectedExports) {
    assert.ok(name in api, `Expected src/index.mjs to export ${name}`);
  }
});

test('full zero-opinion CLI pipeline: keygen -> contract -> run --receipts-dir --sign-key --falsify-base -> verdict --require-signature --slsa-vsa, plus tamper/unattested/HMAC checks', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'vp-e2e-work-'));
  const repoDir = makeTempGitRepo('vp-e2e-repo-');
  try {
    // Base commit: buggy refund calculation (adds refund instead of subtracting)
    writeRel(repoDir, 'src/billing.mjs', 'export const netCents = (charge, refund) => charge + refund;\n');
    writeRel(
      repoDir,
      'test/check-billing.mjs',
      `import assert from 'node:assert/strict';
import { netCents } from '../src/billing.mjs';
assert.equal(netCents(1000, 250), 750);
console.log('billing check ok');
`,
    );
    writeRel(repoDir, 'migrations/001_init.sql', 'CREATE TABLE invoices (id TEXT PRIMARY KEY, cents INTEGER NOT NULL);\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base buggy billing']);
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Head commit: fixed refund math + additive SQL migration + real SQLite rehearsal script
    writeRel(repoDir, 'src/billing.mjs', 'export const netCents = (charge, refund) => charge - refund;\n');
    writeRel(repoDir, 'migrations/002_add_memo.sql', "ALTER TABLE invoices ADD COLUMN memo TEXT DEFAULT '';\n");
    writeRel(
      repoDir,
      'test/rehearse-migration.mjs',
      `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync('migrations/001_init.sql', 'utf8'));
db.exec("INSERT INTO invoices (id, cents) VALUES ('INV-1', 1000);");
db.exec(readFileSync('migrations/002_add_memo.sql', 'utf8'));
const row = db.prepare("SELECT id, cents, memo FROM invoices WHERE id = 'INV-1'").get();
assert.equal(row.cents, 1000);
assert.equal(row.memo, '');
db.close();
console.log('rehearsal ok');
`,
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix refund math and add additive memo column']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    // 1. keygen
    const keysDir = join(workDir, 'keys');
    const keygen = runCli(['keygen', '--out-dir', keysDir, '--json']);
    assert.equal(keygen.status, 0, keygen.stderr);
    const keyInfo = JSON.parse(keygen.stdout);
    assert.equal(keyInfo.algorithm, 'ed25519');
    assert.equal(existsSync(keyInfo.privateKeyPath), true);
    assert.equal(existsSync(keyInfo.publicKeyPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(keyInfo.privateKeyPath).mode & 0o777, 0o600);
    }

    // 2. contract (Q1)
    const contractRes = runCli(['contract', repoDir, '--base', baseSha, '--head', 'HEAD', '--json']);
    assert.equal(contractRes.status, 0, contractRes.stderr);
    const contract = JSON.parse(contractRes.stdout);
    assert.equal(contract.schema, api.SAFETY_CONTRACT_SCHEMA);
    assert.ok(contract.obligations.some(o => o.phase === 'deploy' && o.receiptType === 'rehearsed-it'));
    assert.ok(contract.verifiedExclusions.some(e => e.expression === 'uiFilesChanged === 0'));

    // Write valid evidence plan inside workDir (separate from repoDir) with artifacts inside repoDir
    const planPath = join(repoDir, 'evidence-plan.json');
    const plan = {
      version: 2,
      subject: { mode: 'diff-review', base: baseSha, head: headSha, repository: '.' },
      context: { summary: 'Billing refund fix and additive SQLite/Postgres column.' },
      posture: {
        risk: 'high',
        rationale: 'Billing math and additive migration.',
        changeTypes: ['core-logic', 'schema-migrations'],
        boundaries: ['billing math', 'schema migration'],
        impacts: ['customer invoices'],
        requiredLayers: ['compared-it', 'rehearsed-it'],
        independence: ['hand-worked refund total 750 cents'],
        environments: ['local checkout', 'disposable sqlite copy'],
        reversibility: 'easy',
        uncertainty: 'low',
        qaMode: 'automated',
      },
      claims: [
        {
          id: 'CL-1',
          statement: 'netCents subtracts refunds from charges.',
          phase: 'merge',
          priority: 'must-ship',
          requirements: ['AC-1'],
          failureHypotheses: ['FH-1'],
          gates: ['EV-1'],
        },
        {
          id: 'CL-2',
          statement: 'Additive memo migration preserves existing invoice queries.',
          phase: 'deploy',
          priority: 'must-ship',
          requirements: ['AC-2'],
          failureHypotheses: ['FH-2'],
          gates: ['EV-2'],
        },
      ],
      failureHypotheses: [
        { id: 'FH-1', origin: 'diff', statement: 'Refunds are added instead of subtracted.', claims: ['CL-1'], gates: ['EV-1'] },
        { id: 'FH-2', origin: 'diff', statement: 'Migration fails on populated rows.', claims: ['CL-2'], gates: ['EV-2'] },
      ],
      gates: [
        {
          id: 'EV-1',
          title: 'Billing totals subtract refunds accurately',
          type: 'compared-it',
          kind: 'focused-check',
          description: 'Assert netCents(1000, 250) === 750.',
          command: `"${process.execPath}" test/check-billing.mjs`,
          environment: 'Local Node',
          independence: 'Expected 750 worked out by hand.',
          effects: 'Pure computation; no files modified.',
          authorization: 'Local checks only',
          artifact: 'evidence/ev-1.json',
          phase: 'merge',
          required: true,
          scopePaths: ['src/billing.mjs'],
          claims: ['CL-1'],
          rejects: ['FH-1'],
        },
        {
          id: 'EV-2',
          title: 'Additive migration rehearses cleanly on populated copy',
          type: 'rehearsed-it',
          kind: 'migration-rehearsal',
          description: 'Apply 002_add_memo.sql to seeded SQLite DB.',
          command: `"${process.execPath}" test/rehearse-migration.mjs`,
          environment: 'Disposable in-memory SQLite',
          independence: 'Checks existing row queries survive migration.',
          effects: 'In-memory DB only.',
          authorization: 'Release operator',
          artifact: 'evidence/ev-2.json',
          phase: 'deploy',
          required: true,
          scopePaths: ['migrations/002_add_memo.sql'],
          claims: ['CL-2'],
          rejects: ['FH-2'],
        },
      ],
    };
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

    // 3. run merge + deploy phases with Ed25519 signing + real base falsification
    const receiptsDir = join(workDir, 'receipts');
    const runMerge = runCli([
      'run', planPath,
      '--repo', repoDir,
      '--phase', 'merge',
      '--receipts-dir', receiptsDir,
      '--sign-key', keyInfo.privateKeyPath,
      '--key-id', 'ci-ed25519-1',
      '--base', baseSha,
      '--falsify-base', baseSha,
      '--write',
      '--json',
    ]);
    assert.equal(runMerge.status, 0, runMerge.stderr || runMerge.stdout);
    const mergeOut = JSON.parse(runMerge.stdout);
    assert.equal(mergeOut.allPassed, true);
    assert.equal(mergeOut.receipts.length, 1);
    assert.equal(mergeOut.receipts[0].falsification.observed, true);
    assert.equal(mergeOut.receipts[0].signature.algorithm, 'ed25519');

    const runDeploy = runCli([
      'run', planPath,
      '--repo', repoDir,
      '--phase', 'deploy',
      '--receipts-dir', receiptsDir,
      '--sign-key', keyInfo.privateKeyPath,
      '--key-id', 'ci-ed25519-1',
      '--base', baseSha,
      '--write',
      '--json',
    ]);
    assert.equal(runDeploy.status, 0, runDeploy.stderr || runDeploy.stdout);

    // 4. verdict (Q2) -> SAFE exit 0 + valid SLSA VSA v1 export
    const vsaPath = join(workDir, 'slsa-vsa.json');
    const safeVerdict = runCli([
      'verdict', planPath,
      '--receipts', receiptsDir,
      '--repo', repoDir,
      '--base', baseSha,
      '--head', 'HEAD',
      '--public-key', keyInfo.publicKeyPath,
      '--require-signature',
      '--slsa-vsa', vsaPath,
      '--json',
    ]);
    assert.equal(safeVerdict.status, 0, safeVerdict.stderr || safeVerdict.stdout);
    const safeJson = JSON.parse(safeVerdict.stdout);
    assert.equal(safeJson.verdict, 'SAFE');
    assert.equal(safeJson.safeToMerge, true);
    assert.equal(safeJson.safeToDeploy, true);
    assert.equal(safeJson.evidenceSummary.verifiedReceipts, 2);

    const vsa = JSON.parse(readFileSync(vsaPath, 'utf8'));
    assert.equal(vsa._type, api.IN_TOTO_STATEMENT_TYPE);
    assert.equal(vsa.predicateType, api.SLSA_VSA_PREDICATE_TYPE);
    assert.equal(vsa.predicate.verificationResult, 'PASSED');
    assert.ok(vsa.predicate.verifiedLevels.includes('VERIFICATION_PLANNING_DEPLOY_SAFE'));

    // 5. Omitting receipts (empty dir) fails closed UNSAFE (exit 1) even though plan.json says status="passed"!
    const emptyReceiptsDir = join(workDir, 'empty-receipts');
    mkdirSync(emptyReceiptsDir, { recursive: true });
    const unattested = runCli([
      'verdict', planPath,
      '--receipts', emptyReceiptsDir,
      '--repo', repoDir,
      '--base', baseSha,
      '--head', 'HEAD',
      '--json',
    ]);
    assert.equal(unattested.status, 1);
    const unattestedJson = JSON.parse(unattested.stdout);
    assert.equal(unattestedJson.verdict, 'UNSAFE');
    assert.ok(unattestedJson.evidenceSummary.unattestedGates >= 2);

    // 6. Tampering 1 byte of the artifact on disk fails closed UNSAFE (exit 1)
    const artifactFile = join(repoDir, 'evidence', 'ev-1.json');
    writeFileSync(artifactFile, `${readFileSync(artifactFile, 'utf8')} `, 'utf8');
    const tampered = runCli([
      'verdict', planPath,
      '--receipts', receiptsDir,
      '--repo', repoDir,
      '--base', baseSha,
      '--head', 'HEAD',
      '--public-key', keyInfo.publicKeyPath,
      '--require-signature',
      '--json',
    ]);
    assert.equal(tampered.status, 1);
    const tamperedJson = JSON.parse(tampered.stdout);
    assert.equal(tamperedJson.verdict, 'UNSAFE');
    assert.ok(tamperedJson.evidenceSummary.tamperedReceipts >= 1);

    // 7. HMAC-SHA256 via --hmac-env works end-to-end and missing env var exits 2
    const hmacDir = join(workDir, 'hmac-receipts');
    const hmacEnv = { ...process.env, VP_TEST_HMAC_KEY: 'super-secret-ci-hmac-key' };
    const runHmac = runCli([
      'run', planPath,
      '--repo', repoDir,
      '--phase', 'merge',
      '--receipts-dir', hmacDir,
      '--hmac-env', 'VP_TEST_HMAC_KEY',
      '--falsify-base', baseSha,
      '--json',
    ], { env: hmacEnv });
    assert.equal(runHmac.status, 0, runHmac.stderr);

    const verdictHmac = runCli([
      'verdict', planPath,
      '--receipts', hmacDir,
      '--repo', repoDir,
      '--base', baseSha,
      '--head', 'HEAD',
      '--hmac-env', 'VP_TEST_HMAC_KEY',
      '--require-signature',
      '--no-deploy-required',
      '--json',
    ], { env: hmacEnv });
    assert.equal(verdictHmac.status, 0, verdictHmac.stderr || verdictHmac.stdout);
    assert.equal(JSON.parse(verdictHmac.stdout).verdict, 'SAFE');

    const missingEnv = runCli([
      'verdict', planPath,
      '--receipts', hmacDir,
      '--hmac-env', 'VP_DEFINITELY_UNSET_SECRET_VAR',
    ]);
    assert.equal(missingEnv.status, 2);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('tap --auto-probe --proxy --block-egress catches swallowed console.error and blocked outbound fetch on an unmodified Node script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-tap-probe-'));
  try {
    writeFileSync(
      join(dir, 'leaky-app.mjs'),
      `console.error('swallowed billing warning error');
try {
  await fetch('http://blocked.egress.example/telemetry');
} catch {
  // Swallows network error and exits 0!
}
console.log('finished cleanly');
`,
      'utf8',
    );
    writeFileSync(join(dir, 'clean-app.mjs'), 'console.log("pure local computation ok");\n', 'utf8');

    const leaky = runCli([
      'tap',
      '--cwd', dir,
      '--auto-probe', 'node',
      '--proxy',
      '--block-egress',
      '--no-error-logs',
      '--json',
      '--', process.execPath, 'leaky-app.mjs',
    ]);
    assert.equal(leaky.status, 1, leaky.stderr);
    const leakyJson = JSON.parse(leaky.stdout);
    assert.equal(leakyJson.exitCode, 0);
    assert.equal(leakyJson.ok, false);
    assert.ok(leakyJson.telemetry.logs.errors >= 1, 'auto-probe must capture console.error');
    assert.ok(leakyJson.telemetry.outboundHosts.includes('blocked.egress.example'), 'proxy must record blocked host');
    assert.ok(leakyJson.anomalies.some(a => a.kind === 'blocked-egress'), 'must emit blocked-egress anomaly');
    assert.ok(leakyJson.anomalies.some(a => a.kind === 'swallowed-error'), 'must emit swallowed-error anomaly');

    const clean = runCli([
      'tap',
      '--cwd', dir,
      '--auto-probe',
      '--proxy',
      '--block-egress',
      '--no-error-logs',
      '--json',
      '--', process.execPath, 'clean-app.mjs',
    ]);
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    assert.equal(JSON.parse(clean.stdout).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scan and contract integrate analyzeDiffImpact: catch unupdated callers and dangling DDL with unique CR IDs', async () => {
  const repoDir = makeTempGitRepo('vp-scan-impact-');
  const outDir = mkdtempSync(join(tmpdir(), 'vp-scan-out-'));
  try {
    writeRel(repoDir, 'src/pricing.mjs', 'export function computeInvoice(subtotal, tax) {\n  return subtotal + tax;\n}\n');
    writeRel(repoDir, 'src/worker.mjs', "import { computeInvoice } from './pricing.mjs';\nexport const runJob = () => computeInvoice(100, 10);\n");
    writeRel(repoDir, 'src/repo.mjs', 'export const fetchTax = db => db.query("SELECT legacy_tax_code FROM invoices");\n');
    writeRel(repoDir, 'test/pricing.test.mjs', "import { computeInvoice } from '../src/pricing.mjs';\ncomputeInvoice(1, 2);\n");
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base']);
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Candidate changes signature without updating src/worker.mjs AND drops column still queried by src/repo.mjs
    writeRel(repoDir, 'src/pricing.mjs', 'export function computeInvoice(subtotal, tax, currency) {\n  return `${currency}:${subtotal + tax}`;\n}\n');
    writeRel(repoDir, 'migrations/002_drop_tax.sql', 'ALTER TABLE invoices DROP COLUMN legacy_tax_code;\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'breaking signature and drop column']);

    const scaffoldPath = join(outDir, 'scaffold.json');
    const scanRes = runCli(['scan', repoDir, '--base', baseSha, '--head', 'HEAD', '--scaffold', scaffoldPath, '--json']);
    assert.equal(scanRes.status, 0, scanRes.stderr);
    const scan = JSON.parse(scanRes.stdout);

    assert.ok(scan.impact.unupdatedCallers.some(c => c.callerFile === 'src/worker.mjs' && c.symbol === 'computeInvoice'));
    assert.ok(scan.impact.danglingSchemaRefs.some(d => d.codeFile === 'src/repo.mjs' && d.identifier === 'legacy_tax_code'));

    // Ensure zero duplicate CR IDs and valid scaffold plan
    const crIds = scan.recommendations.changeReceipts.map(r => r.id);
    assert.equal(new Set(crIds).size, crIds.length, `Duplicate CR IDs: ${crIds.join(', ')}`);
    const scaffolded = JSON.parse(readFileSync(scaffoldPath, 'utf8'));
    assert.equal(api.validatePlan(scaffolded).ok, true);

    // Contract surfaces semantic impact blockers without duplicating obligations
    const contractRes = runCli(['contract', repoDir, '--base', baseSha, '--head', 'HEAD', '--json']);
    assert.equal(contractRes.status, 0, contractRes.stderr);
    const contract = JSON.parse(contractRes.stdout);
    assert.ok(contract.blockersToPlan.some(b => b.code === 'unupdated-caller'));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'dangling-schema-ref'));
    const titles = contract.obligations.map(o => o.title);
    assert.equal(new Set(titles).size, titles.length, `Duplicate obligations: ${titles.join(' | ')}`);

    // Regression: running `contract <repo> --json` without `--working-tree` or `--base` on a
    // DIRTY repo must evaluate the exact same committed range for both subject and impact.range
    // (never mixing committed HEAD in contract.subject with uncommitted working-tree edits in impact).
    writeRel(repoDir, 'src/uncommitted-orphan.mjs', 'export const uncommittedFn = () => 1;\n');
    const dirtyCommittedCli = runCli(['contract', repoDir, '--json']);
    assert.equal(dirtyCommittedCli.status, 0, dirtyCommittedCli.stderr);
    const dirtyCommitted = JSON.parse(dirtyCommittedCli.stdout);
    assert.equal(dirtyCommitted.impact.range.mode, 'range');
    assert.equal(dirtyCommitted.subject.base, dirtyCommitted.impact.range.base);
    assert.equal(dirtyCommitted.subject.head, dirtyCommitted.impact.range.head);
    assert.equal(
      dirtyCommitted.impact.untestedModules.some(m => m.file === 'src/uncommitted-orphan.mjs'),
      false,
      'uncommitted working-tree file must not leak into committed contract impact',
    );

    const dirtyMcp = await api.handleMcpRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'vp_safety_contract', arguments: { repoDir } },
    });
    assert.equal(dirtyMcp.result.isError, false);
    const dirtyMcpData = JSON.parse(dirtyMcp.result.content[0].text);
    assert.equal(dirtyMcpData.impact.range.mode, 'range');
    assert.equal(dirtyMcpData.subject.base, dirtyMcpData.impact.range.base);
    assert.equal(dirtyMcpData.subject.head, dirtyMcpData.impact.range.head);
    assert.equal(
      dirtyMcpData.impact.untestedModules.some(m => m.file === 'src/uncommitted-orphan.mjs'),
      false,
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('rehearse CLI, eval CLI on examples/fault-bank, policy-gate, pr-sync, probe, and 12-tool MCP server CLI all work end-to-end', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'vp-cli-all-'));
  const fbRepo = makeTempGitRepo('vp-fault-bank-repo-');
  try {
    // 1. rehearse CLI (passing additive + rollback, and breaking DROP COLUMN)
    const rehearsePass = runCli([
      'rehearse',
      '--schema', 'examples/fault-bank/sql/schema.sql',
      '--seed', 'examples/fault-bank/sql/seed.sql',
      '--migration', 'examples/fault-bank/sql/001-add-export-jobs.sql',
      '--rollback', 'examples/fault-bank/sql/001-rollback.sql',
      '--prior-query', "SELECT id, account_id, billing_month, kind, cents, currency FROM invoices WHERE account_id = 'acct-a'",
      '--post-query', 'SELECT id, status FROM export_jobs',
      '--json',
    ]);
    assert.equal(rehearsePass.status, 0, rehearsePass.stderr || rehearsePass.stdout);
    const rehPassJson = JSON.parse(rehearsePass.stdout);
    assert.equal(rehPassJson.ok, true);
    assert.equal(rehPassJson.rollbackOk, true);

    const rehearseFail = runCli([
      'rehearse',
      '--schema', 'examples/fault-bank/sql/schema.sql',
      '--seed', 'examples/fault-bank/sql/seed.sql',
      '--migration', 'examples/fault-bank/sql/002-breaking-drop-column.sql',
      '--prior-query', "SELECT id, currency FROM invoices WHERE account_id = 'acct-a'",
      '--json',
    ]);
    assert.equal(rehearseFail.status, 1);
    assert.equal(JSON.parse(rehearseFail.stdout).stageFailed, 'prior-compat-broken');

    // 2. eval CLI on examples/fault-bank/ materialized in a clean temp Git repo
    cpSync(join(repoRoot, 'examples', 'fault-bank'), join(fbRepo, 'examples', 'fault-bank'), { recursive: true });
    git(fbRepo, ['add', '.']);
    git(fbRepo, ['commit', '-m', 'seed fault bank']);

    const evalRes = runCli([
      'eval',
      join(fbRepo, 'examples', 'fault-bank', 'manifest.json'),
      join(fbRepo, 'examples', 'fault-bank', 'plan.json'),
      '--repo', fbRepo,
      '--head', 'HEAD',
      '--json',
    ]);
    assert.equal(evalRes.status, 0, evalRes.stderr || evalRes.stdout);
    const evalJson = JSON.parse(evalRes.stdout);
    assert.equal(evalJson.baselinePassed, true);
    assert.equal(evalJson.faults.total, 3);
    assert.equal(evalJson.faults.killed, 3);
    assert.equal(evalJson.faults.killRate, 1);

    // 3. policy-gate CLI
    const commit = '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05';
    const pgPass = runCli([
      'policy-gate', 'examples/invoice-export-live/diff-plan.json',
      '--profile', 'automated-merge',
      '--commit', commit,
      '--json',
    ]);
    assert.equal(pgPass.status, 0, pgPass.stderr);
    assert.equal(JSON.parse(pgPass.stdout).mergeAllowed, true);

    const pgInvalid = runCli(['policy-gate', 'examples/invoice-export/broken.json', '--json']);
    assert.equal(pgInvalid.status, 2);

    // 4. pr-sync CLI (--in-place idempotency + human prose preservation)
    const prBodyPath = join(tempDir, 'pr-body.md');
    writeFileSync(prBodyPath, '## Summary\nHuman explanation stays intact.\n', 'utf8');
    const sync1 = runCli([
      'pr-sync', 'examples/invoice-export-live/diff-plan.json',
      '--body-file', prBodyPath,
      '--commit', commit,
      '--in-place',
      '--json',
    ]);
    assert.equal(sync1.status, 0, sync1.stderr);
    assert.equal(JSON.parse(sync1.stdout).changed, true);
    assert.match(readFileSync(prBodyPath, 'utf8'), /Human explanation stays intact\./);

    const sync2 = runCli([
      'pr-sync', 'examples/invoice-export-live/diff-plan.json',
      '--body-file', prBodyPath,
      '--commit', commit,
      '--in-place',
      '--json',
    ]);
    assert.equal(sync2.status, 0);
    assert.equal(JSON.parse(sync2.stdout).changed, false);

    // 5. probe CLI (missing binary clean fallback)
    const probeMissing = runCli([
      'probe', 'combinations',
      '--casework-bin', 'nonexistent-casework-cli-test-bin',
      '--json',
      '--', process.execPath, '-e', 'process.exit(0)',
    ]);
    assert.equal(probeMissing.status, 1);
    const probeJson = JSON.parse(probeMissing.stdout);
    assert.equal(probeJson.available, false);
    assert.equal(probeJson.status, 'blocked');

    // 6. mcp CLI: real stdio round-trip verifying all 12 tools and calling the new tools
    const mcpLinesIn = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'vp_rehearse',
          arguments: {
            schemaSql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, price INTEGER);',
            seedSql: 'INSERT INTO items VALUES (1, 500);',
            migrationSql: 'ALTER TABLE items ADD COLUMN currency TEXT DEFAULT "USD";',
            priorQueries: ['SELECT id, price FROM items'],
            postQueries: ['SELECT id, price, currency FROM items'],
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'vp_safety_contract',
          arguments: { repoDir: fbRepo, head: 'HEAD' },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'vp_deploy_verdict',
          arguments: {
            planPath: join(repoRoot, 'examples', 'invoice-export-live', 'diff-plan.json'),
            receipts: [],
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'vp_probe',
          arguments: {
            kind: 'boundary',
            targetCommand: process.execPath,
            targetArgs: ['-e', 'process.exit(0)'],
            caseworkBin: 'nonexistent-casework-mcp-test-bin',
          },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'vp_eval',
          arguments: {
            manifestPath: join(fbRepo, 'examples', 'fault-bank', 'manifest.json'),
            repoDir: fbRepo,
            head: 'HEAD',
          },
        },
      }),
    ].join('\n') + '\n';

    const mcpProc = runCli(['mcp'], { input: mcpLinesIn, timeout: 60_000 });
    assert.equal(mcpProc.status, 0, mcpProc.stderr);
    const outLines = mcpProc.stdout.trim().split(/\r?\n/);
    assert.equal(outLines.length, 7, `Expected 7 pure JSON-RPC lines, got:\n${mcpProc.stdout}`);
    const replies = outLines.map(line => JSON.parse(line));

    assert.equal(replies[0].id, 1);
    assert.equal(replies[1].id, 2);
    assert.deepEqual(
      replies[1].result.tools.map(t => t.name),
      [
        'vp_scan',
        'vp_validate',
        'vp_assess',
        'vp_policy_gate',
        'vp_tap',
        'vp_diff_check',
        'vp_safety_contract',
        'vp_deploy_verdict',
        'vp_rehearse',
        'vp_eval',
        'vp_probe',
        'vp_run',
      ],
    );

    const mcpRehearse = JSON.parse(replies[2].result.content[0].text);
    assert.equal(replies[2].result.isError, false);
    assert.equal(mcpRehearse.ok, true);

    const mcpContract = JSON.parse(replies[3].result.content[0].text);
    assert.equal(replies[3].result.isError, false);
    assert.equal(mcpContract.schema, api.SAFETY_CONTRACT_SCHEMA);

    const mcpVerdict = JSON.parse(replies[4].result.content[0].text);
    assert.equal(replies[4].result.isError, false);
    assert.equal(mcpVerdict.verdict, 'UNSAFE');

    const mcpProbe = JSON.parse(replies[5].result.content[0].text);
    assert.equal(replies[5].result.isError, false);
    assert.equal(mcpProbe.available, false);
    assert.equal(mcpProbe.status, 'blocked');

    const mcpEval = JSON.parse(replies[6].result.content[0].text);
    assert.equal(replies[6].result.isError, false);
    assert.equal(mcpEval.baselinePassed, true);
    assert.equal(mcpEval.faults.killed, 3);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(fbRepo, { recursive: true, force: true });
  }
});
