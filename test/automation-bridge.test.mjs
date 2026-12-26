import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validatePlan } from '../src/plan.mjs';
import { evaluatePolicy, POLICY_PROFILES } from '../src/policy.mjs';
import { RECEIPT_MARKER_END, RECEIPT_MARKER_START, syncReceiptFile, upsertReceiptBlock } from '../src/pr-sync.mjs';
import { runCaseworkProbe } from '../src/probe.mjs';
import { handleMcpRequest, MCP_TOOLS, startMcpServer } from '../src/mcp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const readJson = rel => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));
const COMMIT = '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05';
const NEWER_COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-bridge-git-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'calc.mjs'), 'export const netTotal = (amount, refund) => amount + refund;\n', 'utf8');
  writeFileSync(
    join(dir, 'check.mjs'),
    `import assert from 'node:assert/strict';\nimport { netTotal } from './calc.mjs';\nassert.equal(netTotal(100, 25), 75);\n`,
    'utf8',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base buggy calc']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);

  writeFileSync(join(dir, 'calc.mjs'), 'export const netTotal = (amount, refund) => amount - refund;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'fix refund subtraction']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  return { dir, baseSha, headSha };
}

test('evaluatePolicy allows clean falsified plans across all profiles and separates merge vs deploy readiness', () => {
  assert.deepEqual(Object.keys(POLICY_PROFILES), ['default', 'strict', 'automated-merge']);

  const cleanPlan = readJson('examples/invoice-export-live/diff-plan.json');

  for (const profile of ['default', 'strict', 'automated-merge']) {
    const verdict = evaluatePolicy(cleanPlan, { commit: COMMIT, profile, planPath: 'evidence-plan.json' });
    assert.equal(verdict.valid, true, profile);
    assert.equal(verdict.mergeAllowed, true, profile);
    assert.equal(verdict.deployAllowed, false, `${profile} should keep deploy blocked while EV-3 is pending`);
    assert.equal(verdict.exitCode, 0, profile);
    assert.deepEqual(verdict.blockers, [], profile);
    assert.deepEqual(verdict.nextCommands, [], profile);
    assert.equal(verdict.deployBlockers.length, 1);
    assert.equal(verdict.deployBlockers[0].code, 'DEPLOY_GATE_NOT_PASSED');
    assert.equal(verdict.deployBlockers[0].at, 'EV-3');
  }

  // Deploy phase gate fails with exitCode 1 until EV-3 passes
  const deployPending = evaluatePolicy(cleanPlan, { commit: COMMIT, profile: 'automated-merge', phase: 'deploy' });
  assert.equal(deployPending.mergeAllowed, true);
  assert.equal(deployPending.deployAllowed, false);
  assert.equal(deployPending.exitCode, 1);
  assert.ok(deployPending.nextCommands.some(c => c.includes('--gate EV-3')));

  // Passing EV-3 unlocks deployAllowed too
  const fullyVerified = structuredClone(cleanPlan);
  const ev3 = fullyVerified.gates.find(g => g.id === 'EV-3');
  ev3.status = 'passed';
  ev3.observedCommit = COMMIT;
  ev3.proof = 'Applied 001_export_jobs.sql to seeded SQLite copy with 25 rows; prior and post queries succeeded.';
  ev3.boundary = 'Rehearsed on SQLite fixture copy; does not verify production Postgres lock queue.';
  const deployReady = evaluatePolicy(fullyVerified, { commit: COMMIT, profile: 'automated-merge', phase: 'deploy' });
  assert.equal(deployReady.mergeAllowed, true);
  assert.equal(deployReady.deployAllowed, true);
  assert.equal(deployReady.exitCode, 0);
  assert.deepEqual(deployReady.deployBlockers, []);
});

test('evaluatePolicy returns exitCode 2 for structurally invalid plans and blocks stale, empty, swallowed-error, unfalsified, capability-gap, and deleted-test plans', () => {
  const broken = readJson('examples/invoice-export/broken.json');
  const invalidVerdict = evaluatePolicy(broken, { planPath: 'broken.json' });
  assert.equal(invalidVerdict.valid, false);
  assert.equal(invalidVerdict.mergeAllowed, false);
  assert.equal(invalidVerdict.deployAllowed, false);
  assert.equal(invalidVerdict.exitCode, 2);
  assert.ok(invalidVerdict.blockers.length >= 4);
  assert.ok(invalidVerdict.blockers.every(b => b.code === 'INVALID_PLAN' && b.at && b.message && b.remediation));
  assert.deepEqual(invalidVerdict.nextCommands, ['verification-plan validate broken.json']);

  const base = readJson('examples/invoice-export-live/diff-plan.json');

  // 1. Stale gate: different commit with overlapping changedFiles blocks; unrelated changedFiles carries forward
  const staleVerdict = evaluatePolicy(base, {
    commit: NEWER_COMMIT,
    changedFiles: ['examples/invoice-export-live/export-service.mjs'],
    planPath: 'plan.json',
  });
  assert.equal(staleVerdict.mergeAllowed, false);
  assert.equal(staleVerdict.exitCode, 1);
  assert.ok(staleVerdict.blockers.some(b => b.code === 'MERGE_GATE_STALE' && b.at === 'EV-1' && b.remediation));
  assert.ok(staleVerdict.nextCommands.includes('verification-plan run plan.json --gate EV-1 --write'));

  const carryForward = evaluatePolicy(base, {
    commit: NEWER_COMMIT,
    changedFiles: ['README.md'],
    profile: 'automated-merge',
  });
  assert.equal(carryForward.mergeAllowed, true);
  assert.equal(carryForward.exitCode, 0);

  // 2. Empty / placeholder proof or boundary
  const emptyProof = structuredClone(base);
  emptyProof.gates[0].proof = 'Passed.';
  const emptyVerdict = evaluatePolicy(emptyProof, { commit: COMMIT, profile: 'default' });
  assert.equal(emptyVerdict.mergeAllowed, false);
  assert.equal(emptyVerdict.exitCode, 1);
  assert.ok(emptyVerdict.blockers.some(b => b.code === 'EMPTY_PROOF_OR_BOUNDARY' && b.at === 'EV-1' && b.remediation));

  // 3. Swallowed error logs behind a passed gate
  const swallowedErr = structuredClone(base);
  swallowedErr.gates[1].telemetry.errorLogs = 3;
  const errVerdict = evaluatePolicy(swallowedErr, { commit: COMMIT, profile: 'default' });
  assert.equal(errVerdict.mergeAllowed, false);
  assert.equal(errVerdict.exitCode, 1);
  assert.ok(errVerdict.blockers.some(b => b.code === 'SWALLOWED_ERROR_LOGS' && b.at === 'EV-2' && b.remediation));
  assert.ok(errVerdict.nextCommands.some(c => c.startsWith('verification-plan tap --no-error-logs -- ')));

  // 4. Unfalsified must-ship merge gate: warns in default/strict, blocks in automated-merge (unless overridden)
  const unfalsified = structuredClone(base);
  delete unfalsified.gates[0].falsified;
  const unfalsifiedDefault = evaluatePolicy(unfalsified, { commit: COMMIT, profile: 'default' });
  assert.equal(unfalsifiedDefault.mergeAllowed, true);
  assert.ok(unfalsifiedDefault.warnings.some(w => w.code === 'UNFALSIFIED_MUST_SHIP_GATE' && w.at === 'EV-1'));

  const unfalsifiedStrict = evaluatePolicy(unfalsified, { commit: COMMIT, profile: 'strict' });
  assert.equal(unfalsifiedStrict.mergeAllowed, true);

  const unfalsifiedAuto = evaluatePolicy(unfalsified, { commit: COMMIT, profile: 'automated-merge', planPath: 'plan.json' });
  assert.equal(unfalsifiedAuto.mergeAllowed, false);
  assert.equal(unfalsifiedAuto.exitCode, 1);
  assert.ok(unfalsifiedAuto.blockers.some(b => b.code === 'UNFALSIFIED_MUST_SHIP_GATE' && b.at === 'EV-1' && b.remediation));
  assert.ok(unfalsifiedAuto.nextCommands.some(c => c.includes('verification-plan falsify') && c.includes('--gate EV-1')));

  const unfalsifiedOverridden = evaluatePolicy(unfalsified, {
    commit: COMMIT,
    profile: 'automated-merge',
    overrides: { requireFalsifiedMustShip: false },
  });
  assert.equal(unfalsifiedOverridden.mergeAllowed, true);

  // Removing falsified on an important (non-must-ship) gate does NOT block automated-merge
  const unfalsifiedImportant = structuredClone(base);
  delete unfalsifiedImportant.gates[1].falsified;
  assert.equal(evaluatePolicy(unfalsifiedImportant, { commit: COMMIT, profile: 'automated-merge' }).mergeAllowed, true);

  // 5. Deleted-test changeReceipt (unaddressed attention blocks strict & automated-merge; blocked blocks all)
  const deletedTestAttention = structuredClone(base);
  deletedTestAttention.changeReceipts[0] = {
    id: 'CR-1',
    category: 'test-integrity',
    status: 'attention',
    summary: '1 test file deleted: test/auth.test.mjs',
    items: ['deleted test: test/auth.test.mjs'],
    disposition: 'ok', // placeholder must still count as unaddressed
  };
  assert.equal(evaluatePolicy(deletedTestAttention, { commit: COMMIT, profile: 'default' }).mergeAllowed, true);
  const deletedStrict = evaluatePolicy(deletedTestAttention, { commit: COMMIT, profile: 'strict' });
  assert.equal(deletedStrict.mergeAllowed, false);
  assert.equal(deletedStrict.exitCode, 1);
  assert.ok(deletedStrict.blockers.some(b => b.code === 'UNADDRESSED_ATTENTION_RECEIPT' && b.at === 'CR-1' && b.remediation));

  const deletedBlocked = structuredClone(base);
  deletedBlocked.changeReceipts[0] = {
    id: 'CR-1',
    category: 'test-integrity',
    status: 'blocked',
    summary: 'Authorization regression test deleted without replacement.',
  };
  const blockedDefault = evaluatePolicy(deletedBlocked, { commit: COMMIT, profile: 'default' });
  assert.equal(blockedDefault.mergeAllowed, false);
  assert.equal(blockedDefault.exitCode, 1);
  assert.ok(blockedDefault.blockers.some(b => b.code === 'BLOCKED_CHANGE_RECEIPT' && b.at === 'CR-1'));

  // 6. Open merge-blocking capability gap blocks all profiles; deploy-only gap blocks only deployAllowed
  const openGap = structuredClone(base);
  openGap.capabilityGaps[0].status = 'open';
  const gapVerdict = evaluatePolicy(openGap, { commit: COMMIT, profile: 'default' });
  assert.equal(gapVerdict.mergeAllowed, false);
  assert.equal(gapVerdict.exitCode, 1);
  assert.ok(gapVerdict.blockers.some(b => b.code === 'OPEN_MERGE_CAPABILITY_GAP' && b.at === 'CG-1' && b.remediation));

  const deployGap = structuredClone(base);
  deployGap.capabilityGaps[0] = {
    id: 'CG-1',
    capability: 'migration-rehearsal',
    status: 'open',
    impact: 'No disposable database copy available for EV-3.',
    blocksGates: ['EV-3'],
  };
  const deployGapVerdict = evaluatePolicy(deployGap, { commit: COMMIT, profile: 'automated-merge' });
  assert.equal(deployGapVerdict.mergeAllowed, true);
  assert.equal(deployGapVerdict.deployAllowed, false);
  assert.ok(deployGapVerdict.deployBlockers.some(b => b.code === 'OPEN_DEPLOY_CAPABILITY_GAP' && b.at === 'CG-1'));

  // Non-object plan returns exitCode 2 without throwing
  const nullPlanVerdict = evaluatePolicy(null);
  assert.equal(nullPlanVerdict.valid, false);
  assert.equal(nullPlanVerdict.exitCode, 2);
  assert.equal(nullPlanVerdict.mergeAllowed, false);

  // Unknown profile throws cleanly
  assert.throws(() => evaluatePolicy(base, { profile: 'unknown-profile' }), /Unknown policy profile/);
});

test('upsertReceiptBlock and syncReceiptFile are idempotent and preserve surrounding human text across line endings', () => {
  const blockV1 = `${RECEIPT_MARKER_START}\n### Receipts v1\nTotals: $100 and $& kept literal.\n${RECEIPT_MARKER_END}`;
  const blockV2 = `${RECEIPT_MARKER_START}\n### Receipts v2\nUpdated totals: $250 ($1 literal).\n${RECEIPT_MARKER_END}`;

  // 1. Empty body
  const fromEmpty = upsertReceiptBlock('', blockV1);
  assert.equal(fromEmpty, `${blockV1}\n`);
  assert.equal(upsertReceiptBlock(fromEmpty, blockV1), fromEmpty);

  // 2. Append to existing human PR body with CRLF line endings
  const existingCrlf = '## Summary\r\nFixed invoice CSV refund sign.\r\n';
  const appended = upsertReceiptBlock(existingCrlf, blockV1);
  assert.equal(appended.includes('\r'), false);
  assert.ok(appended.startsWith('## Summary\nFixed invoice CSV refund sign.\n\n'));
  assert.ok(appended.includes('Totals: $100 and $& kept literal.'));
  assert.equal(upsertReceiptBlock(appended, blockV1), appended);

  // 3. Replace middle block preserving before and after human text verbatim
  const middle = `Intro paragraph.\r\n\r\n${blockV1}\r\n\r\n## Reviewer checklist\r\n- [x] Checked billing math\r\n`;
  const replaced = upsertReceiptBlock(middle, blockV2);
  assert.equal(
    replaced,
    `Intro paragraph.\n\n${blockV2}\n\n## Reviewer checklist\n- [x] Checked billing math\n`,
  );
  assert.equal(upsertReceiptBlock(replaced, blockV2), replaced);

  // 4. Plain block without markers gets wrapped cleanly and stays idempotent
  const wrapped = upsertReceiptBlock('Header note', '### Custom summary');
  assert.ok(wrapped.includes(RECEIPT_MARKER_START));
  assert.ok(wrapped.includes(RECEIPT_MARKER_END));
  assert.equal(upsertReceiptBlock(wrapped, '### Custom summary'), wrapped);

  // 5. Malformed unclosed marker throws instead of corrupting text
  assert.throws(
    () => upsertReceiptBlock(`Before\n${RECEIPT_MARKER_START}\norphan`, blockV1),
    /Malformed receipt block/,
  );

  // 6. syncReceiptFile end-to-end on disk
  const tempDir = mkdtempSync(join(tmpdir(), 'vp-pr-sync-'));
  try {
    const plan = readJson('examples/invoice-export-live/diff-plan.json');
    const summaryFile = join(tempDir, 'nested', 'pr-body.md');

    const created = syncReceiptFile(summaryFile, plan, { commit: COMMIT, title: 'Invoice Export Receipts' });
    assert.equal(created.action, 'created');
    assert.equal(created.changed, true);
    assert.equal(existsSync(summaryFile), true);
    assert.match(readFileSync(summaryFile, 'utf8'), /### Invoice Export Receipts/);

    // Second sync with identical inputs is a no-op
    const unchanged = syncReceiptFile(summaryFile, plan, { commit: COMMIT, title: 'Invoice Export Receipts' });
    assert.equal(unchanged.action, 'updated');
    assert.equal(unchanged.changed, false);

    // Human edits outside markers survive a subsequent sync
    const withHumanNotes = `Human intro.\n\n${readFileSync(summaryFile, 'utf8')}\nHuman outro.\n`;
    writeFileSync(summaryFile, withHumanNotes, 'utf8');
    const updated = syncReceiptFile(summaryFile, plan, { commit: COMMIT, title: 'Invoice Export Receipts v2' });
    assert.equal(updated.action, 'updated');
    assert.equal(updated.changed, true);
    const disk = readFileSync(summaryFile, 'utf8');
    assert.ok(disk.startsWith('Human intro.\n\n'));
    assert.ok(disk.endsWith('\nHuman outro.\n'));
    assert.match(disk, /### Invoice Export Receipts v2/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runCaseworkProbe handles missing binary cleanly and merges Casework results + runtime telemetry via Node mock', async () => {
  // 1. Missing binary fallback (PATH lookup and explicit nonexistent path)
  const missing = await runCaseworkProbe({
    kind: 'combinations',
    targetCommand: process.execPath,
    targetArgs: ['-e', 'process.exit(0)'],
    caseworkBin: 'definitely-nonexistent-casework-binary-vp-test',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.available, false);
  assert.equal(missing.status, 'blocked');
  assert.match(missing.remediation, /https:\/\/github\.com\/PathGuided\/casework/);

  const tempDir = mkdtempSync(join(tmpdir(), 'vp-probe-'));
  try {
    const missingPath = await runCaseworkProbe({
      kind: 'boundary',
      targetCommand: process.execPath,
      caseworkBin: join(tempDir, 'no-such-casework.mjs'),
    });
    assert.equal(missingPath.ok, false);
    assert.equal(missingPath.available, false);
    assert.equal(missingPath.status, 'blocked');

    // Create a real Node target adapter script that emits telemetry to $VERIFICATION_TELEMETRY_FILE
    const adapterPath = join(tempDir, 'target-adapter.mjs');
    writeFileSync(
      adapterPath,
      `import { appendFileSync } from 'node:fs';
const tf = process.env.VERIFICATION_TELEMETRY_FILE;
const emit = ev => { if (tf) appendFileSync(tf, JSON.stringify(ev) + '\\n'); };
const failMode = process.argv.includes('--fail');
emit({ kind: 'db.query', sql: 'SELECT * FROM invoices WHERE account_id = 1', duration_ms: 4 });
emit({ kind: 'db.query', sql: 'SELECT * FROM refunds WHERE account_id = 1', duration_ms: 3 });
emit({ kind: 'http.out', host: 'api.billing.example', status: 200, duration_ms: 12 });
emit({ kind: 'span', name: 'export.boundary', duration_ms: 9 });
if (failMode) emit({ kind: 'log', level: 'error', msg: 'unauthorized export leak' });
`,
      'utf8',
    );

    // Create a Node mock mimicking `casework --json check <kind> ... -- <targetCommand> <targetArgs...>`
    const mockCaseworkPath = join(tempDir, 'mock-casework.mjs');
    writeFileSync(
      mockCaseworkPath,
      `import { spawnSync } from 'node:child_process';
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (argv[0] !== '--json' || argv[1] !== 'check' || sep < 3) {
  process.stderr.write('invalid casework invocation: ' + JSON.stringify(argv) + '\\n');
  process.exit(2);
}
const kind = argv[2];
const targetCmd = argv[sep + 1];
const targetArgs = argv.slice(sep + 2);
const targetRun = spawnSync(targetCmd, targetArgs, { env: process.env, encoding: 'utf8', windowsHide: true });
if (targetRun.status !== 0) process.exit(targetRun.status ?? 1);

if (targetArgs.includes('--fail')) {
  process.stdout.write(JSON.stringify({
    status: 'failed',
    scope: 'complete',
    check: kind,
    id: 'cw-auth-42',
    input: { role: 'other_account', refund: 1 },
    needed: ['role'],
    cause: 'single',
    reproduced: '3/3',
    cases: 6,
    reason: 'returned 200 instead of 404',
  }) + '\\n');
  process.exit(1);
}

process.stdout.write(JSON.stringify({
  status: 'passed',
  scope: 'complete',
  check: kind,
  combinations: { run: 8, total: 8 },
}) + '\\n');
`,
      'utf8',
    );

    const basePlan = readJson('examples/invoice-export/plan.json');

    // 2. Passing Casework probe + telemetry merge + plan update
    const passed = await runCaseworkProbe({
      kind: 'combinations',
      caseworkArgs: ['--vary', 'role=owner,other', '--vary', 'refund=0,1'],
      targetCommand: process.execPath,
      targetArgs: [adapterPath],
      cwd: tempDir,
      plan: basePlan,
      gateId: 'EV-3',
      commit: COMMIT,
      caseworkBin: mockCaseworkPath,
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.available, true);
    assert.equal(passed.status, 'passed');
    assert.equal(passed.casework.casesRun, 8);
    assert.equal(passed.casework.totalCombos, 8);
    assert.equal(passed.telemetry.queries.count, 2);
    assert.deepEqual(passed.telemetry.outboundHosts, ['api.billing.example']);
    assert.equal(passed.telemetry.logs.errors, 0);
    assert.ok(passed.telemetry.spans.total >= 3);
    assert.equal(passed.replayCommand, null);
    assert.equal(basePlan.gates[2].status, undefined, 'original plan must not be mutated');

    const updatedGate = passed.updatedPlan.gates.find(g => g.id === 'EV-3');
    assert.equal(updatedGate.type, 'tried-to-break-it');
    assert.equal(updatedGate.status, 'passed');
    assert.equal(updatedGate.observedCommit, COMMIT);
    assert.equal(updatedGate.telemetry.queryCount, 2);
    assert.equal(updatedGate.telemetry.metrics.casework_cases, 8);
    assert.equal(validatePlan(passed.updatedPlan).ok, true);

    // 3. Failing Casework probe capturing minimized counterexample, replayCommand, and error telemetry
    const failed = await runCaseworkProbe({
      kind: 'combinations',
      caseworkArgs: ['--vary', 'role=owner,other'],
      targetCommand: process.execPath,
      targetArgs: [adapterPath, '--fail'],
      cwd: tempDir,
      plan: basePlan,
      gateId: 'EV-3',
      commit: COMMIT,
      caseworkBin: [process.execPath, mockCaseworkPath],
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.available, true);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.casework.caseId, 'cw-auth-42');
    assert.equal(failed.replayCommand, 'casework replay cw-auth-42');
    assert.equal(failed.telemetry.logs.errors, 1);
    assert.match(failed.proof, /cw-auth-42/);
    assert.match(failed.proof, /needed=\[role\]/);

    const failedGate = failed.updatedPlan.gates.find(g => g.id === 'EV-3');
    assert.equal(failedGate.status, 'failed');
    assert.equal(failedGate.replayCommand, 'casework replay cw-auth-42');
    assert.equal(failedGate.telemetry.errorLogs, 1);
    assert.equal(validatePlan(failed.updatedPlan).ok, true);

    // Re-running a previously failing gate that now passes clears stale replayCommand,
    // and array-form caseworkBin applies the same .mjs wrapping as string-form.
    const rerunPassed = await runCaseworkProbe({
      kind: 'combinations',
      targetCommand: process.execPath,
      targetArgs: [adapterPath],
      cwd: tempDir,
      plan: failed.updatedPlan,
      gateId: 'EV-3',
      commit: NEWER_COMMIT,
      caseworkBin: [mockCaseworkPath],
    });
    assert.equal(rerunPassed.ok, true);
    const rerunGate = rerunPassed.updatedPlan.gates.find(g => g.id === 'EV-3');
    assert.equal(rerunGate.status, 'passed');
    assert.equal(rerunGate.observedCommit, NEWER_COMMIT);
    assert.equal('replayCommand' in rerunGate, false, 'stale replayCommand must be removed once gate passes');

    // 4. Telemetry assertion failure turns a Casework pass into a failed probe
    const queryExceeded = await runCaseworkProbe({
      kind: 'combinations',
      targetCommand: process.execPath,
      targetArgs: [adapterPath],
      cwd: tempDir,
      caseworkBin: mockCaseworkPath,
      assertions: { maxQueries: 1 },
    });
    assert.equal(queryExceeded.ok, false);
    assert.equal(queryExceeded.status, 'failed');
    assert.ok(queryExceeded.assertionFailures.some(msg => /query count 2 exceeded limit 1/.test(msg)));

    // 5. Non-JSON crash from Casework binary returns blocked cleanly without throwing
    const crashingMock = join(tempDir, 'crash-casework.mjs');
    writeFileSync(crashingMock, 'process.stderr.write("fatal panic\\n"); process.exit(2);\n', 'utf8');
    const crashed = await runCaseworkProbe({
      kind: 'boundary',
      targetCommand: process.execPath,
      targetArgs: [adapterPath],
      cwd: tempDir,
      caseworkBin: crashingMock,
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.available, true);
    assert.equal(crashed.status, 'blocked');
    assert.match(crashed.remediation, /without emitting a parseable JSON payload/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('handleMcpRequest dispatches MCP protocol methods and core tools cleanly', async () => {
  assert.deepEqual(
    MCP_TOOLS.map(t => t.name),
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

  // Protocol lifecycle methods
  const initRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test-client', version: '1.0' } },
  });
  assert.equal(initRes.jsonrpc, '2.0');
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.protocolVersion, '2024-11-05');
  assert.equal(initRes.result.serverInfo.name, 'verification-planning');
  assert.ok(initRes.result.capabilities.tools);

  const notifRes = await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes, null);

  const pingRes = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 2, result: {} });

  const listRes = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(listRes.result.tools.length, 12);

  const unknownMethod = await handleMcpRequest({ jsonrpc: '2.0', id: 4, method: 'unknown/method' });
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'vp_nonexistent', arguments: {} },
  });
  assert.equal(unknownTool.result.isError, true);

  const missingPlanErr = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 0,
    method: 'tools/call',
    params: { name: 'vp_policy_gate', arguments: {} },
  });
  assert.equal(missingPlanErr.id, 0);
  assert.equal(missingPlanErr.result.isError, true);
  assert.match(JSON.parse(missingPlanErr.result.content[0].text).error, /Either "plan".*or "planPath"/);

  // Exercise vp_scan and vp_diff_check on a real temporary Git repository
  const repo = createTempGitRepo();
  try {
    const scanCall = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'vp_scan', arguments: { repoDir: repo.dir, base: repo.baseSha, head: repo.headSha, scaffold: true } },
    });
    assert.equal(scanCall.result.isError, false);
    const scanData = JSON.parse(scanCall.result.content[0].text);
    assert.equal(scanData.changedFiles.length, 1);
    assert.equal(scanData.changedFiles[0].path, 'calc.mjs');
    assert.equal(validatePlan(scanData.plan).ok, true);

    const diffCall = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'vp_diff_check',
        arguments: {
          repoDir: repo.dir,
          base: repo.baseSha,
          head: repo.headSha,
          command: process.execPath,
          args: ['check.mjs'],
        },
      },
    });
    assert.equal(diffCall.result.isError, false);
    const diffData = JSON.parse(diffCall.result.content[0].text);
    assert.equal(diffData.classification, 'fail-to-pass');
    assert.equal(diffData.base.ok, false);
    assert.equal(diffData.head.ok, true);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('startMcpServer handles stdio newline JSON-RPC 2.0 round-trip over streams and a real child process with zero stdout contamination', async () => {
  const diffPlan = readJson('examples/invoice-export-live/diff-plan.json');
  const brokenPlan = readJson('examples/invoice-export/broken.json');

  // 1. In-process PassThrough stream test including CRLF framing and malformed JSON recovery
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', chunk => chunks.push(chunk.toString('utf8')));

  const serverDone = startMcpServer({ input, output });
  const send = obj => input.write(`${JSON.stringify(obj)}\r\n`);

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  input.write('{bad json\n');
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vp_validate', arguments: { plan: diffPlan, strict: true } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vp_validate', arguments: { plan: brokenPlan } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vp_assess', arguments: { plan: diffPlan, commit: COMMIT, includeMarkdown: true } } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'vp_policy_gate', arguments: { plan: diffPlan, commit: COMMIT, profile: 'automated-merge' } } });
  send({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'vp_tap',
      arguments: {
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ level: "info", sql: "SELECT 1", duration_ms: 2 }))'],
        assertions: { maxQueries: 5, maxErrors: 0 },
      },
    },
  });
  input.end();
  await serverDone;

  const lines = chunks.join('').trim().split('\n');
  // 8 responses: id 1, parse error (-32700), id 2..7; notifications/initialized emitted NOTHING
  assert.equal(lines.length, 8);
  const responses = lines.map(line => JSON.parse(line));

  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, 'verification-planning');
  assert.equal(responses[1].error.code, -32700);
  assert.equal(responses[2].id, 2);
  assert.equal(responses[2].result.tools.length, 12);

  const valGood = JSON.parse(responses[3].result.content[0].text);
  assert.equal(responses[3].result.isError, false);
  assert.equal(valGood.ok, true);

  const valBad = JSON.parse(responses[4].result.content[0].text);
  assert.equal(responses[4].result.isError, false);
  assert.equal(valBad.ok, false);
  assert.ok(valBad.problems.length >= 4);

  const assessData = JSON.parse(responses[5].result.content[0].text);
  assert.equal(responses[5].result.isError, false);
  assert.equal(assessData.merge.status, 'ready');
  assert.match(assessData.markdown, /<!-- verification-planning:receipts -->/);

  const policyData = JSON.parse(responses[6].result.content[0].text);
  assert.equal(responses[6].result.isError, false);
  assert.equal(policyData.mergeAllowed, true);
  assert.equal(policyData.deployAllowed, false);
  assert.equal(policyData.exitCode, 0);

  const tapData = JSON.parse(responses[7].result.content[0].text);
  assert.equal(responses[7].result.isError, false);
  assert.equal(tapData.ok, true);
  assert.equal(tapData.telemetry.queries.count, 1);

  // 2. Real child process stdio round-trip proving zero non-JSON-RPC logs on stdout
  const mcpModuleUrl = pathToFileURL(join(repoRoot, 'src', 'mcp.mjs')).href;
  const stdinPayload = [
    JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'gate',
      method: 'tools/call',
      params: {
        name: 'vp_policy_gate',
        arguments: {
          planPath: join(repoRoot, 'examples', 'invoice-export-live', 'diff-plan.json'),
          commit: COMMIT,
          profile: 'automated-merge',
        },
      },
    }),
  ].join('\n') + '\n';

  const proc = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { startMcpServer } from ${JSON.stringify(mcpModuleUrl)}; await startMcpServer();`],
    { input: stdinPayload, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
  );
  assert.equal(proc.status, 0, proc.stderr);
  const procLines = proc.stdout.trim().split(/\r?\n/);
  assert.equal(procLines.length, 3, `Expected exactly 3 JSON-RPC replies on stdout, got:\n${proc.stdout}`);
  const procMsgs = procLines.map(line => JSON.parse(line));
  assert.deepEqual(procMsgs.map(m => m.id), ['init', 'list', 'gate']);
  const procGate = JSON.parse(procMsgs[2].result.content[0].text);
  assert.equal(procGate.mergeAllowed, true);
  assert.equal(procGate.exitCode, 0);
});
