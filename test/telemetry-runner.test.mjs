import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createTelemetryCollector,
  falsifyCheck,
  redactText,
  runDiffCheck,
  runPlanGates,
  runWithTelemetry,
  validatePlan,
} from '../src/index.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-run-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  return dir;
}

test('redactText scrubs tokens, credentials, and sensitive query parameters', () => {
  const raw = 'Calling https://user:secretpass@api.example.com/v1?api_key=abc123&ok=1 with Bearer eyJhbGciOi.payload12345.sig67890 and ghp_1234567890abcdef1234567890';
  const clean = redactText(raw);
  assert.doesNotMatch(clean, /secretpass|abc123|eyJhbGciOi|ghp_1234567890/);
  assert.match(clean, /\[redacted\]/);
  assert.match(clean, /ok=1/);
});

test('runWithTelemetry catches N+1 queries and swallowed error logs behind exit code 0', async () => {
  const buggy = await runWithTelemetry({
    command: process.execPath,
    args: ['examples/invoice-export-live/verify.mjs', '--scale', '--buggy'],
    cwd: repoRoot,
    assertions: { maxQueries: 5, maxErrors: 0 },
  });
  assert.equal(buggy.exitCode, 0);
  assert.equal(buggy.ok, false);
  assert.equal(buggy.telemetry.queries.count, 51);
  assert.equal(buggy.telemetry.logs.errors, 1);
  assert.ok(buggy.anomalies.some(a => a.kind === 'swallowed-error'));
  assert.ok(buggy.anomalies.some(a => a.kind === 'n-plus-one'));
  assert.equal(buggy.assertionFailures.length, 2);

  const fixed = await runWithTelemetry({
    command: process.execPath,
    args: ['examples/invoice-export-live/verify.mjs', '--scale'],
    cwd: repoRoot,
    assertions: { maxQueries: 5, maxErrors: 0, requireSpans: ['exportInvoices.authz'] },
  });
  assert.equal(fixed.ok, true);
  assert.equal(fixed.telemetry.queries.count, 1);
  assert.equal(fixed.telemetry.logs.errors, 0);
  assert.equal(fixed.telemetry.metrics.exported_rows, 50);
  assert.equal(fixed.anomalies.length, 0);
});

test('runWithTelemetry ingests OTLP/HTTP JSON traces, logs, metrics, and enforces host allowlists', async () => {
  const script = `
    const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    await fetch(base + '/v1/traces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [{
          scopeSpans: [{
            spans: [
              { name: 'authz.verify', startTimeUnixNano: '1000000', endTimeUnixNano: '3000000', status: { code: 1 }, attributes: [] },
              { name: 'http.client', startTimeUnixNano: '1000000', endTimeUnixNano: '5000000', status: { code: 1 }, attributes: [{ key: 'server.address', value: { stringValue: 'telemetry.stray-host.io' } }] },
              { name: 'db.select', startTimeUnixNano: '1000000', endTimeUnixNano: '4000000', status: { code: 1 }, attributes: [{ key: 'db.statement', value: { stringValue: 'SELECT id FROM users WHERE id = 1' } }] }
            ]
          }]
        }]
      })
    });
    await fetch(base + '/v1/metrics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'batch_rows', gauge: { dataPoints: [{ asInt: 12 }] } }] }] }]
      })
    });
  `;
  const res = await runWithTelemetry({
    command: process.execPath,
    args: ['-e', script],
    assertions: {
      allowHosts: ['allowed.internal'],
      requireSpans: ['authz.verify'],
      requireMetrics: [{ key: 'batch_rows', op: '>=', value: 10 }],
    },
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.ok, false);
  assert.equal(res.telemetry.queries.count, 1);
  assert.deepEqual(res.telemetry.outboundHosts, ['telemetry.stray-host.io']);
  assert.equal(res.telemetry.metrics.batch_rows, 12);
  assert.match(res.assertionFailures.join('; '), /unexpected outbound host.*telemetry\.stray-host\.io/);
});

test('runPlanGates records commit-bound telemetry and rejects checks that dirty tracked files', async () => {
  const dir = makeTempGitRepo();
  try {
    writeFileSync(join(dir, 'tracked.txt'), 'original\n');
    writeFileSync(join(dir, 'clean-check.mjs'), 'console.log("ok");\n');
    writeFileSync(join(dir, 'dirty-check.mjs'), 'import { writeFileSync } from "node:fs"; writeFileSync("tracked.txt", "mutated\\n");\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');

    const plan = {
      version: 2,
      subject: { mode: 'diff-review' },
      context: { summary: 'Temp repo for runner test.' },
      posture: {
        risk: 'low', rationale: 'test', changeTypes: ['test'], boundaries: ['local'], impacts: ['none'],
        requiredLayers: ['ran-it'], independence: ['fixture'], environments: ['local'], reversibility: 'easy', uncertainty: 'low', qaMode: 'automated',
      },
      claims: [
        { id: 'CL-1', statement: 'Clean check passes.', phase: 'merge', priority: 'must-ship', requirements: ['AC-1'], failureHypotheses: ['FH-1'], gates: ['EV-1'] },
        { id: 'CL-2', statement: 'Dirty check is caught.', phase: 'merge', priority: 'important', requirements: ['AC-2'], failureHypotheses: ['FH-2'], gates: ['EV-2'] },
      ],
      failureHypotheses: [
        { id: 'FH-1', statement: 'Clean check fails.', claims: ['CL-1'], gates: ['EV-1'] },
        { id: 'FH-2', statement: 'Gate mutates tracked files.', claims: ['CL-2'], gates: ['EV-2'] },
      ],
      gates: [
        {
          id: 'EV-1', title: 'Clean check runs', type: 'ran-it', kind: 'unit', description: 'Run clean check',
          command: `"${process.execPath}" clean-check.mjs`, environment: 'local', independence: 'spec', effects: 'none', authorization: 'local',
          artifact: 'evidence/ev-1.json', phase: 'merge', required: true, claims: ['CL-1'], rejects: ['FH-1'],
        },
        {
          id: 'EV-2', title: 'Dirty check mutates file', type: 'ran-it', kind: 'unit', description: 'Run dirty check',
          command: `"${process.execPath}" dirty-check.mjs`, environment: 'local', independence: 'spec', effects: 'mutates file', authorization: 'local',
          artifact: 'evidence/ev-2.json', phase: 'merge', required: true, claims: ['CL-2'], rejects: ['FH-2'],
        },
      ],
    };

    assert.equal(validatePlan(plan).ok, true);
    const { updatedPlan, results, headCommit } = await runPlanGates(plan, { repoDir: dir, planDir: dir });
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.equal(results[1].dirtiedWorktree, true);
    assert.equal(updatedPlan.gates[0].status, 'passed');
    assert.equal(updatedPlan.gates[0].observedCommit, headCommit);
    assert.equal(updatedPlan.gates[1].status, 'failed');
    assert.ok(existsSync(join(dir, 'evidence/ev-1.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDiffCheck and falsifyCheck verify fail-to-pass, telemetry deltas, and disposable fault injection', async () => {
  const dir = makeTempGitRepo();
  try {
    // Base commit: buggy implementation (fails assertion AND emits extra queries + error log)
    writeFileSync(join(dir, 'app.mjs'), `import { appendFileSync } from 'node:fs';
export function compute(n) {
  const f = process.env.VERIFICATION_TELEMETRY_FILE;
  for (let i = 0; i < 12; i++) if (f) appendFileSync(f, JSON.stringify({ kind: 'db.query', sql: 'SELECT * FROM items WHERE id = ' + i }) + '\\n');
  console.error(JSON.stringify({ level: 'error', msg: 'buggy fallback triggered' }));
  return n + 1; // wrong!
}
`);
    writeFileSync(join(dir, 'check.mjs'), `import assert from 'node:assert/strict';
import { compute } from './app.mjs';
assert.equal(compute(4), 8);
`);
    writeFileSync(join(dir, 'vacuous.mjs'), 'console.log("always passes");\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'buggy base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Head commit: fixed implementation (1 query, 0 error logs, returns n * 2)
    writeFileSync(join(dir, 'app.mjs'), `import { appendFileSync } from 'node:fs';
export function compute(n) {
  const f = process.env.VERIFICATION_TELEMETRY_FILE;
  if (f) appendFileSync(f, JSON.stringify({ kind: 'db.query', sql: 'SELECT * FROM items' }) + '\\n');
  return n * 2;
}
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'fixed head');

    const diff = await runDiffCheck({
      repoDir: dir,
      base: baseSha,
      head: 'HEAD',
      command: process.execPath,
      args: ['check.mjs'],
    });
    assert.equal(diff.classification, 'fail-to-pass');
    assert.equal(diff.deltas.queryCountDelta, -11);
    assert.equal(diff.deltas.errorLogsDelta, -1);

    const falsifiedBase = await falsifyCheck({
      repoDir: dir,
      base: baseSha,
      head: 'HEAD',
      command: process.execPath,
      args: ['check.mjs'],
    });
    assert.equal(falsifiedBase.observed, true);

    // Disposable fault injection leaves main checkout clean
    const faultCmd = `"${process.execPath}" -e "import('node:fs').then(fs => fs.writeFileSync('app.mjs', 'export const compute = () => 0;\\n'))"`;
    const falsifiedFault = await falsifyCheck({
      repoDir: dir,
      head: 'HEAD',
      faultCommand: faultCmd,
      faultDescription: 'Replace compute() with constant 0',
      command: process.execPath,
      args: ['check.mjs'],
    });
    assert.equal(falsifiedFault.observed, true);
    assert.match(readFileSync(join(dir, 'app.mjs'), 'utf8'), /return n \* 2/);

    // Vacuous check is NOT falsified by the fault!
    const vacuous = await falsifyCheck({
      repoDir: dir,
      head: 'HEAD',
      faultCommand: faultCmd,
      command: process.execPath,
      args: ['vacuous.mjs'],
    });
    assert.equal(vacuous.observed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// node --test --test-name-pattern='HTTP span names' test/telemetry-runner.test.mjs
test('HTTP span names redact URL credentials in normal and slow spans', async () => {
  const collector = await createTelemetryCollector();
  try {
    writeFileSync(collector.jsonlPath, JSON.stringify({
      kind: 'http.out', url: 'https://user:privatepass@example.org/api?token=privatevalue', durationMs: 1500,
    }));
    const digest = await collector.finalize();
    assert.equal(digest.spans.names[0], 'http https://[redacted]@example.org/api?token=[redacted]');
    assert.equal(digest.spans.slowSpans[0].name, digest.spans.names[0]);
    assert.doesNotMatch(JSON.stringify(digest), /privatepass|privatevalue/);
  } finally {
    await collector.close();
  }
});
