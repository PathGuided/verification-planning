import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyEvidenceToGate,
  collectCoverageEvidence,
  collectMigrationEvidence,
  collectPerformanceEvidence,
  collectSecurityEvidence,
  collectVisualEvidence,
  createExecutionReceipt,
  detectEvidenceInOutput,
  EVIDENCE_SCHEMA,
  generateSigningKeyPair,
  rehearseSqlMigration,
  renderMarkdownReceipts,
  runPlanGates,
  validateEvidence,
  verifyExecutionReceipt,
} from '../src/index.mjs';

const CLI_PATH = resolve(import.meta.dirname, '../src/cli.mjs');

function makeBasePlan(gateCommand = 'node -e "console.log(1)"') {
  return {
    version: 2,
    spec: 'docs/spec.md',
    context: { path: 'docs/context.md' },
    posture: {
      risk: 'medium',
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
      rationale: 'Test plan',
      changeTypes: ['code'],
      boundaries: ['api'],
      impacts: ['billing'],
      requiredLayers: ['unit'],
      independence: ['fixture'],
      environments: ['local'],
    },
    claims: [
      { id: 'CL-1', statement: 'Core behavior holds', phase: 'merge', priority: 'must-ship', requirements: ['R1'], failureHypotheses: ['FH-1'], gates: ['EV-1'] },
    ],
    failureHypotheses: [
      { id: 'FH-1', statement: 'Regresses under boundary input', origin: 'diff', claims: ['CL-1'], gates: ['EV-1'] },
    ],
    gates: [
      {
        id: 'EV-1',
        title: 'Gate 1',
        type: 'measured-it',
        kind: 'perf',
        description: 'Run check',
        command: gateCommand,
        environment: 'local',
        independence: 'budget',
        effects: 'none',
        authorization: 'local',
        artifact: 'artifacts/ev1.json',
        phase: 'merge',
        required: true,
        claims: ['CL-1'],
        rejects: ['FH-1'],
      },
    ],
  };
}

test('collectCoverageEvidence computes diff coverage and extracts uncovered snippets from disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-ev-cov-'));
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(
      join(dir, 'lib/retry.ex'),
      [
        'defmodule Retry do',
        '  def delay(n) when n < 5 do',
        '    n * 2',
        '  end',
        '  def delay(_n) do',
        '    :dead_letter',
        '  end',
        'end',
      ].join('\n'),
      'utf8',
    );
    const lcov = [
      'SF:lib/retry.ex',
      'DA:2,3',
      'DA:3,3',
      'DA:5,0',
      'DA:6,0',
      'BRF:4',
      'BRH:3',
      'end_of_record',
    ].join('\n');

    const ev = collectCoverageEvidence({
      lcovText: lcov,
      repoDir: dir,
      changedLinesByFile: new Map([['lib/retry.ex', new Set([2, 3, 5, 6])]]),
      tests: { passed: 12, failed: 0, total: 12 },
      previousDiffPct: 40.0,
    });

    assert.equal(ev.schema, EVIDENCE_SCHEMA);
    assert.equal(ev.kind, 'coverage');
    assert.equal(ev.status, 'passed');
    assert.equal(ev.data.diffPct, 50);
    assert.equal(ev.data.diffDeltaPct, 10);
    assert.equal(ev.data.branchPct, 75);
    assert.equal(ev.data.changedLinesCovered, 2);
    assert.equal(ev.data.changedLinesTotal, 4);
    assert.deepEqual(ev.data.files[0].uncoveredRanges, ['5-6']);
    assert.ok(ev.data.files[0].snippets.some(s => s.line === 6 && s.hit === false && s.code.includes(':dead_letter')));
    assert.equal(validateEvidence(ev).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectVisualEvidence parses uishot stdout and computes SHA-256 of PNG captures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-ev-vis-'));
  try {
    const imgPath = join(dir, 'webhooks-desktop.png');
    writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]));
    const uishotOut = [
      'ok: screenshot-saved',
      `file: ${imgPath}`,
      'size: 1440x900@1x',
      'url: http://127.0.0.1:4107/billing/webhooks',
      'console_errors: 0',
      'ux_audit_findings: 0',
    ].join('\n');

    const ev = collectVisualEvidence({ uishotText: uishotOut, baseDir: dir });
    assert.equal(ev.kind, 'visual');
    assert.equal(ev.receiptType, 'looked-at-it');
    assert.equal(ev.status, 'passed');
    assert.equal(ev.data.route, '/billing/webhooks');
    assert.equal(ev.data.captures.length, 1);
    assert.equal(ev.data.captures[0].path, 'webhooks-desktop.png');
    assert.match(ev.data.captures[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(validateEvidence(ev).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectSecurityEvidence and collectPerformanceEvidence fail closed on violations and validate cleanly', () => {
  const sec = collectSecurityEvidence({
    caseworkSecurity: {
      check: 'security',
      status: 'failed',
      filesScanned: 12,
      counts: { critical: 0, high: 1, medium: 0, low: 1 },
      findings: [
        { id: 'SEC-001', severity: 'high', rule: 'unsafe-eval-sink', location: 'lib/a.js:9', summary: 'eval found' },
        { id: 'SEC-002', severity: 'low', rule: 'insecure-bind-all', location: 'lib/b.js:2', summary: '0.0.0.0' },
      ],
    },
    egressBlocked: true,
    strayHosts: [],
  });
  assert.equal(sec.status, 'failed');
  assert.equal(sec.data.counts.high, 1);
  assert.equal(sec.data.counts.low, 1);
  assert.equal(validateEvidence(sec).ok, true);

  const perf = collectPerformanceEvidence({
    caseworkLatency: {
      check: 'latency',
      status: 'failed',
      samples: 20,
      metrics: { minMs: 12, meanMs: 88, p50Ms: 74, p95Ms: 312, p99Ms: 420, maxMs: 480 },
      budget: { p95Ms: 150 },
      baseline: { p50Ms: 38, p95Ms: 109, p99Ms: 194 },
      deltas: { p50Pct: 94.7, p95Pct: 186.2, p99Pct: 116.5 },
      breaches: [{ metric: 'p95Ms', observedMs: 312, budgetMs: 150 }],
    },
    telemetry: { queryCount: 18, nPlusOne: true, errorLogs: 2 },
    spans: [{ label: 'SELECT webhook_attempts', count: '16×', durationMs: 248, anomaly: true }],
  });
  assert.equal(perf.status, 'failed');
  assert.equal(perf.data.metrics.p95Ms, 312);
  assert.equal(perf.data.metrics.nPlusOne, true);
  assert.equal(validateEvidence(perf).ok, true);

  const mig = collectMigrationEvidence({
    rehearsal: {
      ok: true,
      engine: 'sqlite',
      rowCount: 10000,
      steps: [
        { name: 'Seed 10k rows', detail: 'ok', durationMs: 840, status: 'passed' },
        { name: 'Migrate UP', detail: 'ok', durationMs: 120, status: 'passed' },
      ],
    },
  });
  assert.equal(mig.status, 'passed');
  assert.equal(validateEvidence(mig).ok, true);
});

test('Ed25519 receipt seals embedded evidence and detects tampering', () => {
  const { publicKeyPem, privateKeyPem } = generateSigningKeyPair();
  const plan = makeBasePlan();
  const ev = collectPerformanceEvidence({
    caseworkLatency: {
      check: 'latency',
      status: 'passed',
      samples: 10,
      metrics: { p50Ms: 14, p95Ms: 41, p99Ms: 68 },
      budget: { p95Ms: 150 },
      breaches: [],
    },
  });

  const receipt = createExecutionReceipt({
    gate: plan.gates[0],
    plan,
    headSha: 'abc1234',
    runResult: { ok: true, exitCode: 0, durationMs: 120 },
    evidence: ev,
    signingKey: privateKeyPem,
    keyId: 'test-key',
  });

  assert.equal(receipt.evidence.kind, 'performance');
  assert.match(receipt.evidenceDigest, /^[0-9a-f]{64}$/);
  assert.equal(verifyExecutionReceipt(receipt, { publicKey: publicKeyPem, requireSignature: true }).valid, true);

  // Tamper with a single latency number inside the signed evidence payload
  const tampered = structuredClone(receipt);
  tampered.evidence.data.metrics.p95Ms = 9;
  const check = verifyExecutionReceipt(tampered, { publicKey: publicKeyPem, requireSignature: true });
  assert.equal(check.valid, false);
  assert.ok(check.errors.some(e => e.includes('evidenceDigest') || e.includes('receiptDigest')));
});

test('runner auto-detects casework-style JSON evidence and CLI evidence collect/validate works end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-ev-e2e-'));
  try {
    const fakeLatencyJson = JSON.stringify({
      check: 'latency',
      status: 'passed',
      samples: 5,
      metrics: { minMs: 4, meanMs: 9, p50Ms: 8, p95Ms: 19, p99Ms: 21, maxMs: 21 },
      budget: { p95Ms: 150 },
      breaches: [],
    });
    assert.equal(detectEvidenceInOutput(fakeLatencyJson)?.kind, 'performance');

    const plan = makeBasePlan(`node -e 'console.log(${JSON.stringify(fakeLatencyJson)})'`);
    const receiptsDir = join(dir, 'receipts');
    const { publicKeyPem, privateKeyPem } = generateSigningKeyPair();

    const { updatedPlan, results, receipts } = await runPlanGates(plan, {
      repoDir: dir,
      planDir: dir,
      writeArtifacts: true,
      receiptsDir,
      signingKey: privateKeyPem,
      keyId: 'local-e2e',
    });

    assert.equal(results[0].ok, true);
    assert.equal(results[0].evidence.kind, 'performance');
    assert.equal(updatedPlan.gates[0].evidence.data.metrics.p95Ms, 19);
    assert.equal(verifyExecutionReceipt(receipts[0], { publicKey: publicKeyPem, requireSignature: true }).valid, true);

    const md = renderMarkdownReceipts(updatedPlan);
    assert.match(md, /\[performance\] p95 19ms \/ 150ms budget/);

    // CLI collect + validate
    const latFile = join(dir, 'latency.json');
    const outFile = join(dir, 'evidence.json');
    const planFile = join(dir, 'plan.json');
    writeFileSync(latFile, fakeLatencyJson, 'utf8');
    writeFileSync(planFile, JSON.stringify(makeBasePlan(), null, 2), 'utf8');

    const collected = JSON.parse(
      execFileSync(process.execPath, [
        CLI_PATH, 'evidence', 'collect',
        '--kind', 'performance',
        '--input', latFile,
        '--plan', planFile,
        '--gate', 'EV-1',
        '--write',
        '--out', outFile,
        '--json',
      ], { encoding: 'utf8' }),
    );
    assert.equal(collected.schema, EVIDENCE_SCHEMA);
    assert.equal(existsSync(outFile), true);

    const validated = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'evidence', 'validate', outFile, '--json'], { encoding: 'utf8' }),
    );
    assert.equal(validated.ok, true);

    const persistedPlan = JSON.parse(readFileSync(planFile, 'utf8'));
    assert.equal(persistedPlan.gates[0].evidence.data.metrics.p95Ms, 19);
    assert.equal(applyEvidenceToGate(makeBasePlan(), 'EV-1', collected).gate.status, 'passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// node --test --test-name-pattern='current evidence' test/evidence-standard.test.mjs
test('only current evidence determines the signed outcome, even beyond the log limit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-current-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKeyPem, publicKeyPem } = generateSigningKeyPair();
  const options = { repoDir: dir, planDir: dir, receiptsDir: join(dir, 'receipts'), signingKey: privateKeyPem };
  const plan = makeBasePlan('node -e "process.stdout.write(require(\'fs\').readFileSync(\'report.json\'))"');
  const report = collectPerformanceEvidence({
    caseworkLatency: { status: 'failed', metrics: { p95Ms: 900 } },
    workload: 'x'.repeat(20000),
  });
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
  const first = await runPlanGates(plan, options);
  const receipt = first.receipts[0];
  assert.equal(first.results[0].exitCode, 0);
  assert.equal(first.results[0].ok, false);
  assert.equal(first.updatedPlan.gates[0].status, 'failed');
  assert.equal(JSON.parse(readFileSync(join(dir, 'artifacts/ev1.json'))).ok, false);
  assert.equal(receipt.execution.ok, false);
  assert.deepEqual(receipt.evidence, report);
  assert.equal(verifyExecutionReceipt(receipt, { publicKey: publicKeyPem, requireSignature: true }).valid, true);

  writeFileSync(join(dir, 'report.json'), 'plain output');
  const next = await runPlanGates(first.updatedPlan, options);
  assert.equal(next.results[0].ok, true);
  assert.equal(next.updatedPlan.gates[0].evidence, undefined);
  assert.equal(next.receipts[0].evidence, undefined);
});

// node --test --test-name-pattern='unsafe snippets' test/evidence-standard.test.mjs
test('coverage excludes unsafe snippets and distinguishes empty diffs from Git failures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-lcov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  writeFileSync(join(dir, 'private.txt'), 'outside workspace');
  symlinkSync('../private.txt', join(repoDir, 'linked'));
  const lcovText = 'SF:../private.txt\nDA:1,0\nend_of_record\nSF:linked\nDA:1,0\nend_of_record';
  const all = collectCoverageEvidence({ repoDir, lcovText });
  assert.deepEqual(all.data.files.map(file => file.snippets), [[], []]);
  const empty = collectCoverageEvidence({ repoDir, lcovText, changedLinesByFile: new Map() });
  assert.equal(empty.data.changedLinesTotal, 0);
  assert.equal(empty.data.totalPct, 0);
  assert.throws(() => collectCoverageEvidence({ repoDir, lcovText, baseRef: 'missing' }), /Cannot compute changed lines/);
});

// node --test --test-name-pattern='unrelated evidence' test/evidence-standard.test.mjs
test('empty or unrelated evidence cannot overwrite a gate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-input-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, 'plan.json');
  const input = join(dir, 'latency.json');
  const original = JSON.stringify(makeBasePlan());
  writeFileSync(plan, original);
  writeFileSync(input, JSON.stringify({ check: 'latency', status: 'passed', metrics: { p95Ms: 5 } }));
  const collect = (...args) => spawnSync(process.execPath, [
    CLI_PATH, 'evidence', 'collect', '--plan', plan, '--gate', 'EV-1', '--write', ...args,
  ]);
  assert.equal(collect('--kind', 'coverage').status, 2);
  assert.equal(collect('--kind', 'security', '--input', input).status, 2);
  assert.equal(readFileSync(plan, 'utf8'), original);
  assert.throws(() => collectVisualEvidence({ uishotText: 'no captures' }), /capture/);
  assert.throws(() => collectPerformanceEvidence({}), /metrics/);
});

// node --test --test-name-pattern='nested security' test/evidence-standard.test.mjs
test('nested security validation rejects incomplete counts and findings before attaching evidence', () => {
  const report = collectSecurityEvidence({ caseworkSecurity: { status: 'blocked', findings: [] } });
  assert.equal(report.status, 'blocked');
  report.data = { counts: {}, findings: [{}] };
  const { problems } = validateEvidence(report);
  assert.ok(problems.some(p => p.at === 'data.counts.high'));
  assert.ok(problems.some(p => p.at === 'data.findings[0].severity'));
  assert.throws(() => applyEvidenceToGate(makeBasePlan(), 'EV-1', report), /Invalid evidence/);
});

// node --test --test-name-pattern='native telemetry' test/evidence-standard.test.mjs
test('native telemetry preserves query suspects, failed tap results and proxy decisions', () => {
  const perf = collectPerformanceEvidence({
    telemetry: { queries: { count: 12, nPlusOneSuspects: [{ count: 12 }] } },
  });
  assert.equal(perf.data.metrics.sqlQueries, 12);
  assert.equal(perf.data.metrics.nPlusOne, true);
  assert.equal(perf.status, 'failed');
  assert.equal(collectPerformanceEvidence({ telemetry: { ok: false, durationMs: 12 } }).status, 'failed');
  const scan = JSON.stringify({ check: 'security', status: 'passed', counts: { high: 0 }, findings: [] });
  const telemetry = { outboundHosts: ['allowed.example'], egressBlocked: true };
  assert.equal(detectEvidenceInOutput(scan, { telemetry }).status, 'passed');
  telemetry.strayHosts = ['blocked.example'];
  const blocked = detectEvidenceInOutput(scan, { telemetry });
  assert.equal(blocked.status, 'failed');
  assert.deepEqual(blocked.data.egress.strayHosts, ['blocked.example']);
});

// node --test --test-name-pattern='native rehearsal' test/evidence-standard.test.mjs
test('native rehearsal keeps successful stages before a compatibility failure and records rollback checks', async () => {
  const setup = {
    schemaSql: 'CREATE TABLE items (id INTEGER);',
    seedSql: 'INSERT INTO items VALUES (1);',
    priorQueries: ['SELECT id FROM items;'],
  };
  const failed = await rehearseSqlMigration({ ...setup, migrationSql: 'DROP TABLE items;' });
  const report = collectMigrationEvidence({ rehearsal: failed });
  assert.equal(report.data.rowCount, 1);
  assert.deepEqual(report.data.steps.map(s => s.status), ['passed', 'passed', 'failed']);
  assert.equal(report.status, 'failed');
  const restored = await rehearseSqlMigration({
    ...setup, migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;', rollbackSql: 'ALTER TABLE items DROP COLUMN note;',
  });
  const rolledBack = collectMigrationEvidence({ rehearsal: restored });
  assert.equal(rolledBack.status, 'passed');
  assert.equal(rolledBack.data.steps.at(-1).name, 'Prior query after rollback #1');
  assert.equal(validateEvidence(rolledBack).ok, true);
});
