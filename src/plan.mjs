import { receiptType, RECEIPT_TYPES } from './receipt-types.mjs';

export const PHASES = Object.freeze(['merge', 'deploy', 'post-deploy']);
export const PRIORITIES = Object.freeze(['must-ship', 'important', 'nice-to-have']);
export const RISKS = Object.freeze(['low', 'medium', 'high', 'critical']);
export const REVERSIBILITY = Object.freeze(['easy', 'moderate', 'hard', 'irreversible']);
export const UNCERTAINTY = Object.freeze(['low', 'medium', 'high']);
export const QA_MODES = Object.freeze(['automated', 'automated-with-exploration-output', 'blocked-automation-gap']);
export const STATUSES = Object.freeze(['planned', 'passed', 'failed', 'blocked', 'stale', 'pending']);

const POSTURE_LISTS = ['changeTypes', 'boundaries', 'impacts', 'requiredLayers', 'independence', 'environments'];
const GATE_TEXT = ['kind', 'description', 'command', 'environment', 'independence', 'effects', 'authorization'];

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isHostPath = value => typeof value === 'string' && /^(?:[\\/]|~|[A-Za-z]:[\\/])/.test(value);
const list = value => (Array.isArray(value) ? value : []);
const unquoted = command => command.replace(/'[^']*'|"[^"]*"/g, '""');

/** Why a command can report the wrong result, or null. Reads the text; never runs it. */
export function commandProblem(command) {
  const text = unquoted(command);
  if (/\bgit\s+(?:-C\s+\S+\s+)?checkout\s+(?:[^\n;|&]*\s)?--(?:\s|$)/.test(text)) return 'restores tracked files, which can hide what the check changed';
  for (const match of text.matchAll(/\bgit\s+(?:-C\s+\S+\s+)?restore\s+([^\n;|&]+)/g)) {
    const args = match[1].trim().split(/\s+/);
    const stagedOnly = args.some(arg => arg === '--staged' || arg === '-S') && !args.some(arg => arg === '--worktree' || arg === '-W');
    if (!stagedOnly) return 'restores tracked files, which can hide what the check changed';
  }
  if (/(?:^|[;&|\n(])\s*!\s*(?:rg|grep)\b/.test(text)) return 'uses `! grep` for absence, which also passes when the file is missing; test for exit status 1';
  return null;
}

/**
 * Check a plan's structure and links. Returns every problem found, so one pass
 * can fix them all. A valid plan is well formed; it can still be the wrong plan.
 */
export function validatePlan(plan) {
  const problems = [];
  const add = (at, message) => problems.push({ at, message });
  if (!isObject(plan)) return { ok: false, problems: [{ at: 'plan', message: 'must be a JSON object' }], counts: null };

  const oneOf = (value, allowed, at) => { if (!allowed.includes(value)) add(at, `must be one of ${allowed.join(', ')}`); };
  if (plan.version !== 2) add('version', 'must be 2');
  for (const [at, value] of [['spec', plan.spec], ['context.path', plan.context?.path]]) {
    if (!isText(value)) add(at, 'is required');
    else if (isHostPath(value)) add(at, 'must be a relative path');
  }

  if (!isObject(plan.posture)) add('posture', 'is required');
  else {
    oneOf(plan.posture.risk, RISKS, 'posture.risk');
    oneOf(plan.posture.reversibility, REVERSIBILITY, 'posture.reversibility');
    oneOf(plan.posture.uncertainty, UNCERTAINTY, 'posture.uncertainty');
    oneOf(plan.posture.qaMode, QA_MODES, 'posture.qaMode');
    if (!isText(plan.posture.rationale)) add('posture.rationale', 'is required');
    for (const key of POSTURE_LISTS) if (!Array.isArray(plan.posture[key])) add(`posture.${key}`, 'must be an array');
  }

  const index = (items, name, prefix) => {
    const map = new Map();
    if (!Array.isArray(items) || !items.length) add(name, 'must be a non-empty array');
    for (const [position, item] of list(items).entries()) {
      const at = `${name}[${position}]`;
      if (!isObject(item)) add(at, 'must be an object');
      else if (typeof item.id !== 'string' || !new RegExp(`^${prefix}-[1-9]\\d*$`).test(item.id)) add(at, `needs an id such as ${prefix}-1`);
      else if (map.has(item.id)) add(item.id, 'is used more than once');
      else map.set(item.id, item);
    }
    return map;
  };
  const claims = index(plan.claims, 'claims', 'CL');
  const failures = index(plan.failureHypotheses, 'failureHypotheses', 'FH');
  const gates = index(plan.gates, 'gates', 'EV');

  // Links must exist and point both ways: a one-way link reads as coverage that nothing provides.
  const link = (from, key, targets, backKey) => {
    if (!list(from[key]).length) add(from.id, `${key} must name at least one item`);
    for (const id of list(from[key])) {
      const target = targets.get(id);
      if (!target) add(from.id, `${key} names unknown ${id}`);
      else if (!list(target[backKey]).includes(from.id)) add(from.id, `${key} names ${id}, but ${id}.${backKey} does not name ${from.id}`);
    }
  };

  const requirements = new Set();
  for (const claim of claims.values()) {
    if (!isText(claim.statement)) add(claim.id, 'statement is required');
    oneOf(claim.phase, PHASES, `${claim.id}.phase`);
    if (claim.priority !== undefined) oneOf(claim.priority, PRIORITIES, `${claim.id}.priority`);
    if (claim.fallback !== undefined) {
      if (!isText(claim.fallback) || claim.fallback.length > 900) add(claim.id, 'fallback must be 1 to 900 characters');
      if (claim.priority === 'must-ship') add(claim.id, 'a must-ship claim cannot carry a fallback');
    }
    if (!list(claim.requirements).length) add(claim.id, 'requirements must name at least one item');
    for (const id of list(claim.requirements)) isText(id) ? requirements.add(id) : add(claim.id, 'requirements must be non-empty strings');
    link(claim, 'failureHypotheses', failures, 'claims');
    link(claim, 'gates', gates, 'claims');

    const own = list(claim.gates).map(id => gates.get(id)).filter(Boolean);
    for (const gate of own) {
      if (gate.phase !== claim.phase) add(claim.id, `is a ${claim.phase} claim but ${gate.id} runs at ${gate.phase}; split the claim`);
      if (!list(gate.rejects).some(id => list(claim.failureHypotheses).includes(id))) add(claim.id, `${gate.id} rejects none of its failures`);
    }
    const required = own.filter(gate => gate.required === true);
    if (!required.length) add(claim.id, 'needs at least one required gate');
    for (const id of list(claim.failureHypotheses)) {
      if (!required.some(gate => list(gate.rejects).includes(id))) add(claim.id, `no required gate would reject ${id}`);
    }
  }

  for (const failure of failures.values()) {
    if (!isText(failure.statement)) add(failure.id, 'statement is required');
    link(failure, 'claims', claims, 'failureHypotheses');
    link(failure, 'gates', gates, 'rejects');
  }

  for (const gate of gates.values()) {
    for (const key of GATE_TEXT) if (!isText(gate[key])) add(gate.id, `${key} is required`);
    oneOf(gate.phase, PHASES, `${gate.id}.phase`);
    if (typeof gate.required !== 'boolean') add(gate.id, 'required must be true or false');
    if (gate.type !== undefined && !receiptType(gate.type)) add(gate.id, `type must be one of ${RECEIPT_TYPES.map(type => type.id).join(', ')}`);
    if (gate.title !== undefined) {
      if (!isText(gate.title) || gate.title.trim().length > 160) add(gate.id, 'title must be 1 to 160 characters');
      else if (/^(?:EV|CL|FH|AC)-\d+$/i.test(gate.title.trim())) add(gate.id, 'title must describe the behavior, not repeat an id');
    }
    const problem = isText(gate.command) ? commandProblem(gate.command) : null;
    if (problem) add(gate.id, `command ${problem}`);
    const artifacts = Array.isArray(gate.artifact) ? gate.artifact : [gate.artifact];
    if (!artifacts.length || !artifacts.every(isText)) add(gate.id, 'artifact must name at least one path');
    else if (artifacts.some(isHostPath)) add(gate.id, 'artifact must be a relative path');
    if (!Number.isInteger(gate.ownerStep) || gate.ownerStep < 1) add(gate.id, 'ownerStep must be a positive integer');
    if (gate.authorStep !== undefined && (!Number.isInteger(gate.authorStep) || gate.authorStep < 1 || gate.authorStep >= gate.ownerStep)) add(gate.id, 'authorStep must be a positive integer earlier than ownerStep');
    if (gate.timeout !== undefined && (!Number.isInteger(gate.timeout) || gate.timeout < 1 || gate.timeout > 3600)) add(gate.id, 'timeout must be 1 to 3600 seconds');
    if (gate.status !== undefined) oneOf(gate.status, STATUSES, `${gate.id}.status`);
    link(gate, 'claims', claims, 'gates');
    link(gate, 'rejects', failures, 'gates');
  }
  if (claims.size && ![...claims.values()].some(claim => claim.phase === 'merge')) add('claims', 'at least one claim must be decided at merge');

  return {
    ok: problems.length === 0,
    problems,
    counts: { requirements: requirements.size, claims: claims.size, failureHypotheses: failures.size, gates: gates.size },
  };
}
