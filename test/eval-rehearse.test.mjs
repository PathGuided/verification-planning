import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { evaluatePlanExecution, loadFaultBankManifest, renderEvalReport } from '../src/eval.mjs';
import { validatePlan } from '../src/plan.mjs';
import { observationGap } from '../src/receipts.mjs';
import { applyRehearsalToGate, rehearseSqlMigration, rehearseSqlMigrationFiles } from '../src/rehearse.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const RM_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function makeTempFaultBankRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-eval-test-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');

  // Copy the offline fault-bank example plus the two source files needed by `--rehearse`.
  cpSync(join(repoRoot, 'examples', 'fault-bank'), join(dir, 'examples', 'fault-bank'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  cpSync(join(repoRoot, 'src', 'rehearse.mjs'), join(dir, 'src', 'rehearse.mjs'));
  cpSync(join(repoRoot, 'src', 'telemetry.mjs'), join(dir, 'src', 'telemetry.mjs'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fault-bank-fixture', private: true, type: 'module' }, null, 2));

  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'seed clean fault-bank baseline');
  return dir;
}

function makeSimplePlan(commands, { disposable = false } = {}) {
  const claims = commands.map((_, idx) => ({
    id: `CL-${idx + 1}`,
    statement: `Behavior check ${idx + 1} holds on the billing export change.`,
    phase: 'merge',
    priority: 'must-ship',
    requirements: [`AC-${idx + 1}`],
    failureHypotheses: [`FH-${idx + 1}`],
    gates: [`EV-${idx + 1}`],
  }));
  const failureHypotheses = commands.map((_, idx) => ({
    id: `FH-${idx + 1}`,
    origin: 'diff',
    statement: `Seeded fault ${idx + 1} breaks expected behavior.`,
    claims: [`CL-${idx + 1}`],
    gates: [`EV-${idx + 1}`],
  }));
  const gates = commands.map((command, idx) => ({
    id: `EV-${idx + 1}`,
    title: `Gate ${idx + 1} verifies billing export behavior`,
    type: 'ran-it',
    kind: 'script-check',
    description: `Run gate ${idx + 1} command`,
    command,
    environment: 'Local detached worktree',
    independence: 'Asserted independently of app implementation.',
    effects: 'Read-only fixture run.',
    authorization: 'Local checks only',
    artifact: `evidence/ev-${idx + 1}.json`,
    phase: 'merge',
    required: true,
    disposable,
    claims: [`CL-${idx + 1}`],
    rejects: [`FH-${idx + 1}`],
    status: 'planned',
  }));

  return {
    version: 2,
    subject: { mode: 'diff-review', base: 'main', head: 'HEAD', repository: '.' },
    context: { summary: 'Temp repo for execution-graded evaluation tests.' },
    posture: {
      risk: 'medium',
      rationale: 'Billing export verification test harness.',
      changeTypes: ['routes-api'],
      boundaries: ['account isolation'],
      impacts: ['exports'],
      requiredLayers: ['ran-it'],
      independence: ['hand-worked fixture'],
      environments: ['local'],
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
    },
    claims,
    failureHypotheses,
    gates,
  };
}

function countWorktrees(repoDir) {
  const out = git(repoDir, 'worktree', 'list', '--porcelain');
  return out.split(/\r?\n/).filter(line => line.startsWith('worktree ')).length;
}

test('examples/fault-bank plan validates strictly and thorough plan kills 3/3 faults with 0 false alarms', async () => {
  const manifest = loadFaultBankManifest(join(repoRoot, 'examples', 'fault-bank', 'manifest.json'));
  const plan = JSON.parse(readFileSync(join(repoRoot, manifest.planFile), 'utf8'));
  const strictCheck = validatePlan(plan, { strict: true });
  assert.equal(strictCheck.ok, true, JSON.stringify(strictCheck.problems));
  assert.equal(strictCheck.warnings.length, 0, JSON.stringify(strictCheck.warnings));

  const dir = makeTempFaultBankRepo();
  try {
    const appBefore = readFileSync(join(dir, 'examples', 'fault-bank', 'app.mjs'), 'utf8');
    const score = await evaluatePlanExecution(plan, {
      repoDir: dir,
      head: 'HEAD',
      faults: manifest.faults,
      cleanControl: false,
      assertionsByGate: manifest.assertionsByGate,
    });

    assert.equal(score.valid, true);
    assert.deepEqual(score.problems, []);
    assert.equal(score.cleanControl, false);
    assert.equal(score.baselinePassed, true);
    assert.equal(score.falseAlarm, false);
    assert.equal(score.baselineGates.length, 3);
    assert.ok(score.baselineGates.every(g => g.ok && g.exitCode === 0 && !g.dirtiedWorktree));
    assert.ok(score.baselineGates.every(g => typeof g.durationMs === 'number' && typeof g.telemetry?.summary === 'string'));

    assert.equal(score.faults.total, 3);
    assert.equal(score.faults.killed, 3);
    assert.equal(score.faults.survived, 0);
    assert.equal(score.faults.killRate, 1);

    const [f1, f2, f3] = score.faults.details;
    assert.equal(f1.applied, true);
    assert.equal(f1.killed, true);
    assert.deepEqual(f1.killedBy, ['EV-1']);

    assert.equal(f2.applied, true);
    assert.equal(f2.killed, true);
    assert.deepEqual(f2.killedBy, ['EV-2']);

    // FAULT-3 (N+1 + swallowed error) exits 0 on verify.mjs --scale, killed purely by telemetry assertions!
    assert.equal(f3.applied, true);
    assert.equal(f3.killed, true);
    assert.deepEqual(f3.killedBy, ['EV-3']);
    const f3Ev3 = f3.gates.find(g => g.id === 'EV-3');
    assert.equal(f3Ev3.exitCode, 0);
    assert.equal(f3Ev3.ok, false);
    assert.equal(f3Ev3.telemetry.queryCount, 51);
    assert.equal(f3Ev3.telemetry.errorLogs, 1);
    assert.equal(f3Ev3.assertionFailures.length, 2);

    assert.equal(score.cost.requiredGates, 4);
    assert.equal(score.cost.disposableGates, 2);
    assert.equal(score.cost.maintainedGates, 2);
    assert.ok(score.cost.baselineDurationMs >= 0);
    assert.ok(score.cost.totalDurationMs >= score.cost.baselineDurationMs);

    const report = renderEvalReport(score);
    assert.match(report, /3\/3 faults killed \(100%\)/);
    assert.match(report, /KILLED\s+FAULT-3/);

    // Original repoDir must be untouched and have zero leftover detached worktrees.
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.equal(readFileSync(join(dir, 'examples', 'fault-bank', 'app.mjs'), 'utf8'), appBefore);
    assert.equal(countWorktrees(dir), 1);
  } finally {
    rmSync(dir, RM_OPTS);
  }
});

test('evaluatePlanExecution exposes weak/vacuous plans (0/3 kills) and broken/flaky plans (falseAlarm on clean control)', async () => {
  const manifest = loadFaultBankManifest(join(repoRoot, 'examples', 'fault-bank', 'manifest.json'));
  const dir = makeTempFaultBankRepo();
  try {
    // 1. Weak / vacuous plan passes clean HEAD but kills 0/3 faults.
    const weakPlan = makeSimplePlan([`"${process.execPath}" -e "console.log('always passes')"`], { disposable: true });
    assert.equal(validatePlan(weakPlan).ok, true);

    const weakScore = await evaluatePlanExecution(weakPlan, {
      repoDir: dir,
      head: 'HEAD',
      faults: manifest.faults,
      cleanControl: false,
    });
    assert.equal(weakScore.valid, true);
    assert.equal(weakScore.baselinePassed, true);
    assert.equal(weakScore.falseAlarm, false);
    assert.equal(weakScore.faults.total, 3);
    assert.equal(weakScore.faults.killed, 0);
    assert.equal(weakScore.faults.survived, 3);
    assert.equal(weakScore.faults.killRate, 0);
    assert.ok(weakScore.faults.details.every(d => d.applied && !d.killed));

    // 2. Broken / flaky plan triggers falseAlarm: true on a clean control!
    const brokenPlan = makeSimplePlan([`"${process.execPath}" -e "console.error('flaky failure'); process.exit(1)"`]);
    assert.equal(validatePlan(brokenPlan).ok, true);

    const controlScore = await evaluatePlanExecution(brokenPlan, {
      repoDir: dir,
      head: 'HEAD',
      faults: [],
      cleanControl: true,
    });
    assert.equal(controlScore.valid, true);
    assert.equal(controlScore.cleanControl, true);
    assert.equal(controlScore.baselinePassed, false);
    assert.equal(controlScore.falseAlarm, true);
    assert.equal(controlScore.faults.killRate, null);

    // 3. A perpetually failing gate cannot game fault killRate because it failed on clean baseline too.
    const gamedScore = await evaluatePlanExecution(brokenPlan, {
      repoDir: dir,
      head: 'HEAD',
      faults: manifest.faults,
      cleanControl: true,
    });
    assert.equal(gamedScore.baselinePassed, false);
    assert.equal(gamedScore.falseAlarm, true);
    assert.equal(gamedScore.faults.killed, 0);
    assert.equal(gamedScore.faults.killRate, 0);
    assert.ok(gamedScore.faults.details.every(d => d.baselineFailedGates.includes('EV-1')));

    // 4. Clean control with passing plan produces 0 false alarms.
    const cleanOk = await evaluatePlanExecution(weakPlan, {
      repoDir: dir,
      head: 'HEAD',
      faults: [],
      cleanControl: true,
    });
    assert.equal(cleanOk.cleanControl, true);
    assert.equal(cleanOk.baselinePassed, true);
    assert.equal(cleanOk.falseAlarm, false);
    assert.equal(countWorktrees(dir), 1);
  } finally {
    rmSync(dir, RM_OPTS);
  }
});

test('evaluatePlanExecution supports inline patchContent, faultCommand, deploy-phase faults, dirty-tree rejection, and invalid plans', async () => {
  const manifest = loadFaultBankManifest(join(repoRoot, 'examples', 'fault-bank', 'manifest.json'));
  const plan = JSON.parse(readFileSync(join(repoRoot, manifest.planFile), 'utf8'));
  const dir = makeTempFaultBankRepo();
  try {
    const authPatch = readFileSync(join(dir, 'examples', 'fault-bank', 'faults', '01-auth-bypass.patch'), 'utf8');

    // Inline patchContent + faultCommand + deploy-phase SQL fault + broken fault descriptor.
    const mixedFaults = [
      { id: 'INLINE-1', title: 'Inline auth bypass patchContent', phase: 'merge', patchContent: authPatch },
      {
        id: 'CMD-1',
        title: 'faultCommand flips refund sign',
        phase: 'merge',
        faultCommand: `"${process.execPath}" -e "import fs from 'node:fs'; const p = 'examples/fault-bank/app.mjs'; fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('-Math.abs(row.cents)', 'Math.abs(row.cents)'));"`,
      },
      {
        id: 'DEPLOY-1',
        title: 'Deploy migration drops active currency column',
        phase: 'deploy',
        faultCommand: `"${process.execPath}" -e "import fs from 'node:fs'; fs.writeFileSync('examples/fault-bank/sql/001-add-export-jobs.sql', 'ALTER TABLE invoices DROP COLUMN currency;\\n');"`,
      },
      {
        id: 'BAD-FAULT',
        title: 'Missing patch file must not falsely score as killed',
        phase: 'merge',
        patchFile: 'examples/fault-bank/faults/does-not-exist.patch',
      },
    ];

    const res = await evaluatePlanExecution(plan, {
      repoDir: dir,
      head: 'HEAD',
      faults: mixedFaults,
      assertionsByGate: manifest.assertionsByGate,
    });
    assert.equal(res.baselinePassed, true);
    assert.equal(res.faults.total, 4);
    assert.equal(res.faults.killed, 3);
    assert.equal(res.faults.survived, 1);
    assert.equal(res.faults.killRate, 0.75);
    assert.deepEqual(res.faults.details[0].killedBy, ['EV-1']);
    assert.deepEqual(res.faults.details[1].killedBy, ['EV-2']);
    assert.deepEqual(res.faults.details[2].killedBy, ['EV-4']);
    assert.equal(res.faults.details[3].applied, false);
    assert.equal(res.faults.details[3].killed, false);
    assert.match(res.faults.details[3].injectionError, /Patch file not found/);

    // A baseline gate that dirties tracked files must fail baseline (and not poison gate 2 or repoDir).
    const dirtyPlan = makeSimplePlan([
      `"${process.execPath}" -e "import fs from 'node:fs'; fs.appendFileSync('examples/fault-bank/app.mjs', '// dirty\\n');"`,
      `"${process.execPath}" examples/fault-bank/verify.mjs --auth`,
    ]);
    const dirtyRes = await evaluatePlanExecution(dirtyPlan, {
      repoDir: dir,
      head: 'HEAD',
      cleanControl: true,
    });
    assert.equal(dirtyRes.baselinePassed, false);
    assert.equal(dirtyRes.falseAlarm, true);
    assert.equal(dirtyRes.baselineGates[0].ok, false);
    assert.equal(dirtyRes.baselineGates[0].dirtiedWorktree, true);
    assert.equal(dirtyRes.baselineGates[1].ok, true);
    assert.equal(git(dir, 'status', '--porcelain'), '');

    // Structurally invalid plan returns valid: false without throwing.
    const invalidRes = await evaluatePlanExecution({ version: 2, gates: [] }, { repoDir: dir, faults: mixedFaults });
    assert.equal(invalidRes.valid, false);
    assert.ok(invalidRes.problems.length > 0);
    assert.equal(invalidRes.baselinePassed, false);
    assert.equal(invalidRes.faults.killed, 0);
    assert.equal(countWorktrees(dir), 1);
  } finally {
    rmSync(dir, RM_OPTS);
  }
});

test('rehearseSqlMigration passes additive migration + rollback and emits schema-valid rehearsed-it receipt', async () => {
  const manifest = loadFaultBankManifest(join(repoRoot, 'examples', 'fault-bank', 'manifest.json'));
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
    requirePopulated: true,
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.stageFailed, null);
  assert.equal(result.error, null);
  assert.equal(result.rollbackOk, true);
  assert.equal(result.seededRows, 8);
  assert.deepEqual(result.tableCounts, { accounts: 2, invoices: 6 });
  assert.equal(result.priorResults.length, 2);
  assert.equal(result.priorResults[0].ok, true);
  assert.equal(result.priorResults[0].rowCount, 4);
  assert.equal(result.priorResults[1].ok, true);
  assert.equal(result.priorResults[1].changes, 1);
  assert.equal(result.postResults.length, 2);
  assert.equal(result.postResults[0].changes, 1);
  assert.equal(result.postResults[1].rowCount, 1);
  assert.equal(result.rollbackPriorResults.length, 2);
  assert.ok(result.rollbackPriorResults.every(r => r.ok));
  assert.ok(result.durationMs >= 0);

  // Ready-to-attach deploy-phase rehearsed-it receipt passes strict validation with zero observation gap.
  const { receipt } = result;
  assert.equal(receipt.phase, 'deploy');
  assert.equal(receipt.type, 'rehearsed-it');
  assert.equal(receipt.status, 'passed');
  assert.equal(observationGap(receipt), null);
  assert.match(receipt.proof, /8 row\(s\)/);
  assert.match(receipt.proof, /rollback succeeded/);
  assert.match(receipt.boundary, /SQLite dialect differs from PostgreSQL 16/);
  assert.match(receipt.boundary, /8 fixture row\(s\)/);
  assert.equal(receipt.telemetry.exitCode, 0);
  assert.equal(receipt.telemetry.errorLogs, 0);
  assert.equal(receipt.telemetry.metrics.seeded_rows, 8);
  assert.equal(receipt.telemetry.metrics.rollback_ok, 1);

  const plan = JSON.parse(readFileSync(join(repoRoot, manifest.planFile), 'utf8'));
  const { updatedPlan } = applyRehearsalToGate(plan, 'EV-4', result, {
    commit: '1111111111111111111111111111111111111111',
  });
  const check = validatePlan(updatedPlan, { strict: true });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.equal(check.warnings.length, 0, JSON.stringify(check.warnings));
  const ev4 = updatedPlan.gates.find(g => g.id === 'EV-4');
  assert.equal(ev4.status, 'passed');
  assert.equal(observationGap(ev4), null);
});

test('rehearseSqlMigration catches DROP COLUMN prior-compat-broken and NOT NULL migration-error on populated rows', async () => {
  const manifest = loadFaultBankManifest(join(repoRoot, 'examples', 'fault-bank', 'manifest.json'));
  const m = manifest.migrationRehearsal;

  // 1. Breaking DROP COLUMN breaks rolling priorQueries.
  const dropRes = await rehearseSqlMigrationFiles({
    baseDir: repoRoot,
    schemaFile: m.schemaFile,
    seedFile: m.seedFile,
    migrationFile: m.breakingMigrations[0].migrationFile,
    priorQueries: m.priorQueries,
    postQueries: ['SELECT id, cents FROM invoices'],
    targetEngine: m.targetEngine,
  });
  assert.equal(dropRes.ok, false);
  assert.equal(dropRes.stageFailed, 'prior-compat-broken');
  assert.match(dropRes.error, /currency/i);
  assert.equal(dropRes.priorResults[0].ok, false);
  assert.equal(dropRes.postResults.length, 0);
  assert.equal(dropRes.rollbackOk, null);
  assert.equal(dropRes.receipt.status, 'failed');
  assert.equal(dropRes.receipt.type, 'rehearsed-it');
  assert.match(dropRes.receipt.boundary, /rollback was not rehearsed/);

  // 2. NOT NULL column without DEFAULT fails on populated rows during migration stage.
  const notNullRes = await rehearseSqlMigrationFiles({
    baseDir: repoRoot,
    schemaFile: m.schemaFile,
    seedFile: m.seedFile,
    migrationFile: m.breakingMigrations[1].migrationFile,
    priorQueries: m.priorQueries,
    postQueries: ['SELECT id, tax_code FROM invoices'],
    targetEngine: m.targetEngine,
  });
  assert.equal(notNullRes.ok, false);
  assert.equal(notNullRes.stageFailed, 'migration-error');
  assert.match(notNullRes.error, /NOT NULL/i);
  assert.equal(notNullRes.seededRows, 8);
  assert.equal(notNullRes.priorResults.length, 0);
  assert.equal(notNullRes.receipt.status, 'failed');
  assert.equal(notNullRes.receipt.telemetry.exitCode, 1);
});

test('rehearseSqlMigration classifies seed-error, post-query-failed, rollback-failed, and cleans up temp file mode', async () => {
  const schemaSql = 'CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL);';
  const seedSql = "INSERT INTO items (id, name) VALUES ('i-1', 'Alpha');";

  // 1. seed-error
  const badSeed = await rehearseSqlMigration({
    schemaSql,
    seedSql: "INSERT INTO items (id, nonexistent_col) VALUES ('i-1', 'Alpha');",
    migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;',
  });
  assert.equal(badSeed.ok, false);
  assert.equal(badSeed.stageFailed, 'seed-error');
  assert.equal(badSeed.receipt.status, 'failed');

  // 2. post-query-failed
  const badPost = await rehearseSqlMigration({
    schemaSql,
    seedSql,
    migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;',
    priorQueries: ['SELECT id, name FROM items'],
    postQueries: ['SELECT id, missing_column FROM items'],
  });
  assert.equal(badPost.ok, false);
  assert.equal(badPost.stageFailed, 'post-query-failed');
  assert.equal(badPost.priorResults[0].ok, true);
  assert.equal(badPost.postResults[0].ok, false);

  // 3. rollback-failed when rollback breaks priorQueries
  const badRollback = await rehearseSqlMigration({
    schemaSql,
    seedSql,
    migrationSql: 'CREATE TABLE item_tags (item_id TEXT NOT NULL, tag TEXT NOT NULL);',
    priorQueries: ['SELECT id, name FROM items'],
    postQueries: ['SELECT item_id, tag FROM item_tags'],
    rollbackSql: 'DROP TABLE items;',
  });
  assert.equal(badRollback.ok, false);
  assert.equal(badRollback.stageFailed, 'rollback-failed');
  assert.equal(badRollback.rollbackOk, false);
  assert.match(badRollback.error, /after rollback/);

  // 4. Multi-statement query strings execute every statement (second statement cannot be silently skipped),
  //    and comment-only SQL is rejected as non-executable.
  const multiFail = await rehearseSqlMigration({
    schemaSql,
    seedSql,
    migrationSql: 'ALTER TABLE items ADD COLUMN note TEXT;',
    priorQueries: ['SELECT id FROM items; SELECT missing_col FROM items;'],
  });
  assert.equal(multiFail.ok, false);
  assert.equal(multiFail.stageFailed, 'prior-compat-broken');
  assert.match(multiFail.error, /missing_col/i);

  const commentOnly = await rehearseSqlMigration({
    schemaSql,
    seedSql,
    migrationSql: '-- comment only, no SQL executed\n',
  });
  assert.equal(commentOnly.ok, false);
  assert.equal(commentOnly.stageFailed, 'migration-error');

  // 5. Temp file mode works and cleans up its temporary directory in finally.
  const beforeDirs = new Set(readdirSync(tmpdir()).filter(name => name.startsWith('vp-rehearse-')));
  const fileMode = await rehearseSqlMigration({
    schemaSql,
    seedSql,
    migrationSql: 'CREATE TABLE item_tags (item_id TEXT NOT NULL, tag TEXT NOT NULL);',
    priorQueries: ['SELECT id, name FROM items'],
    postQueries: ['SELECT item_id, tag FROM item_tags'],
    rollbackSql: 'DROP TABLE item_tags;',
    useTempFile: true,
    targetEngine: 'MySQL 8',
  });
  assert.equal(fileMode.ok, true, fileMode.error);
  assert.equal(fileMode.rollbackOk, true);
  assert.match(fileMode.receipt.boundary, /temporary SQLite file/);
  assert.match(fileMode.receipt.boundary, /MySQL 8/);
  const afterDirs = readdirSync(tmpdir()).filter(name => name.startsWith('vp-rehearse-') && !beforeDirs.has(name));
  assert.deepEqual(afterDirs, []);
});
