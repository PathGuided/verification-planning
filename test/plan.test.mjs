import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  commandProblem, observationGap, orderGates, PHASES, PRIORITIES, RECEIPT_TYPES, stalenessIssue, STATUSES, validatePlan,
} from '../src/index.mjs';

const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const plan = () => read('examples/invoice-export/plan.json');
const messages = value => validatePlan(value).problems.map(({ at, message }) => `${at}: ${message}`);

test('accepts the example plan and its filled copy', () => {
  assert.deepEqual(messages(plan()), []);
  assert.deepEqual(messages(read('examples/invoice-export/filled.json')), []);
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

test('an earlier result needs a stated reason to apply to a later commit', () => {
  const gate = { status: 'passed', observedCommit: 'aaaaaaaaaa' };
  assert.equal(stalenessIssue(gate, 'aaaaaaaaaa'), null);
  assert.match(stalenessIssue(gate, 'bbbbbbbbbb'), /nothing says why/);
  assert.equal(stalenessIssue({ ...gate, applicability: 'Only a comment changed.' }, 'bbbbbbbbbb'), null);
  assert.match(stalenessIssue({ status: 'passed' }, 'bbbbbbbbbb'), /does not record the commit/);
});

test('puts unresolved checks first, empty passes next and later phases last', () => {
  const filled = read('examples/invoice-export/filled.json');
  const commit = filled.gates[0].observedCommit;
  assert.deepEqual(orderGates(filled, commit).map(gate => gate.id), ['EV-3', 'EV-4', 'EV-2', 'EV-1', 'EV-5']);
});

test('the schema lists the same values as the code', () => {
  const { $defs } = read('schema/evidence-plan.schema.json');
  assert.deepEqual($defs.gate.properties.type.enum, RECEIPT_TYPES.map(type => type.id));
  assert.deepEqual($defs.gate.properties.status.enum, STATUSES);
  assert.deepEqual($defs.claim.properties.phase.enum, PHASES);
  assert.deepEqual($defs.claim.properties.priority.enum, PRIORITIES);
});
