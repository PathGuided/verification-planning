import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InvalidInputError, runVerificationGate } from '../integrations/modulator/verification-gate.mjs';

const GATE_SCRIPT = fileURLToPath(new URL('../integrations/modulator/verification-gate.mjs', import.meta.url));
const DOCS_FILE = fileURLToPath(new URL('../docs/automated-systems.md', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-int-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

function runGateCli(args, { cwd = process.cwd() } = {}) {
  const res = spawnSync(process.execPath, [GATE_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  let json = null;
  if (res.stdout && res.stdout.trim()) {
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function buildValidPlan({
  commit,
  gateOverrides = {},
  extraGates = [],
  extraClaims = [],
  extraFailures = [],
  changeReceipts = [],
  capabilityGaps = [],
} = {}) {
  const baseGate = {
    id: 'EV-1',
    title: 'Changed calculation returns exact hand-worked totals',
    type: 'compared-it',
    kind: 'unit-test',
    description: 'Runs focused calculation test against hand-worked fixture inputs.',
    command: 'node --test test/math.test.mjs',
    environment: 'Local isolated checkout',
    independence: 'Expected sums worked out by hand from fixture rows.',
    effects: 'Read-only in memory; leaves tracked files untouched.',
    authorization: 'Local checks only',
    artifact: 'evidence/ev-1.json',
    phase: 'merge',
    required: true,
    scopePaths: ['src/math.mjs'],
    claims: ['CL-1'],
    rejects: ['FH-1'],
    status: 'passed',
    observedCommit: commit,
    proof: '4 fixture assertions passed (0 failures, 12 ms, 0 error logs).',
    boundary: 'Covers integer cents in USD; does not cover multi-currency FX rounding.',
    telemetry: {
      durationMs: 12,
      exitCode: 0,
      queryCount: 0,
      errorLogs: 0,
      warnLogs: 0,
      spanCount: 0,
      outboundHosts: [],
    },
    ...gateOverrides,
  };

  return {
    version: 2,
    subject: {
      mode: 'diff-review',
      base: 'HEAD~1',
      head: commit || 'HEAD',
      repository: '.',
    },
    context: {
      summary: 'Focused math helper change with unit verification.',
    },
    posture: {
      risk: 'low',
      rationale: 'Localized helper change without schema, auth, or deploy edits.',
      changeTypes: ['core-logic'],
      boundaries: ['pure-function'],
      impacts: ['calculation callers'],
      requiredLayers: ['compared-it'],
      independence: ['hand-worked fixture totals'],
      environments: ['local isolated checkout'],
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
    },
    claims: [
      {
        id: 'CL-1',
        statement: 'Calculation returns accurate totals for fixture inputs.',
        phase: 'merge',
        priority: 'must-ship',
        requirements: ['DIFF-1'],
        failureHypotheses: ['FH-1'],
        gates: ['EV-1'],
      },
      ...extraClaims,
    ],
    failureHypotheses: [
      {
        id: 'FH-1',
        statement: 'Sign or rounding error produces wrong totals.',
        origin: 'diff',
        claims: ['CL-1'],
        gates: ['EV-1'],
      },
      ...extraFailures,
    ],
    gates: [baseGate, ...extraGates],
    changeReceipts,
    excludedChecks: [
      {
        id: 'EX-1',
        category: 'Browser journey and visual captures',
        reason: 'inapplicable-boundary',
        explanation: 'No UI, template, or stylesheet files changed in this diff.',
      },
    ],
    capabilityGaps,
  };
}

test('allows a clean verified change with a valid passing plan (API + CLI exit 0)', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'calc', scripts: { test: 'node --test' } }));
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b;\n');
    writeRel(dir, 'test/math.test.mjs', 'import assert from "node:assert/strict";\nassert.equal(1 + 1, 2);\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => Number(a) + Number(b);\n');
    git(dir, 'add', 'src/math.mjs');
    git(dir, 'commit', '-m', 'clean change');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    const planPath = writeRel(dir, 'evidence-plan.json', JSON.stringify(buildValidPlan({ commit: headSha }), null, 2));

    // Programmatic API
    const api = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath });
    assert.equal(api.allow, true, JSON.stringify(api.blockers));
    assert.equal(api.verdict, 'allow');
    assert.deepEqual(api.blockers, []);
    assert.equal(api.scanSummary.commit, headSha);
    assert.equal(api.planVerdict.merge.status, 'ready');

    // CLI subprocess (including --key=value syntax)
    const cli = runGateCli([`--repo=${dir}`, '--base', baseSha, '--head', 'HEAD', `--plan=${planPath}`]);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.equal(cli.stderr, '');
    assert.ok(cli.json, 'stdout should be valid JSON');
    assert.equal(cli.json.allow, true);
    assert.equal(cli.json.verdict, 'allow');
    assert.deepEqual(cli.json.blockers, []);
    assert.equal(cli.json.planVerdict.merge.status, 'ready');

    // Pending post-deploy watch must NOT falsely block a clean merge
    const postDeployPlanPath = writeRel(dir, 'post-deploy-plan.json', JSON.stringify(
      buildValidPlan({
        commit: headSha,
        extraClaims: [{
          id: 'CL-2',
          statement: 'First production calls succeed after release.',
          phase: 'post-deploy',
          priority: 'important',
          requirements: ['DIFF-2'],
          failureHypotheses: ['FH-2'],
          gates: ['EV-2'],
        }],
        extraFailures: [{
          id: 'FH-2',
          statement: 'Production env var is missing after deploy.',
          origin: 'diff',
          claims: ['CL-2'],
          gates: ['EV-2'],
        }],
        extraGates: [{
          id: 'EV-2',
          title: 'Observe production error rate after release',
          type: 'watched-it',
          kind: 'post-deploy-observation',
          description: 'Read post-release error counters.',
          command: 'echo "observe production"',
          environment: 'Production (read-only)',
          independence: 'Metrics come from production telemetry.',
          effects: 'Read-only.',
          authorization: 'Release operator',
          artifact: 'evidence/ev-2.json',
          phase: 'post-deploy',
          required: true,
          claims: ['CL-2'],
          rejects: ['FH-2'],
          status: 'pending',
        }],
      }),
      null,
      2,
    ));
    const postDeployRes = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: postDeployPlanPath });
    assert.equal(postDeployRes.allow, true);
    assert.equal(postDeployRes.planVerdict.postDeploy.status, 'pending');

    // Also allow clean change without a planPath
    const noPlan = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD' });
    assert.equal(noPlan.allow, true);
    assert.equal(noPlan.planVerdict, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks when tests are deleted (API + CLI exit 1) and honors opt-out flag', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b;\n');
    writeRel(dir, 'test/math.test.mjs', 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    unlinkSync(join(dir, 'test/math.test.mjs'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'delete test');

    const api = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD' });
    assert.equal(api.allow, false);
    assert.equal(api.verdict, 'block');
    assert.ok(api.blockers.some(b => b.code === 'DELETED_TESTS' && /test\/math\.test\.mjs/.test(b.message) && b.remediation.length > 0));

    const cli = runGateCli([dir, '--base', baseSha, '--head', 'HEAD']);
    assert.equal(cli.status, 1);
    assert.equal(cli.json.allow, false);
    assert.equal(cli.json.verdict, 'block');
    assert.ok(cli.json.blockers.some(b => b.code === 'DELETED_TESTS'));

    // Opt-out downgrades blocker to warning
    const allowedCli = runGateCli([dir, '--base', baseSha, '--head', 'HEAD', '--allow-deleted-tests']);
    assert.equal(allowedCli.status, 0);
    assert.equal(allowedCli.json.allow, true);
    assert.ok(allowedCli.json.warnings.some(w => w.code === 'DELETED_TESTS'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks when an authorization guard is removed (API + CLI exit 1)', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/routes/export.mjs', `export function handleExport(req, res) {
  if (!req.user || req.user.accountId !== req.params.accountId) return 403;
  return 200;
}
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'src/routes/export.mjs', `export function handleExport(req, res) {
  return 200;
}
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'remove auth guard');

    const api = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD' });
    assert.equal(api.allow, false);
    assert.equal(api.verdict, 'block');
    assert.ok(api.blockers.some(b => b.code === 'REMOVED_AUTH_GUARD'));

    const cli = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD']);
    assert.equal(cli.status, 1);
    assert.equal(cli.json.allow, false);
    assert.ok(cli.json.blockers.some(b => b.code === 'REMOVED_AUTH_GUARD'));

    // Opt-out allows with warning
    const optOut = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', blockOnRemovedAuthGuards: false });
    assert.equal(optOut.allow, true);
    assert.ok(optOut.warnings.some(w => w.code === 'REMOVED_AUTH_GUARD'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks destructive DDL without a deploy rehearsal plan and allows once a deploy rehearsal plan is provided', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'migrations/001_init.sql', 'CREATE TABLE invoices (id TEXT, legacy_total INTEGER);\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'migrations/002_drop_legacy.sql', 'ALTER TABLE invoices DROP COLUMN legacy_total;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'drop column');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    // 1. No plan -> blocked
    const cliNoPlan = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD']);
    assert.equal(cliNoPlan.status, 1);
    assert.equal(cliNoPlan.json.allow, false);
    assert.ok(cliNoPlan.json.blockers.some(b => b.code === 'DESTRUCTIVE_DDL_NO_DEPLOY_PLAN'));

    // 2. Plan with only a merge gate (no deploy rehearsed-it gate) -> still blocked
    const mergeOnlyPlan = writeRel(dir, 'merge-only-plan.json', JSON.stringify(buildValidPlan({ commit: headSha }), null, 2));
    const apiMergeOnly = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: mergeOnlyPlan });
    assert.equal(apiMergeOnly.allow, false);
    assert.ok(apiMergeOnly.blockers.some(b => b.code === 'DESTRUCTIVE_DDL_NO_DEPLOY_PLAN'));

    // 3. Plan with a valid passed deploy-phase rehearsed-it gate -> allowed
    const deployPlan = buildValidPlan({
      commit: headSha,
      extraClaims: [{
        id: 'CL-2',
        statement: 'Expand/contract migration applies cleanly on a populated disposable copy.',
        phase: 'deploy',
        priority: 'must-ship',
        requirements: ['DIFF-2'],
        failureHypotheses: ['FH-2'],
        gates: ['EV-2'],
      }],
      extraFailures: [{
        id: 'FH-2',
        statement: 'Dropping column breaks in-flight older instances.',
        origin: 'diff',
        claims: ['CL-2'],
        gates: ['EV-2'],
      }],
      extraGates: [{
        id: 'EV-2',
        title: 'Rehearse contract migration on populated copy after expand rollout',
        type: 'rehearsed-it',
        kind: 'migration-rehearsal',
        description: 'Applies migration to seeded SQLite copy and verifies post-expand queries.',
        command: 'node scripts/rehearse-migration.mjs',
        environment: 'Disposable seeded SQLite database',
        independence: 'Prior-version and post-version queries verified against seeded rows.',
        effects: 'Operates on disposable temp database only.',
        authorization: 'Release operator',
        artifact: 'evidence/ev-2.json',
        phase: 'deploy',
        required: true,
        disposable: true,
        scopePaths: ['migrations/002_drop_legacy.sql'],
        claims: ['CL-2'],
        rejects: ['FH-2'],
        status: 'passed',
        observedCommit: headSha,
        proof: 'Applied 002_drop_legacy.sql to 500 seeded rows in 8 ms; all post-expand queries passed.',
        boundary: 'SQLite copy of 500 rows; does not measure production lock queue duration.',
        telemetry: { durationMs: 8, exitCode: 0, queryCount: 4, errorLogs: 0, warnLogs: 0, spanCount: 0, outboundHosts: [] },
      }],
    });
    const deployPlanPath = writeRel(dir, 'deploy-plan.json', JSON.stringify(deployPlan, null, 2));

    const cliWithDeploy = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', deployPlanPath]);
    assert.equal(cliWithDeploy.status, 0, cliWithDeploy.stdout);
    assert.equal(cliWithDeploy.json.allow, true);
    assert.equal(cliWithDeploy.json.planVerdict.deploy.status, 'ready');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blocks plans with failed, stale, placeholder, swallowed-error, missing gates, or open merge-blocking capability gaps', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => Number(a) + Number(b);\n');
    git(dir, 'add', 'src/math.mjs');
    git(dir, 'commit', '-m', 'candidate');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    // A. Failed required merge gate
    const failedPlan = writeRel(dir, 'plans/failed.json', JSON.stringify(
      buildValidPlan({ commit: headSha, gateOverrides: { status: 'failed', proof: 'Expected 3, got 4.' } }),
      null,
      2,
    ));
    const resFailed = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', failedPlan]);
    assert.equal(resFailed.status, 1);
    assert.equal(resFailed.json.allow, false);
    assert.ok(resFailed.json.blockers.some(b => b.code === 'MERGE_GATE_FAILED'));

    // B. Stale gate (ran on earlier baseSha)
    const stalePlan = writeRel(dir, 'plans/stale.json', JSON.stringify(
      buildValidPlan({ commit: baseSha }),
      null,
      2,
    ));
    const resStale = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', stalePlan]);
    assert.equal(resStale.status, 1);
    assert.equal(resStale.json.allow, false);
    assert.ok(resStale.json.blockers.some(b => b.code === 'MERGE_GATE_STALE'));

    // C. Deceptive applicability cannot bypass staleness when scopePaths actually changed
    const deceptiveStalePlan = writeRel(dir, 'plans/deceptive-stale.json', JSON.stringify(
      buildValidPlan({
        commit: baseSha,
        gateOverrides: { applicability: 'Only comments changed after baseSha.' },
      }),
      null,
      2,
    ));
    const resDeceptive = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: deceptiveStalePlan });
    assert.equal(resDeceptive.allow, false);
    assert.ok(resDeceptive.blockers.some(b => b.code === 'MERGE_GATE_STALE' && /src\/math\.mjs/.test(b.message)));

    // D. Placeholder pass
    const placeholderPlan = writeRel(dir, 'plans/placeholder.json', JSON.stringify(
      buildValidPlan({ commit: headSha, gateOverrides: { proof: 'Passed.' } }),
      null,
      2,
    ));
    const resPlaceholder = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: placeholderPlan });
    assert.equal(resPlaceholder.allow, false);
    assert.ok(resPlaceholder.blockers.some(b => b.code === 'PLACEHOLDER_PASS'));

    // E. Swallowed error logs behind exit 0 (API + CLI)
    const swallowedPlan = writeRel(dir, 'plans/swallowed.json', JSON.stringify(
      buildValidPlan({
        commit: headSha,
        gateOverrides: {
          telemetry: { durationMs: 18, exitCode: 0, queryCount: 2, errorLogs: 3, warnLogs: 0, spanCount: 1, outboundHosts: [] },
        },
      }),
      null,
      2,
    ));
    const resSwallowed = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', swallowedPlan]);
    assert.equal(resSwallowed.status, 1);
    assert.equal(resSwallowed.json.allow, false);
    assert.ok(resSwallowed.json.blockers.some(b => b.code === 'SWALLOWED_ERROR_LOGS' && /3 error log/.test(b.message)));

    // F. Missing/unrun required merge gate
    const missingPlan = writeRel(dir, 'plans/missing.json', JSON.stringify(
      buildValidPlan({ commit: headSha, gateOverrides: { status: 'planned', observedCommit: undefined } }),
      null,
      2,
    ));
    const resMissing = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: missingPlan });
    assert.equal(resMissing.allow, false);
    assert.ok(resMissing.blockers.some(b => b.code === 'MERGE_GATE_MISSING'));

    // G. Open merge-blocking capability gap
    const gapPlan = writeRel(dir, 'plans/gap.json', JSON.stringify(
      buildValidPlan({
        commit: headSha,
        capabilityGaps: [{
          id: 'CG-1',
          capability: 'isolated-database',
          status: 'open',
          impact: 'No isolated test database exists to verify query behavior.',
          blocksGates: ['EV-1'],
          bootstrap: 'Add an ephemeral SQLite fixture.',
        }],
      }),
      null,
      2,
    ));
    const resGap = runVerificationGate({ repoDir: dir, base: baseSha, head: 'HEAD', planPath: gapPlan });
    assert.equal(resGap.allow, false);
    assert.ok(resGap.blockers.some(b => b.code === 'OPEN_CAPABILITY_GAP' && /CG-1/.test(b.message)));

    // H. Structurally invalid plan (and JSON `null` plan) emits JSON block verdict (exit 1) without leaking host paths
    const invalidPlan = writeRel(dir, 'plans/invalid.json', JSON.stringify({ version: 2, claims: [] }, null, 2));
    const resInvalid = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', invalidPlan]);
    assert.equal(resInvalid.status, 1);
    assert.equal(resInvalid.json.allow, false);
    assert.ok(resInvalid.json.blockers.some(b => b.code === 'PLAN_INVALID'));
    assert.ok(resInvalid.json.blockers.every(b => !b.remediation.includes(dir)), 'remediation should not leak absolute repo path');

    const nullPlan = writeRel(dir, 'plans/null.json', 'null\n');
    const resNull = runGateCli(['--repo', dir, '--base', baseSha, '--head', 'HEAD', '--plan', nullPlan]);
    assert.equal(resNull.status, 1);
    assert.equal(resNull.json.allow, false);
    assert.ok(resNull.json.blockers.some(b => b.code === 'PLAN_INVALID'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supports working-tree mode: catches uncommitted deletions and scoped uncommitted edits while carrying forward untouched scopes', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a + b;\n');
    writeRel(dir, 'src/other.mjs', 'export const id = x => x;\n');
    writeRel(dir, 'README.md', '# Demo\n');
    writeRel(dir, 'test/math.test.mjs', 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'README.md', '# Demo updated\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-m', 'docs only');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    // Plan written inside the repo (untracked) with EV-1 scoped to src/math.mjs observed at HEAD
    const headPlanPath = writeRel(dir, 'evidence-plan.json', JSON.stringify(
      buildValidPlan({ commit: headSha, gateOverrides: { scopePaths: ['src/math.mjs'] } }),
      null,
      2,
    ));

    // 1. Clean working tree (ignoring the plan file itself) uses HEAD and allows
    const cleanWt = runGateCli(['--repo', dir, '--working-tree', '--plan', headPlanPath]);
    assert.equal(cleanWt.status, 0, cleanWt.stdout);
    assert.equal(cleanWt.json.allow, true);
    assert.equal(cleanWt.json.scanSummary.commit, headSha);

    // 2. Uncommitted edit outside EV-1.scopePaths (src/other.mjs) still carries EV-1 forward cleanly
    writeRel(dir, 'src/other.mjs', 'export const id = x => x ?? null;\n');
    const untouchedScopeWt = runGateCli(['--repo', dir, '--working-tree', '--plan', headPlanPath]);
    assert.equal(untouchedScopeWt.status, 0, untouchedScopeWt.stdout);
    assert.equal(untouchedScopeWt.json.allow, true);
    assert.equal(untouchedScopeWt.json.scanSummary.commit, 'working-tree');
    assert.equal(untouchedScopeWt.json.planVerdict.merge.status, 'ready');

    // 3. Uncommitted edit INSIDE EV-1.scopePaths (src/math.mjs) invalidates the HEAD-observed gate!
    writeRel(dir, 'src/math.mjs', 'export const add = (a, b) => a - b;\n');
    const staleHeadWt = runGateCli(['--repo', dir, '--working-tree', '--plan', headPlanPath]);
    assert.equal(staleHeadWt.status, 1, staleHeadWt.stdout);
    assert.equal(staleHeadWt.json.allow, false);
    assert.equal(staleHeadWt.json.scanSummary.commit, 'working-tree');
    assert.ok(staleHeadWt.json.blockers.some(b => b.code === 'MERGE_GATE_STALE' && /src\/math\.mjs/.test(b.message)));

    // 4. Gate observed at earlier baseSha also catches uncommitted edit to src/math.mjs
    //    even though baseSha..HEAD only touched README.md!
    const basePlanPath = writeRel(dir, 'plans/base-plan.json', JSON.stringify(
      buildValidPlan({ commit: baseSha, gateOverrides: { scopePaths: ['src/math.mjs'] } }),
      null,
      2,
    ));
    const staleBaseWt = runVerificationGate({ repoDir: dir, workingTree: true, planPath: basePlanPath });
    assert.equal(staleBaseWt.allow, false);
    assert.ok(staleBaseWt.blockers.some(b => b.code === 'MERGE_GATE_STALE' && /src\/math\.mjs/.test(b.message)));

    // 5. Optional deploy gate with swallowed error logs emits warning (not blocker)
    const optDeployPlanPath = writeRel(dir, 'plans/opt-deploy.json', JSON.stringify(
      buildValidPlan({
        commit: headSha,
        gateOverrides: { scopePaths: ['README.md'] },
        extraClaims: [{
          id: 'CL-2',
          statement: 'Deploy copy checks cleanly.',
          phase: 'deploy',
          priority: 'nice-to-have',
          requirements: ['DIFF-2'],
          failureHypotheses: ['FH-2'],
          gates: ['EV-2', 'EV-3'],
        }],
        extraFailures: [{
          id: 'FH-2',
          statement: 'Optional probe logs an error.',
          origin: 'diff',
          claims: ['CL-2'],
          gates: ['EV-2', 'EV-3'],
        }],
        extraGates: [
          {
            id: 'EV-2',
            title: 'Required deploy rehearsal passes cleanly',
            type: 'rehearsed-it',
            kind: 'deploy-rehearsal',
            description: 'Rehearses deploy cleanly.',
            command: 'echo ok',
            environment: 'Disposable copy',
            independence: 'Seeded fixture checks.',
            effects: 'Disposable temp DB.',
            authorization: 'Release operator',
            artifact: 'evidence/ev-2.json',
            phase: 'deploy',
            required: true,
            scopePaths: ['README.md'],
            claims: ['CL-2'],
            rejects: ['FH-2'],
            status: 'passed',
            observedCommit: headSha,
            proof: 'Rehearsal succeeded across 10 rows with 0 errors.',
            boundary: 'Local fixture only.',
            telemetry: { durationMs: 5, exitCode: 0, queryCount: 1, errorLogs: 0, warnLogs: 0, spanCount: 0, outboundHosts: [] },
          },
          {
            id: 'EV-3',
            title: 'Optional deploy telemetry probe',
            type: 'measured-it',
            kind: 'deploy-probe',
            description: 'Optional deploy telemetry probe.',
            command: 'echo ok',
            environment: 'Disposable copy',
            independence: 'Seeded fixture checks.',
            effects: 'Disposable temp DB.',
            authorization: 'Release operator',
            artifact: 'evidence/ev-3.json',
            phase: 'deploy',
            required: false,
            scopePaths: ['README.md'],
            claims: ['CL-2'],
            rejects: ['FH-2'],
            status: 'passed',
            observedCommit: headSha,
            proof: 'Optional probe finished in 6 ms across 10 rows.',
            boundary: 'Local fixture only.',
            telemetry: { durationMs: 6, exitCode: 0, queryCount: 1, errorLogs: 1, warnLogs: 0, spanCount: 0, outboundHosts: [] },
          },
        ],
      }),
      null,
      2,
    ));
    const optDeployRes = runVerificationGate({ repoDir: dir, workingTree: true, planPath: optDeployPlanPath });
    assert.equal(optDeployRes.allow, true, JSON.stringify(optDeployRes.blockers));
    assert.ok(optDeployRes.warnings.some(w => w.code === 'OPTIONAL_SWALLOWED_ERROR_LOGS' && /EV-3/.test(w.message)));

    // 6. Uncommitted test deletion in working tree -> blocked
    unlinkSync(join(dir, 'test/math.test.mjs'));
    const blocked = runGateCli(['--repo', dir, '--working-tree']);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.json.allow, false);
    assert.ok(blocked.json.blockers.some(b => b.code === 'DELETED_TESTS'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('returns exit code 2 (and throws InvalidInputError) on invalid inputs', () => {
  const nonGitDir = mkdtempSync(join(tmpdir(), 'vp-nongit-'));
  const repoDir = makeTempRepo();
  try {
    writeRel(repoDir, 'src/index.mjs', 'export const ok = true;\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', 'init');
    const badJsonPath = writeRel(repoDir, 'bad.json', '{ not valid json');

    // Non-existent repo
    assert.throws(() => runVerificationGate({ repoDir: join(nonGitDir, 'missing') }), InvalidInputError);
    const missingRepoCli = runGateCli(['--repo', join(nonGitDir, 'missing')]);
    assert.equal(missingRepoCli.status, 2);
    assert.equal(missingRepoCli.stdout, '');
    assert.ok(missingRepoCli.stderr.length > 0);

    // Non-Git directory
    const nonGitCli = runGateCli(['--repo', nonGitDir]);
    assert.equal(nonGitCli.status, 2);

    // Missing plan file
    const missingPlanCli = runGateCli(['--repo', repoDir, '--plan', join(repoDir, 'nope.json')]);
    assert.equal(missingPlanCli.status, 2);

    // Corrupt JSON plan file
    const corruptPlanCli = runGateCli(['--repo', repoDir, '--plan', badJsonPath]);
    assert.equal(corruptPlanCli.status, 2);

    // Unknown CLI option
    const badFlagCli = runGateCli(['--repo', repoDir, '--definitely-invalid']);
    assert.equal(badFlagCli.status, 2);

    // Help exits 0
    const helpCli = runGateCli(['--help']);
    assert.equal(helpCli.status, 0);
    assert.match(helpCli.stdout, /usage:/i);
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('automated-systems guide upholds security and documentation invariants', () => {
  const docs = readFileSync(DOCS_FILE, 'utf8');
  assert.match(docs, /verification-plan mcp/);
  assert.match(docs, /--auto-probe/);
  assert.match(docs, /--proxy/);
  assert.match(docs, /--block-egress/);
  assert.match(docs, /\beval\b/);
  assert.match(docs, /\brehearse\b/);
  assert.match(docs, /integrations\/modulator\/verification-gate\.mjs/);
  assert.match(docs, /pr-sync/);
  assert.match(docs, /policy-gate/);
  assert.doesNotMatch(docs, /integrations\/github\/verification-gate\.yml|GitHub Actions/);
  // No host-local path leaks
  assert.doesNotMatch(docs, /\/Users\/|[A-Z]:\\/);
});
