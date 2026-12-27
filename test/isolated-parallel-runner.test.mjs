import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  decideDeploySafety,
  generateSigningKeyPair,
  handleMcpRequest,
  runPlanGates,
  validatePlan,
  verifyExecutionReceipt,
} from '../src/index.mjs';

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

function runCliAsync(args, { cwd = repoRoot, env = process.env, timeout = 60_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      rejectRun(new Error(`CLI timed out after ${timeout}ms`));
    }, timeout);
    timer.unref();
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', err => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', status => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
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

function countWorktrees(repoDir) {
  const out = git(repoDir, ['worktree', 'list', '--porcelain']);
  return out.split(/\r?\n/).filter(line => line.startsWith('worktree ')).length;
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

function buildPlan({ baseSha, headSha, gates }) {
  const claims = gates.map((g, idx) => ({
    id: `CL-${idx + 1}`,
    statement: `Gate ${g.id} verifies committed behavior cleanly.`,
    phase: g.phase || 'merge',
    priority: g.priority || 'must-ship',
    requirements: [`AC-${idx + 1}`],
    failureHypotheses: [`FH-${idx + 1}`],
    gates: [g.id],
  }));
  const failureHypotheses = gates.map((g, idx) => ({
    id: `FH-${idx + 1}`,
    origin: 'diff',
    statement: `Committed behavior checked by ${g.id} regresses.`,
    claims: [`CL-${idx + 1}`],
    gates: [g.id],
  }));
  const normalizedGates = gates.map((g, idx) => ({
    id: g.id,
    title: g.title || `Check ${g.id}`,
    type: g.type || 'compared-it',
    kind: g.kind || 'focused-check',
    description: g.description || `Run ${g.id} in isolated checkout.`,
    command: g.command,
    environment: 'Local isolated detached Git worktree',
    independence: 'Independent hand-worked expected output.',
    effects: 'Read-only check; no tracked files modified.',
    authorization: 'Local checks only',
    artifact: g.artifact || `evidence/${g.id.toLowerCase()}.json`,
    phase: g.phase || 'merge',
    required: g.required !== undefined ? g.required : true,
    scopePaths: g.scopePaths || ['src/'],
    claims: [`CL-${idx + 1}`],
    rejects: [`FH-${idx + 1}`],
  }));
  const plan = {
    version: 2,
    subject: {
      mode: 'diff-review',
      ...(baseSha ? { base: baseSha } : {}),
      ...(headSha ? { head: headSha } : {}),
      repository: '.',
    },
    context: { summary: 'Isolated parallel runner verification fixture.' },
    posture: {
      risk: 'medium',
      rationale: 'Tests clean-slate isolated and parallel local gate execution.',
      changeTypes: ['core-logic'],
      boundaries: ['isolated checkout'],
      impacts: ['local verification'],
      requiredLayers: [...new Set(normalizedGates.map(g => g.type))],
      independence: ['hand-worked expectations'],
      environments: ['isolated detached Git worktree'],
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
    },
    claims,
    failureHypotheses,
    gates: normalizedGates,
  };
  assert.equal(validatePlan(plan).ok, true, `Fixture plan invalid: ${JSON.stringify(validatePlan(plan).problems)}`);
  return plan;
}

test('runPlanGates({ isolated: true }) rejects passes faked by untracked or dirty local files and catches tracked mutations inside isolated worktrees', async () => {
  const repoDir = makeTempGitRepo('vp-iso-untracked-');
  const workDir = mkdtempSync(join(tmpdir(), 'vp-iso-work-'));
  try {
    writeRel(repoDir, 'tracked.txt', 'committed-original\n');
    writeRel(repoDir, 'src/math.mjs', 'export const doubleVal = n => n + 1;\n');
    writeRel(
      repoDir,
      'test/needs-untracked.mjs',
      `import assert from 'node:assert/strict';
import { secretHelper } from '../src/local-only-helper.mjs';
assert.equal(secretHelper(), 42);
console.log('helper present');
`,
    );
    writeRel(
      repoDir,
      'test/check-math.mjs',
      `import assert from 'node:assert/strict';
import { doubleVal } from '../src/math.mjs';
assert.equal(doubleVal(5), 10);
`,
    );
    writeRel(
      repoDir,
      'test/dirty-tracked.mjs',
      `import { writeFileSync } from 'node:fs';
writeFileSync('tracked.txt', 'mutated-by-gate\\n', 'utf8');
console.log('mutated tracked file');
`,
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial committed state missing helper and with buggy math']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Create an untracked local file AND an uncommitted fix in the live checkout!
    writeRel(repoDir, 'src/local-only-helper.mjs', 'export const secretHelper = () => 42;\n');
    writeRel(repoDir, 'src/math.mjs', 'export const doubleVal = n => n * 2;\n');

    const plan = buildPlan({
      headSha,
      gates: [
        {
          id: 'EV-1',
          title: 'Requires committed helper file',
          command: `"${process.execPath}" test/needs-untracked.mjs`,
          scopePaths: ['src/'],
        },
        {
          id: 'EV-2',
          title: 'Requires committed math fix',
          command: `"${process.execPath}" test/check-math.mjs`,
          scopePaths: ['src/math.mjs'],
        },
        {
          id: 'EV-3',
          title: 'Rejects gate that dirties tracked file in isolated worktree',
          command: `"${process.execPath}" test/dirty-tracked.mjs`,
          scopePaths: ['tracked.txt'],
        },
      ],
    });

    // Non-isolated mode is fooled by the untracked helper and uncommitted dirty edit in repoDir.
    const liveRun = await runPlanGates(plan, {
      repoDir,
      planDir: workDir,
      gateIds: ['EV-1', 'EV-2'],
      isolated: false,
    });
    assert.equal(liveRun.results[0].ok, true, 'live checkout passes when untracked file exists locally');
    assert.equal(liveRun.results[1].ok, true, 'live checkout passes when uncommitted edit exists locally');

    // Isolated mode runs against a clean detached worktree of HEAD: BOTH EV-1 and EV-2 MUST FAIL,
    // and EV-3 MUST FAIL because it dirties tracked.txt inside its isolated worktree!
    const receiptsDir = join(workDir, 'receipts');
    const isoRun = await runPlanGates(plan, {
      repoDir,
      planDir: workDir,
      isolated: true,
      concurrency: 3,
      receiptsDir,
    });

    assert.deepEqual(isoRun.results.map(r => r.id), ['EV-1', 'EV-2', 'EV-3']);
    assert.equal(isoRun.results[0].ok, false, 'isolated run must catch missing untracked helper file');
    assert.equal(isoRun.results[0].isolated, true);
    assert.equal(isoRun.results[1].ok, false, 'isolated run must ignore uncommitted local fix');
    assert.equal(isoRun.results[2].ok, false, 'isolated run must reject pass when gate dirties tracked file');
    assert.equal(isoRun.results[2].dirtiedWorktree, true);

    assert.equal(isoRun.updatedPlan.gates[0].status, 'failed');
    assert.equal(isoRun.updatedPlan.gates[1].status, 'failed');
    assert.equal(isoRun.updatedPlan.gates[2].status, 'failed');

    // EV-1 & EV-2 ran in clean worktrees (dirtyBefore=false, dirtyAfter=false); EV-3 dirtied its worktree.
    assert.equal(isoRun.receipts[0].repo.dirtyBefore, false);
    assert.equal(isoRun.receipts[0].repo.dirtyAfter, false);
    assert.equal(isoRun.receipts[2].repo.dirtyBefore, false);
    assert.equal(isoRun.receipts[2].repo.dirtyAfter, true);

    // Live checkout tracked.txt was NOT modified by EV-3 because EV-3 ran in an isolated worktree.
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'committed-original\n');

    // Zero leaked worktrees.
    assert.equal(countWorktrees(repoDir), 1);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('runPlanGates({ isolated: true, concurrency: 3 }) runs 3 gates in parallel with deterministic ordering, zero worktree leaks, and signed receipts passing decideDeploySafety (SAFE)', async () => {
  const repoDir = makeTempGitRepo('vp-iso-par-');
  const workDir = mkdtempSync(join(tmpdir(), 'vp-iso-par-work-'));
  try {
    // Base commit: 3 buggy modules so falsifyBase observes real fail-to-pass on every gate.
    writeRel(repoDir, 'src/a.mjs', 'export const calcA = x => x - 1;\n');
    writeRel(repoDir, 'src/b.mjs', 'export const calcB = x => x - 2;\n');
    writeRel(repoDir, 'src/c.mjs', 'export const calcC = x => x - 3;\n');

    const makeTimedCheck = (id, modulePath, fnName, expected, delayMs) => `import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ${fnName} } from '${modulePath}';
const startMs = Date.now();
// Wait for the other gates even when preparing their worktrees is slow.
// Replays reuse these markers so they can run independently.
const ready = gate => join(${JSON.stringify(workDir)}, gate + '.ready');
writeFileSync(ready('${id}'), '');
while (!['EV-1', 'EV-2', 'EV-3'].every(gate => existsSync(ready(gate)))) {
  if (Date.now() - startMs > 15000) throw new Error('Parallel gates did not start together');
  await new Promise(resolve => setTimeout(resolve, 20));
}
await new Promise(r => setTimeout(r, ${delayMs}));
assert.equal(${fnName}(10), ${expected});
const endMs = Date.now();
console.log(JSON.stringify({ gate: '${id}', cwd: realpathSync(process.cwd()), startMs, endMs }));
`;

    // Deliberately make EV-1 slowest and EV-3 fastest so completion order is reversed (EV-3, EV-2, EV-1).
    writeRel(repoDir, 'test/check-a.mjs', makeTimedCheck('EV-1', '../src/a.mjs', 'calcA', 11, 220));
    writeRel(repoDir, 'test/check-b.mjs', makeTimedCheck('EV-2', '../src/b.mjs', 'calcB', 12, 140));
    writeRel(repoDir, 'test/check-c.mjs', makeTimedCheck('EV-3', '../src/c.mjs', 'calcC', 13, 60));

    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base buggy modules']);
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Head commit: fix all 3 modules.
    writeRel(repoDir, 'src/a.mjs', 'export const calcA = x => x + 1;\n');
    writeRel(repoDir, 'src/b.mjs', 'export const calcB = x => x + 2;\n');
    writeRel(repoDir, 'src/c.mjs', 'export const calcC = x => x + 3;\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix modules a, b, and c']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Leave an untracked scratch file in live repoDir to confirm isolated worktrees stay clean.
    writeRel(repoDir, 'scratch-untracked.tmp', 'ignore me\n');

    const plan = buildPlan({
      baseSha,
      headSha,
      gates: [
        { id: 'EV-1', title: 'Check module A', command: `"${process.execPath}" test/check-a.mjs`, scopePaths: ['src/a.mjs'] },
        { id: 'EV-2', title: 'Check module B', command: `"${process.execPath}" test/check-b.mjs`, scopePaths: ['src/b.mjs'] },
        { id: 'EV-3', title: 'Check module C', command: `"${process.execPath}" test/check-c.mjs`, scopePaths: ['src/c.mjs'] },
      ],
    });

    const { publicKeyPem, privateKeyPem } = generateSigningKeyPair();
    const receiptsDir = join(workDir, 'receipts');

    const { updatedPlan, results, headCommit, receipts } = await runPlanGates(plan, {
      repoDir,
      planDir: repoDir,
      isolated: true,
      concurrency: 3,
      receiptsDir,
      signingKey: privateKeyPem,
      keyId: 'local-harness-ed25519',
      baseSha,
      falsifyBase: baseSha,
    });

    assert.equal(headCommit, headSha);
    assert.deepEqual(results.map(r => r.id), ['EV-1', 'EV-2', 'EV-3']);
    assert.deepEqual(receipts.map(r => r.gateId), ['EV-1', 'EV-2', 'EV-3']);
    assert.deepEqual(updatedPlan.gates.map(g => g.id), ['EV-1', 'EV-2', 'EV-3']);
    assert.ok(results.every(r => r.ok && r.isolated === true && r.dirtiedWorktree === false));
    assert.ok(updatedPlan.gates.every(g => g.status === 'passed' && g.observedCommit === headSha && g.falsified?.observed === true));

    // Verify zero worktree leaks immediately after completion.
    assert.equal(countWorktrees(repoDir), 1);

    // Parse per-gate artifacts to verify 3 distinct detached worktree dirs and genuine parallel overlap.
    const realRepoDir = realpathSync(repoDir);
    const timings = results.map(r => {
      const artifact = JSON.parse(readFileSync(join(repoDir, 'evidence', `${r.id.toLowerCase()}.json`), 'utf8'));
      assert.equal(artifact.isolated, true);
      assert.equal(artifact.dirtyBefore, false);
      assert.equal(artifact.dirtyAfter, false);
      return JSON.parse(artifact.stdout.trim());
    });

    const cwds = new Set(timings.map(t => t.cwd));
    assert.equal(cwds.size, 3, 'each parallel gate must run in its own unique worktree directory');
    assert.equal(cwds.has(realRepoDir), false, 'isolated gates must not run inside the live checkout directory');

    const hasOverlap = timings.some((a, i) => timings.some((b, j) => i < j && Math.max(a.startMs, b.startMs) < Math.min(a.endMs, b.endMs)));
    assert.equal(hasOverlap, true, `expected overlapping execution intervals for concurrency=3, got: ${JSON.stringify(timings)}`);

    // Verify every signed receipt cryptographically and structurally.
    for (const [idx, receipt] of receipts.entries()) {
      assert.equal(receipt.repo.dirtyBefore, false);
      assert.equal(receipt.repo.dirtyAfter, false);
      assert.equal(receipt.falsification?.observed, true);
      assert.equal(receipt.signature?.algorithm, 'ed25519');
      assert.equal(receipt.signature?.keyId, 'local-harness-ed25519');
      const v = verifyExecutionReceipt(receipt, {
        plan,
        gate: plan.gates[idx],
        artifactBaseDir: repoDir,
        publicKey: publicKeyPem,
        requireSignature: true,
      });
      assert.equal(v.valid, true, `Receipt ${receipt.gateId} verification failed: ${v.errors.join('; ')}`);
    }

    // End-to-end deploy-safety decision MUST return SAFE!
    const verdict = decideDeploySafety({
      plan,
      receipts,
      repoDir,
      base: baseSha,
      head: 'HEAD',
      artifactBaseDir: repoDir,
      publicKey: publicKeyPem,
      requireSignature: true,
      requireFalsifiedMustShip: true,
      requireDeployRehearsal: false,
    });
    assert.equal(verdict.verdict, 'SAFE', `Expected SAFE verdict, blockers: ${JSON.stringify(verdict.blockers)}`);
    assert.equal(verdict.safeToMerge, true);
    assert.equal(verdict.safeToDeploy, true);
    assert.equal(verdict.evidenceSummary.verifiedReceipts, 3);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI run --isolated --concurrency 2 --ref, CLI watch, CLI rehearse flags, and MCP vp_run work end-to-end with pure JSON-RPC stdout', async () => {
  const repoDir = makeTempGitRepo('vp-cli-iso-');
  const workDir = mkdtempSync(join(tmpdir(), 'vp-cli-iso-work-'));
  let watchServer = null;
  try {
    writeRel(repoDir, 'src/one.mjs', 'export const one = () => 0;\n');
    writeRel(repoDir, 'src/two.mjs', 'export const two = () => 0;\n');
    writeRel(
      repoDir,
      'test/one.mjs',
      "import assert from 'node:assert/strict'; import { one } from '../src/one.mjs'; assert.equal(one(), 1); console.log('one ok');\n",
    );
    writeRel(
      repoDir,
      'test/two.mjs',
      "import assert from 'node:assert/strict'; import { two } from '../src/two.mjs'; assert.equal(two(), 2); console.log('two ok');\n",
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base buggy one and two']);
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

    writeRel(repoDir, 'src/one.mjs', 'export const one = () => 1;\n');
    writeRel(repoDir, 'src/two.mjs', 'export const two = () => 2;\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix one and two']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    const plan = buildPlan({
      baseSha,
      headSha,
      gates: [
        { id: 'EV-1', title: 'Verify one()', command: `"${process.execPath}" test/one.mjs`, scopePaths: ['src/one.mjs'] },
        { id: 'EV-2', title: 'Verify two()', command: `"${process.execPath}" test/two.mjs`, scopePaths: ['src/two.mjs'] },
        {
          id: 'EV-3',
          title: 'Watch health endpoint post-deploy',
          type: 'watched-it',
          kind: 'post-deploy-watch',
          command: 'verification-plan watch --url http://127.0.0.1/health',
          phase: 'post-deploy',
          priority: 'important',
          required: true,
          scopePaths: ['src/'],
        },
      ],
    });
    const planPath = join(repoDir, 'evidence-plan.json');
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

    // 1. Keygen
    const keysDir = join(workDir, 'keys');
    const keygen = runCli(['keygen', '--out-dir', keysDir, '--json']);
    assert.equal(keygen.status, 0, keygen.stderr);
    const { privateKeyPath, publicKeyPath } = JSON.parse(keygen.stdout);

    // 2. CLI run --isolated --concurrency 2 --receipts-dir --sign-key --write
    const cliReceiptsDir = join(workDir, 'cli-receipts');
    const cliRun = runCli([
      'run', planPath,
      '--repo', repoDir,
      '--phase', 'merge',
      '--isolated',
      '--concurrency', '2',
      '--receipts-dir', cliReceiptsDir,
      '--sign-key', privateKeyPath,
      '--key-id', 'cli-key-1',
      '--base', baseSha,
      '--falsify-base', baseSha,
      '--write',
      '--json',
    ]);
    assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
    const cliRunJson = JSON.parse(cliRun.stdout);
    assert.equal(cliRunJson.allPassed, true);
    assert.equal(cliRunJson.headCommit, headSha);
    assert.deepEqual(cliRunJson.results.map(r => r.id), ['EV-1', 'EV-2']);
    assert.equal(cliRunJson.receipts.length, 2);
    assert.equal(countWorktrees(repoDir), 1);

    // Verdict on CLI-produced isolated receipts -> SAFE!
    const verdictRes = runCli([
      'verdict', planPath,
      '--receipts', cliReceiptsDir,
      '--repo', repoDir,
      '--base', baseSha,
      '--head', 'HEAD',
      '--public-key', publicKeyPath,
      '--require-signature',
      '--no-deploy-required',
      '--json',
    ]);
    assert.equal(verdictRes.status, 0, verdictRes.stderr || verdictRes.stdout);
    assert.equal(JSON.parse(verdictRes.stdout).verdict, 'SAFE');

    // 3. CLI run --isolated --ref <baseSha> runs against the buggy base commit and fails
    const baseRefRun = runCli([
      'run', planPath,
      '--repo', repoDir,
      '--phase', 'merge',
      '--isolated',
      '--concurrency', '2',
      '--ref', baseSha,
      '--no-artifacts',
      '--json',
    ]);
    assert.equal(baseRefRun.status, 1);
    const baseRefJson = JSON.parse(baseRefRun.stdout);
    assert.equal(baseRefJson.allPassed, false);
    assert.equal(baseRefJson.headCommit, baseSha);
    assert.equal(countWorktrees(repoDir), 1);

    // 4. CLI flag validation errors (including secret-safe --hmac-env and --connection-url-env)
    assert.equal(runCli(['run', planPath, '--concurrency', '0']).status, 2);
    assert.equal(runCli(['run', planPath, '--ref', 'HEAD']).status, 2);
    assert.equal(runCli(['rehearse', '--migration', 'examples/fault-bank/sql/001-add-export-jobs.sql', '--engine', 'mysql']).status, 2);
    const rawDbUrlReject = runCli([
      'rehearse',
      '--migration', 'examples/fault-bank/sql/001-add-export-jobs.sql',
      '--engine', 'postgres',
      '--connection-url-env', 'postgres://user:supersecret@localhost/db',
    ]);
    assert.equal(rawDbUrlReject.status, 2);
    assert.doesNotMatch(rawDbUrlReject.stderr, /supersecret/);

    const rawHmacSecret = 'raw-hmac:leaked-secret-value-999';
    for (const badHmacArgs of [
      ['run', planPath, '--repo', repoDir, '--hmac-env', rawHmacSecret],
      ['watch', '--url', 'http://127.0.0.1/health', '--plan', planPath, '--gate', 'EV-3', '--hmac-env', rawHmacSecret],
      ['verdict', planPath, '--receipts', cliReceiptsDir, '--hmac-env', rawHmacSecret],
    ]) {
      const res = runCli(badHmacArgs);
      assert.equal(res.status, 2, `Expected exit 2 for ${badHmacArgs[0]} with raw --hmac-env`);
      assert.doesNotMatch(res.stderr, /leaked-secret-value-999/, `${badHmacArgs[0]} must never echo raw --hmac-env value`);
    }

    assert.equal(runCli(['watch', '--url', 'http://127.0.0.1/health', '--expected-status', '999']).status, 2);
    assert.equal(runCli(['watch', '--url', 'http://127.0.0.1/health', '--timeout', '0']).status, 2);
    assert.equal(runCli(['watch', '--url', 'http://127.0.0.1/health', '--plan', planPath]).status, 2);

    // 5. CLI watch against an ephemeral loopback HTTP server + signed receipt + plan write
    let respondStatus = 200;
    let respondBody = '{"status":"ok","service":"billing"}';
    watchServer = createServer((req, res) => {
      res.writeHead(respondStatus, { 'content-type': 'application/json' });
      res.end(respondBody);
    });
    await new Promise(resolveListen => watchServer.listen(0, '127.0.0.1', resolveListen));
    const { port } = watchServer.address();
    const watchUrl = `http://127.0.0.1:${port}/health`;

    const cleanLogPath = join(workDir, 'app-clean.log');
    writeFileSync(cleanLogPath, '{"level":"info","msg":"ready"}\n', 'utf8');
    const watchReceiptOut = join(workDir, 'ev-3.watch.receipt.json');

    const watchOk = await runCliAsync([
      'watch',
      '--url', watchUrl,
      '--expected-status', '200',
      '--body-includes', '"status":"ok"',
      '--max-ms', '5000',
      '--log-file', cleanLogPath,
      '--max-errors', '0',
      '--release-id', 'rel-2026-12',
      '--commit', headSha,
      '--plan', planPath,
      '--gate', 'EV-3',
      '--write',
      '--receipt-out', watchReceiptOut,
      '--sign-key', privateKeyPath,
      '--key-id', 'watch-key-1',
      '--json',
    ]);
    assert.equal(watchOk.status, 0, watchOk.stderr || watchOk.stdout);
    const watchJson = JSON.parse(watchOk.stdout);
    assert.equal(watchJson.ok, true);
    assert.equal(watchJson.statusCode, 200);
    assert.equal(existsSync(watchReceiptOut), true);

    const savedWatchReceipt = JSON.parse(readFileSync(watchReceiptOut, 'utf8'));
    const pubKeyPem = readFileSync(publicKeyPath, 'utf8');
    const verifyWatch = verifyExecutionReceipt(savedWatchReceipt, {
      plan,
      gate: plan.gates.find(g => g.id === 'EV-3'),
      publicKey: pubKeyPem,
      requireSignature: true,
    });
    assert.equal(verifyWatch.valid, true, `Watch receipt verification failed: ${verifyWatch.errors.join('; ')}`);

    const updatedPlanAfterWatch = JSON.parse(readFileSync(planPath, 'utf8'));
    assert.equal(updatedPlanAfterWatch.gates.find(g => g.id === 'EV-3').status, 'passed');

    respondStatus = 500;
    respondBody = '{"status":"degraded"}';
    const watchFail = await runCliAsync(['watch', '--url', watchUrl, '--expected-status', '200', '--json']);
    assert.equal(watchFail.status, 1);
    assert.equal(JSON.parse(watchFail.stdout).ok, false);

    // 6. MCP vp_run end-to-end over real stdio child process (pure JSON-RPC stdout)
    const mcpPlanPath = join(workDir, 'mcp-plan.json');
    writeFileSync(mcpPlanPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    const mcpReceiptsDir = join(workDir, 'mcp-receipts');

    const mcpInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'vp_run',
          arguments: {
            planPath: mcpPlanPath,
            repoDir,
            phase: 'merge',
            isolated: true,
            concurrency: 2,
            receiptsDir: mcpReceiptsDir,
            signingKeyPath: privateKeyPath,
            keyId: 'mcp-key-1',
            baseSha,
            falsifyBase: baseSha,
            writePlan: true,
          },
        },
      }),
    ].join('\n') + '\n';

    const mcpProc = runCli(['mcp'], { input: mcpInput, timeout: 60_000 });
    assert.equal(mcpProc.status, 0, mcpProc.stderr);
    const outLines = mcpProc.stdout.trim().split(/\r?\n/);
    assert.equal(outLines.length, 2, `Expected exactly 2 pure JSON-RPC lines on stdout, got:\n${mcpProc.stdout}`);
    const [initReply, runReply] = outLines.map(line => JSON.parse(line));
    assert.equal(initReply.id, 1);
    assert.equal(runReply.id, 2);
    assert.equal(runReply.result.isError, false, runReply.result.content[0].text);

    const mcpRunData = JSON.parse(runReply.result.content[0].text);
    assert.equal(mcpRunData.allPassed, true);
    assert.equal(mcpRunData.headCommit, headSha);
    assert.deepEqual(mcpRunData.results.map(r => r.id), ['EV-1', 'EV-2']);
    assert.equal(mcpRunData.receipts.length, 2);
    assert.equal(mcpRunData.wrotePlanPath, mcpPlanPath);
    assert.equal(countWorktrees(repoDir), 1);

    const persistedMcpPlan = JSON.parse(readFileSync(mcpPlanPath, 'utf8'));
    assert.equal(persistedMcpPlan.gates.find(g => g.id === 'EV-1').status, 'passed');
    assert.equal(persistedMcpPlan.gates.find(g => g.id === 'EV-2').status, 'passed');

    for (const [idx, receipt] of mcpRunData.receipts.entries()) {
      const vr = verifyExecutionReceipt(receipt, {
        plan,
        gate: plan.gates[idx],
        artifactBaseDir: workDir,
        publicKey: pubKeyPem,
        requireSignature: true,
      });
      assert.equal(vr.valid, true, `MCP receipt ${receipt.gateId} failed verification: ${vr.errors.join('; ')}`);
    }

    // 7. MCP vp_run error validation via handleMcpRequest
    const badConcurrency = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'vp_run', arguments: { plan, repoDir, concurrency: 0 } },
    });
    assert.equal(badConcurrency.result.isError, true);

    const badWritePlan = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'vp_run', arguments: { plan, repoDir, writePlan: true } },
    });
    assert.equal(badWritePlan.result.isError, true);

    const badRef = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'vp_run', arguments: { plan, repoDir, ref: 'HEAD' } },
    });
    assert.equal(badRef.result.isError, true);

    const badMcpRunHmac = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'vp_run', arguments: { plan, repoDir, hmacEnvVar: rawHmacSecret } },
    });
    assert.equal(badMcpRunHmac.result.isError, true);
    assert.doesNotMatch(badMcpRunHmac.result.content[0].text, /leaked-secret-value-999/);

    const badMcpVerdictHmac = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'vp_deploy_verdict', arguments: { plan, receipts: [], hmacEnvVar: rawHmacSecret } },
    });
    assert.equal(badMcpVerdictHmac.result.isError, true);
    assert.doesNotMatch(badMcpVerdictHmac.result.content[0].text, /leaked-secret-value-999/);
  } finally {
    if (watchServer) {
      watchServer.closeAllConnections?.();
      await new Promise(resolveClose => watchServer.close(() => resolveClose()));
    }
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('falsifyBase forwards autoProbe, proxy, blockEgress, and allowHosts through falsifyCheck and canonicalizes symlinked repoDir locks', async () => {
  const repoDir = makeTempGitRepo('vp-falsify-fwd-');
  const workDir = mkdtempSync(join(tmpdir(), 'vp-falsify-fwd-work-'));
  try {
    // Base commit: both checks exit 0, but EV-1 emits swallowed console.error (caught only by autoProbe)
    // and EV-2 makes a swallowed outbound fetch (caught only by proxy + blockEgress).
    writeRel(
      repoDir,
      'src/swallow-err.mjs',
      'export function runJob() { console.error("swallowed legacy error"); return "ok"; }\n',
    );
    writeRel(
      repoDir,
      'src/stray-egress.mjs',
      `export async function syncData() {
  try { await fetch('http://blocked.egress.example/leak'); } catch {}
  return 'ok';
}
`,
    );
    writeRel(
      repoDir,
      'test/check-err.mjs',
      "import assert from 'node:assert/strict'; import { runJob } from '../src/swallow-err.mjs'; assert.equal(runJob(), 'ok');\n",
    );
    writeRel(
      repoDir,
      'test/check-egress.mjs',
      "import assert from 'node:assert/strict'; import { syncData } from '../src/stray-egress.mjs'; assert.equal(await syncData(), 'ok');\n",
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'base with swallowed console.error and stray egress']);
    const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Head commit: removes both swallowed error and stray egress.
    writeRel(repoDir, 'src/swallow-err.mjs', 'export function runJob() { return "ok"; }\n');
    writeRel(repoDir, 'src/stray-egress.mjs', 'export async function syncData() { return "ok"; }\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix swallowed error and remove stray egress']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);

    const plan = buildPlan({
      baseSha,
      headSha,
      gates: [
        { id: 'EV-1', title: 'No swallowed error logs', command: `"${process.execPath}" test/check-err.mjs`, scopePaths: ['src/swallow-err.mjs'] },
        { id: 'EV-2', title: 'No stray outbound egress', command: `"${process.execPath}" test/check-egress.mjs`, scopePaths: ['src/stray-egress.mjs'] },
      ],
    });

    const receiptsDir = join(workDir, 'receipts');
    const { results, receipts, updatedPlan } = await runPlanGates(plan, {
      repoDir,
      planDir: repoDir,
      isolated: true,
      concurrency: 2,
      receiptsDir,
      baseSha,
      falsifyBase: baseSha,
      autoProbe: 'node',
      proxy: true,
      blockEgress: true,
    });

    assert.equal(results.every(r => r.ok), true);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].falsification?.observed, true, 'autoProbe must falsify swallowed console.error on base');
    assert.equal(receipts[1].falsification?.observed, true, 'blockEgress must falsify stray outbound fetch on base');
    assert.equal(updatedPlan.gates[0].falsified?.observed, true);
    assert.equal(updatedPlan.gates[1].falsified?.observed, true);
    assert.equal(countWorktrees(repoDir), 1);

    // Concurrent isolated runs targeting real repoDir and a symlink to repoDir share one lock cleanly.
    const symlinkPath = join(workDir, 'repo-symlink');
    let symlinkCreated = false;
    try {
      symlinkSync(repoDir, symlinkPath, 'dir');
      symlinkCreated = true;
    } catch {
      /* symlink permissions may be restricted on some Windows environments */
    }
    if (symlinkCreated) {
      const [r1, r2] = await Promise.all([
        runPlanGates(plan, { repoDir, planDir: workDir, gateIds: ['EV-1'], isolated: true, writeArtifacts: false }),
        runPlanGates(plan, { repoDir: symlinkPath, planDir: workDir, gateIds: ['EV-2'], isolated: true, writeArtifacts: false }),
      ]);
      assert.equal(r1.results[0].ok, true);
      assert.equal(r2.results[0].ok, true);
      assert.equal(countWorktrees(repoDir), 1);
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

// node --test --test-name-pattern='signing secret|unknown selection|artifact escape' test/isolated-parallel-runner.test.mjs
test('isolated gates and falsification replays cannot read the signing secret', () => {
  const dir = makeTempGitRepo('vp-signing-');
  try {
    // The base fails only when the key is absent. The head passes only when it is absent.
    writeRel(dir, 'check.mjs', 'process.exit(process.env.VP_FIXTURE_KEY ? 0 : 1);');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base check']);
    writeRel(dir, 'check.mjs', 'process.exit(process.env.VP_FIXTURE_KEY ? 1 : 0);');
    git(dir, ['commit', '-am', 'head check']);
    const plan = buildPlan({ gates: [{ id: 'EV-1', command: 'node check.mjs' }] });
    const file = join(dir, 'plan.json');
    writeFileSync(file, JSON.stringify(plan));
    const hmacSecret = 'fixture-signing-secret';
    const result = runCli(['run', file, '--repo', dir, '--isolated', '--falsify-base', 'HEAD~1',
      '--hmac-env', 'VP_FIXTURE_KEY', '--receipts-dir', join(dir, 'receipts'), '--json'],
    { env: { ...process.env, VP_FIXTURE_KEY: hmacSecret } });
    assert.equal(result.status, 0, result.stderr);
    const [receipt] = JSON.parse(result.stdout).receipts;
    assert.equal(receipt.falsification.observed, true);
    assert.equal(verifyExecutionReceipt(receipt, {
      plan, gate: plan.gates[0], hmacSecret, requireSignature: true, artifactBaseDir: dir,
    }).valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown selection rejects the entire request before running any gate', async () => {
  const plan = buildPlan({ gates: [{ id: 'EV-1', command: 'node --version' }] });
  await assert.rejects(runPlanGates(plan, { gateIds: ['EV-1', 'EV-9'], writeArtifacts: false }), /Unknown gate IDs: EV-9/);
  await assert.rejects(runPlanGates(plan, { phase: 'merg' }), /Unknown gate phase/);
});

test('artifact escape via a parent path or symlink cannot write outside the plan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-output-'));
  try {
    const planDir = join(dir, 'plan');
    mkdirSync(planDir);
    symlinkSync(dir, join(planDir, 'link'), 'junction');
    const plan = buildPlan({ gates: [{ id: 'EV-1', command: 'node --version' }] });
    plan.gates[0].artifact = '../outside.json';
    assert.equal(validatePlan(plan).ok, false);
    await assert.rejects(runPlanGates(plan, { repoDir: dir, planDir }), /within its output directory/);
    assert.equal(existsSync(join(dir, 'outside.json')), false);
    plan.gates[0].artifact = 'link/new/report.json';
    await assert.rejects(runPlanGates(plan, { repoDir: dir, planDir }), /follow a link/);
    assert.equal(existsSync(join(dir, 'new')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
