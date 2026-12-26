import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyWatchToGate,
  formatPgQueryScript,
  generateSigningKeyPair,
  observationGap,
  REHEARSAL_FAILURE_STAGES,
  rehearseSqlMigration,
  runPostDeployWatch,
  validatePlan,
  verifyExecutionReceipt,
} from '../src/index.mjs';

const RM_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

async function startTestServer(handler) {
  const server = createServer(handler);
  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(() => resolveClose()));
  };
  return { baseUrl, close };
}

function makeWatchPlan(commitSha) {
  return {
    version: 2,
    subject: { mode: 'diff-review', base: 'main', head: commitSha, repository: '.' },
    context: { summary: 'Post-deploy watch test plan.' },
    posture: {
      risk: 'medium',
      rationale: 'External endpoint and release health watch.',
      changeTypes: ['routes-api'],
      boundaries: ['http/api'],
      impacts: ['production availability'],
      requiredLayers: ['ran-it', 'watched-it'],
      independence: ['live read-only probe'],
      environments: ['local', 'production'],
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
    },
    claims: [
      {
        id: 'CL-1',
        statement: 'Core unit check passes before merge.',
        phase: 'merge',
        priority: 'must-ship',
        requirements: ['AC-1'],
        failureHypotheses: ['FH-1'],
        gates: ['EV-1'],
      },
      {
        id: 'CL-2',
        statement: 'Released health endpoint serves HTTP 200 cleanly without error logs.',
        phase: 'post-deploy',
        priority: 'important',
        requirements: ['AC-2'],
        failureHypotheses: ['FH-2'],
        gates: ['EV-2'],
      },
    ],
    failureHypotheses: [
      {
        id: 'FH-1',
        origin: 'diff',
        statement: 'Regression breaks core logic.',
        claims: ['CL-1'],
        gates: ['EV-1'],
      },
      {
        id: 'FH-2',
        origin: 'diff',
        statement: 'Production release returns 5xx, wrong build body, slow latency, or error logs.',
        claims: ['CL-2'],
        gates: ['EV-2'],
      },
    ],
    gates: [
      {
        id: 'EV-1',
        title: 'Unit suite passes',
        type: 'ran-it',
        kind: 'unit',
        description: 'Run unit tests',
        command: 'node --test',
        environment: 'Local isolated worktree',
        independence: 'Independent assertions.',
        effects: 'Read-only.',
        authorization: 'Local checks only',
        artifact: 'evidence/ev-1.json',
        phase: 'merge',
        required: true,
        claims: ['CL-1'],
        rejects: ['FH-1'],
        status: 'passed',
        proof: 'Unit tests passed.',
        boundary: 'Unit fixtures only.',
        observedCommit: commitSha,
      },
      {
        id: 'EV-2',
        title: 'Post-deploy health endpoint returns 200 with zero error logs',
        type: 'watched-it',
        kind: 'post-deploy-observation',
        description: 'Read-only GET probe against released /health endpoint.',
        command: 'verification-plan watch --url http://127.0.0.1/health',
        environment: 'Production after release (read-only)',
        independence: 'Live HTTP probe + application log scan.',
        effects: 'Strictly read-only HTTP GET.',
        authorization: 'Release operator',
        artifact: 'evidence/ev-2.json',
        phase: 'post-deploy',
        required: true,
        claims: ['CL-2'],
        rejects: ['FH-2'],
        status: 'pending',
      },
    ],
  };
}

test('runPostDeployWatch passes healthy 200 probe, redacts URL secrets, and emits signed receipt verified by verifyExecutionReceipt', async () => {
  const methods = [];
  const seenAuthHeaders = [];
  const srv = await startTestServer((req, res) => {
    methods.push(req.method);
    if (req.headers.authorization) seenAuthHeaders.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, release: 'rel-2026-01', version: '2.4.0' }));
  });

  const tempDir = mkdtempSync(join(tmpdir(), 'vp-watch-ok-'));
  try {
    const logPath = join(tempDir, 'app.log');
    writeFileSync(
      logPath,
      [
        JSON.stringify({ level: 'info', msg: 'server listening on :8080' }),
        JSON.stringify({ level: 'warn', msg: 'cache cold start' }),
      ].join('\n'),
      'utf8',
    );

    const commitSha = 'abcdef1234567890abcdef1234567890abcdef12';
    const plan = makeWatchPlan(commitSha);
    const gate = plan.gates[1];
    const keys = generateSigningKeyPair();

    const res = await runPostDeployWatch({
      url: `${srv.baseUrl}/health?api_key=superSecretApiKey42&probe=1`,
      expectedStatus: 200,
      expectedBodyIncludes: '"version":"2.4.0"',
      maxLatencyMs: 5000,
      headers: { Authorization: 'Bearer topSecretHeaderToken999' },
      logFile: logPath,
      maxErrorLogs: 0,
      releaseId: 'rel-2026-01',
      commitSha,
      gate,
      plan,
      signingKey: keys.privateKeyPem,
      keyId: 'watch-key-1',
    });

    assert.equal(res.ok, true, JSON.stringify(res.failures));
    assert.deepEqual(methods, ['GET']);
    assert.deepEqual(seenAuthHeaders, ['Bearer topSecretHeaderToken999']);
    assert.equal(res.statusCode, 200);
    assert.ok(res.durationMs >= 0);
    assert.equal(res.errorLogs, 0);
    assert.equal(res.warnLogs, 1);
    assert.deepEqual(res.errorSignatures, []);
    assert.deepEqual(res.failures, []);

    // Credentials never leak into URL, proof, boundary, or executionReceipt
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes('superSecretApiKey42'), false);
    assert.equal(serialized.includes('topSecretHeaderToken999'), false);
    assert.match(res.url, /api_key=\[redacted\]/);

    // Receipt shape & substantive fields
    assert.equal(res.receipt.type, 'watched-it');
    assert.equal(res.receipt.status, 'passed');
    assert.equal(res.receipt.observedCommit, commitSha);
    assert.equal(observationGap(res.receipt), null);
    assert.equal(res.receipt.telemetry.exitCode, 0);
    assert.equal(res.receipt.telemetry.errorLogs, 0);
    assert.equal(res.receipt.telemetry.warnLogs, 1);
    assert.equal(res.receipt.telemetry.metrics.http_status, 200);

    // Cryptographic verification of executionReceipt
    assert.ok(res.executionReceipt);
    assert.equal(res.executionReceipt.signature.algorithm, 'ed25519');
    assert.equal(res.executionReceipt.signature.keyId, 'watch-key-1');
    const verification = verifyExecutionReceipt(res.executionReceipt, {
      plan,
      gate,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(verification.valid, true, JSON.stringify(verification.errors));

    // Attaching receipt to plan passes strict validation
    const { updatedPlan } = applyWatchToGate(plan, 'EV-2', res, { commit: commitSha });
    const check = validatePlan(updatedPlan, { strict: true });
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    assert.equal(check.warnings.length, 0, JSON.stringify(check.warnings));
  } finally {
    await srv.close();
    rmSync(tempDir, RM_OPTS);
  }
});

test('runPostDeployWatch fails on HTTP 500, body mismatch, error-log threshold (with redacted signatures), and latency budget', async () => {
  const srv = await startTestServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (path === '/error') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('internal failure');
      return;
    }
    if (path === '/mismatch') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('version=1.9.0');
      return;
    }
    if (path === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('slow ok');
      }, 140);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('healthy');
  });

  const tempDir = mkdtempSync(join(tmpdir(), 'vp-watch-fail-'));
  try {
    // 1. HTTP 500 failure
    const fail500 = await runPostDeployWatch({ url: `${srv.baseUrl}/error`, expectedStatus: 200 });
    assert.equal(fail500.ok, false);
    assert.equal(fail500.statusCode, 500);
    assert.equal(fail500.receipt.type, 'watched-it');
    assert.equal(fail500.receipt.status, 'failed');
    assert.ok(fail500.failures.some(f => /HTTP status 500/.test(f)));
    assert.equal(fail500.executionReceipt, null);

    // 2. Body mismatch failure
    const failBody = await runPostDeployWatch({
      url: `${srv.baseUrl}/mismatch`,
      expectedStatus: 200,
      expectedBodyIncludes: 'version=2.0.0',
    });
    assert.equal(failBody.ok, false);
    assert.equal(failBody.statusCode, 200);
    assert.equal(failBody.receipt.status, 'failed');
    assert.ok(failBody.failures.some(f => /did not include expected text/.test(f)));

    // 3. Error-log file failure with deduplicated signatures + secret redaction
    const logPath = join(tempDir, 'prod.log');
    writeFileSync(
      logPath,
      [
        JSON.stringify({ level: 'info', msg: 'request ok' }),
        JSON.stringify({ level: 'error', msg: 'DB query failed for invoice 101 via postgres://app:myLogSecret77@db.internal:5432/prod' }),
        JSON.stringify({ level: 'error', msg: 'DB query failed for invoice 202 via postgres://app:myLogSecret77@db.internal:5432/prod' }),
        'ERROR upstream rejected Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk12345',
      ].join('\n'),
      'utf8',
    );
    const failLogs = await runPostDeployWatch({
      url: `${srv.baseUrl}/health`,
      expectedStatus: 200,
      logFile: logPath,
      maxErrorLogs: 0,
    });
    assert.equal(failLogs.ok, false);
    assert.equal(failLogs.statusCode, 200);
    assert.equal(failLogs.errorLogs, 3);
    assert.equal(failLogs.errorSignatures.length, 2);
    assert.equal(failLogs.errorSignatures[0].count, 2);
    assert.equal(failLogs.receipt.status, 'failed');
    assert.ok(failLogs.failures.some(f => /3 error log/.test(f)));
    const logSerialized = JSON.stringify(failLogs);
    assert.equal(logSerialized.includes('myLogSecret77'), false);
    assert.equal(logSerialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);

    // 4. Latency budget failure
    const failSlow = await runPostDeployWatch({
      url: `${srv.baseUrl}/slow`,
      expectedStatus: 200,
      maxLatencyMs: 40,
      timeoutMs: 5000,
    });
    assert.equal(failSlow.ok, false);
    assert.equal(failSlow.statusCode, 200);
    assert.ok(failSlow.durationMs >= 40, `expected durationMs >= 40, got ${failSlow.durationMs}`);
    assert.equal(failSlow.receipt.status, 'failed');
    assert.ok(failSlow.failures.some(f => /exceeded maxLatencyMs/.test(f)));
  } finally {
    await srv.close();
    rmSync(tempDir, RM_OPTS);
  }
});

test('rehearseSqlMigration({ engine: "postgres" }) fails closed with blocked postgres-unavailable without leaking secrets', async () => {
  assert.ok(REHEARSAL_FAILURE_STAGES.includes('postgres-unavailable'));

  // 1. Missing environment variable -> graceful blocked fallback
  const unsetVar = 'VP_REHEARSE_TEST_UNSET_DATABASE_URL';
  delete process.env[unsetVar];
  const missingEnv = await rehearseSqlMigration({
    engine: 'postgres',
    connectionUrlEnv: unsetVar,
    schemaSql: 'CREATE TABLE items (id TEXT PRIMARY KEY);',
    migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;',
  });
  assert.equal(missingEnv.ok, false);
  assert.equal(missingEnv.engine, 'postgres');
  assert.equal(missingEnv.stageFailed, 'postgres-unavailable');
  assert.equal(missingEnv.receipt.type, 'rehearsed-it');
  assert.equal(missingEnv.receipt.status, 'blocked');
  assert.match(missingEnv.error, new RegExp(unsetVar));

  // 2. Rejects raw connection string passed as connectionUrlEnv or connectionUrl without echoing secret
  const rawInEnvName = await rehearseSqlMigration({
    engine: 'postgres',
    connectionUrlEnv: 'postgres://admin:superSecretPg99@127.0.0.1:5432/prod',
    migrationSql: 'SELECT 1;',
  });
  assert.equal(rawInEnvName.ok, false);
  assert.equal(rawInEnvName.stageFailed, 'postgres-unavailable');
  assert.equal(rawInEnvName.receipt.status, 'blocked');
  assert.equal(JSON.stringify(rawInEnvName).includes('superSecretPg99'), false);

  const rawConnProp = await rehearseSqlMigration({
    engine: 'postgres',
    connectionUrl: 'postgres://admin:superSecretPg88@127.0.0.1:5432/prod',
    migrationSql: 'SELECT 1;',
  });
  assert.equal(rawConnProp.ok, false);
  assert.equal(rawConnProp.stageFailed, 'postgres-unavailable');
  assert.equal(rawConnProp.receipt.status, 'blocked');
  assert.equal(JSON.stringify(rawConnProp).includes('superSecretPg88'), false);

  // 3. Missing psql on PATH even when env var is set -> graceful blocked fallback, zero secret leak
  const emptyBinDir = mkdtempSync(join(tmpdir(), 'vp-no-psql-'));
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  const testEnvVar = 'VP_REHEARSE_TEST_PG_URL';
  process.env[testEnvVar] = 'postgres://rehearse_user:neverLeakThisPgPass@127.0.0.1:5432/rehearse_db';
  process.env.PATH = emptyBinDir;
  if (prevPathWin !== undefined) process.env.Path = emptyBinDir;
  try {
    const noPsql = await rehearseSqlMigration({
      engine: 'postgres',
      connectionUrlEnv: testEnvVar,
      schemaSql: 'CREATE TABLE items (id TEXT PRIMARY KEY);',
      migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;',
    });
    assert.equal(noPsql.ok, false);
    assert.equal(noPsql.stageFailed, 'postgres-unavailable');
    assert.equal(noPsql.receipt.status, 'blocked');
    assert.match(noPsql.error, /psql/i);
    assert.equal(JSON.stringify(noPsql).includes('neverLeakThisPgPass'), false);
  } finally {
    process.env.PATH = prevPath;
    if (prevPathWin !== undefined) process.env.Path = prevPathWin;
    delete process.env[testEnvVar];
    rmSync(emptyBinDir, RM_OPTS);
  }

  // 4. Malformed percent-encoding in URL does not throw uncaught URIError and never leaks secret
  const badPctVar = 'VP_REHEARSE_TEST_BAD_PCT_PG_URL';
  process.env[badPctVar] = 'postgres://user:pass%zzSecret@127.0.0.1:5432/rehearse_db';
  try {
    const badPct = await rehearseSqlMigration({
      engine: 'postgres',
      connectionUrlEnv: badPctVar,
      migrationSql: 'SELECT 1;',
    });
    assert.equal(badPct.ok, false);
    assert.equal(badPct.engine, 'postgres');
    assert.equal(badPct.stageFailed, 'postgres-unavailable');
    assert.equal(badPct.receipt.status, 'blocked');
    assert.equal(JSON.stringify(badPct).includes('pass%zzSecret'), false);
  } finally {
    delete process.env[badPctVar];
  }

  // 5. Trailing SQL `--` line comments never swallow the statement terminator before ROLLBACK
  const pgScript = formatPgQueryScript('vp_rehearsal_abc123', 'SELECT id FROM items -- trailing line comment');
  assert.equal(
    pgScript,
    'BEGIN;\nSET LOCAL search_path TO "vp_rehearsal_abc123";\nSELECT id FROM items -- trailing line comment\n;\nROLLBACK;\n',
  );
});

// node --test --test-name-pattern='watch rejects' test/watch-postgres.test.mjs
test('watch rejects a deploy rehearsal before probing or attaching evidence', async () => {
  const plan = makeWatchPlan('a'.repeat(40));
  const gate = plan.gates[1];
  gate.phase = 'deploy';
  gate.type = 'rehearsed-it';
  await assert.rejects(runPostDeployWatch({
    url: 'http://127.0.0.1:1/health', plan, gate: gate.id,
  }), /post-deploy watched-it/);
  assert.throws(() => applyWatchToGate(plan, gate.id, {
    receipt: { type: 'watched-it', status: 'passed' },
  }), /post-deploy watched-it/);
});
