import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assessPlan,
  CAPABILITY_GAP_STATUSES,
  CAPABILITY_KINDS,
  CHANGE_CATEGORIES,
  CHANGE_STATUSES,
  commandProblem,
  EXCLUSION_REASONS,
  FAILURE_ORIGINS,
  observationGap,
  orderGates,
  PHASES,
  PRIORITIES,
  RECEIPT_TYPES,
  renderMarkdownReceipts,
  renderPlan,
  stalenessIssue,
  STATUSES,
  SUBJECT_MODES,
  telemetryAnomalies,
  validatePlan,
} from '../src/index.mjs';

const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const plan = () => read('examples/invoice-export/plan.json');
const messages = (value, opts) => validatePlan(value, opts).problems.map(({ at, message }) => `${at}: ${message}`);

test('accepts the example plans and the diff-aware live plan', () => {
  assert.deepEqual(messages(plan()), []);
  assert.deepEqual(messages(read('examples/invoice-export/filled.json')), []);
  const diffPlan = read('examples/invoice-export-live/diff-plan.json');
  assert.deepEqual(messages(diffPlan, { strict: true }), []);
});

test('reports every deliberate mistake in the broken example', () => {
  const found = messages(read('examples/invoice-export/broken.json')).join('\n');
  for (const expected of [/CL-3: no required gate would reject FH-3/, /CL-1: a must-ship claim cannot carry a fallback/,
    /EV-4: command restores tracked files/, /EV-2: artifact must be a relative path/, /CL-5: is a post-deploy claim but EV-5 runs at merge/]) assert.match(found, expected);
});

test('an optional gate does not count as proof of a claim', () => {
  const value = plan();
  value.gates[2].required = false;
  assert.deepEqual(messages(value), ['CL-3: needs at least one required gate', 'CL-3: no required gate would reject FH-3']);
});

test('a one-way link is not coverage', () => {
  const value = plan();
  value.gates[0].claims.push('CL-2');
  assert.deepEqual(messages(value), ['EV-1: claims names CL-2, but CL-2.gates does not name EV-1']);
});

test('malformed input returns problems instead of throwing', () => {
  for (const value of [null, [], {}, { version: 2, claims: [null], failureHypotheses: 'x', gates: [{ id: 'EV-1' }] }]) {
    assert.equal(validatePlan(value).ok, false);
  }
});

test('finds commands that can report the wrong result', () => {
  for (const command of ['make && git checkout -- dist/', 'git restore dist', 'git -C app restore --staged --worktree dist', '! grep -q old src/a.mjs', 'cd a && ! rg old']) {
    assert.notEqual(commandProblem(command), null, command);
  }
  for (const command of ['git checkout main', 'git restore --staged dist', 'rg old src; test $? -eq 1', 'node --test --test-name-pattern "git checkout -- x"', '[ ! -e out ]']) {
    assert.equal(commandProblem(command), null, command);
  }
});

test('a pass that only says it passed is a gap', () => {
  const gate = { status: 'passed', proof: 'Four rows matched.', boundary: 'One currency.' };
  assert.equal(observationGap(gate), null);
  assert.match(observationGap({ ...gate, proof: 'Passed.' }), /what was seen/);
  assert.match(observationGap({ ...gate, boundary: '' }), /what it does not show/);
  assert.equal(observationGap({ status: 'failed' }), null);
});

test('an earlier result needs a substantive reason or clean scope to apply to a later commit', () => {
  const gate = { status: 'passed', observedCommit: 'aaaaaaaaaa', scopePaths: ['src/export.mjs'] };
  assert.equal(stalenessIssue(gate, 'aaaaaaaaaa'), null);
  assert.match(stalenessIssue(gate, 'bbbbbbbbbb'), /nothing says why/);
  assert.match(stalenessIssue({ ...gate, applicability: 'ok' }, 'bbbbbbbbbb'), /does not explain/);
  assert.match(stalenessIssue({ ...gate, applicability: 'still fine' }, 'bbbbbbbbbb'), /does not explain/);
  assert.equal(stalenessIssue({ ...gate, applicability: 'Only a comment changed.' }, 'bbbbbbbbbb'), null);
  assert.match(stalenessIssue({ status: 'passed' }, 'bbbbbbbbbb'), /does not record the commit/);

  // Scope-aware staleness across changedFiles
  assert.equal(stalenessIssue(gate, 'bbbbbbbbbb', { changedFiles: ['README.md'] }), null);
  assert.match(stalenessIssue(gate, 'bbbbbbbbbb', { changedFiles: ['src/export.mjs'] }), /scoped file\(s\) changed/);
});

test('puts unresolved checks first, empty passes and telemetry anomalies next, and later phases last', () => {
  const filled = read('examples/invoice-export/filled.json');
  const commit = filled.gates[0].observedCommit;
  assert.deepEqual(orderGates(filled, commit).map(gate => gate.id), ['EV-3', 'EV-4', 'EV-2', 'EV-1', 'EV-5']);

  const withSwallowedErr = structuredClone(filled);
  withSwallowedErr.gates[0].telemetry = { errorLogs: 2, durationMs: 10 };
  assert.deepEqual(telemetryAnomalies(withSwallowedErr.gates[0]), ['passed while emitting 2 error log(s)']);
});

test('diff-review mode allows omitting spec, context.path, and ownerStep while enforcing new sections', () => {
  const value = read('examples/invoice-export-live/diff-plan.json');
  value.subject.mode = 'diff-review';
  delete value.spec;
  assert.deepEqual(messages(value), []);

  // Invalid excludedChecks / capabilityGaps / falsified / changeReceipts
  const bad = structuredClone(value);
  bad.excludedChecks.push({ id: 'EX-9', category: 'dup', reason: 'already-covered', explanation: 'Covered.' });
  bad.capabilityGaps.push({ id: 'CG-9', capability: 'isolated-database', status: 'accepted-limit', impact: 'No DB.' });
  bad.changeReceipts.push({ id: 'CR-9', category: 'scope-drift', status: 'attention', summary: 'Extra file', gates: ['EV-999'] });
  bad.gates[0].falsified = { observed: true, fault: 'ok', result: 'passed' };
  const found = messages(bad).join('\n');
  assert.match(found, /EX-9: coveredBy is required/);
  assert.match(found, /CG-9: rationale is required/);
  assert.match(found, /CR-9: gates names unknown EV-999/);
  assert.match(found, /EV-1: falsified\.fault must describe/);
  assert.match(found, /EV-1: falsified\.result must state/);
});

test('assessPlan and renderers separate merge readiness, deployment safety, and post-deploy watch', () => {
  const diffPlan = read('examples/invoice-export-live/diff-plan.json');
  const commit = '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05';
  const verdict = assessPlan(diffPlan, { commit });
  assert.equal(verdict.merge.status, 'ready');
  assert.equal(verdict.deploy.status, 'pending');
  assert.equal(verdict.postDeploy.status, 'pending');
  assert.equal(verdict.excludedChecks.total, 3);
  assert.equal(verdict.capabilityGaps.bootstrapped, 1);

  const md = renderMarkdownReceipts(diffPlan, { commit });
  assert.match(md, /<!-- verification-planning:receipts -->/);
  assert.match(md, /Merge readiness.*`ready`/);
  assert.match(md, /Deployment safety.*`pending`/);
  assert.match(md, /Excluded \/ low-value checks \(3\)/);

  const text = renderPlan(diffPlan, { commit });
  assert.match(text, /VERDICT\s+merge=ready\s+deploy=pending/);
  assert.match(text, /EXCLUDED \/ LOW-VALUE CHECKS/);
});

test('the schema lists the exact same values as the code', () => {
  const schema = read('schema/evidence-plan.schema.json');
  const { $defs, properties } = schema;
  assert.deepEqual(properties.subject.properties.mode.enum, SUBJECT_MODES);
  assert.deepEqual($defs.gate.properties.type.enum, RECEIPT_TYPES.map(type => type.id));
  assert.deepEqual($defs.gate.properties.status.enum, STATUSES);
  assert.deepEqual($defs.claim.properties.phase.enum, PHASES);
  assert.deepEqual($defs.claim.properties.priority.enum, PRIORITIES);
  assert.deepEqual($defs.failureHypothesis.properties.origin.enum, FAILURE_ORIGINS);
  assert.deepEqual($defs.changeReceipt.properties.category.enum, CHANGE_CATEGORIES);
  assert.deepEqual($defs.changeReceipt.properties.status.enum, CHANGE_STATUSES);
  assert.deepEqual($defs.excludedCheck.properties.reason.enum, EXCLUSION_REASONS);
  assert.deepEqual($defs.capabilityGap.properties.capability.enum, CAPABILITY_KINDS);
  assert.deepEqual($defs.capabilityGap.properties.status.enum, CAPABILITY_GAP_STATUSES);
});
