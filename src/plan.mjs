import { receiptType, RECEIPT_TYPES } from './receipt-types.mjs';
import { isPlaceholder, observationGap } from './receipts.mjs';

export const PHASES = Object.freeze(['merge', 'deploy', 'post-deploy']);
export const PRIORITIES = Object.freeze(['must-ship', 'important', 'nice-to-have']);
export const RISKS = Object.freeze(['low', 'medium', 'high', 'critical']);
export const REVERSIBILITY = Object.freeze(['easy', 'moderate', 'hard', 'irreversible']);
export const UNCERTAINTY = Object.freeze(['low', 'medium', 'high']);
export const QA_MODES = Object.freeze(['automated', 'automated-with-exploration-output', 'blocked-automation-gap']);
export const STATUSES = Object.freeze(['planned', 'passed', 'failed', 'blocked', 'stale', 'pending']);
export const SUBJECT_MODES = Object.freeze(['pre-code', 'diff-review', 'spec-and-diff']);
export const FAILURE_ORIGINS = Object.freeze(['spec', 'diff', 'context', 'incident']);
export const CHANGE_CATEGORIES = Object.freeze([
  'scope-drift',
  'test-integrity',
  'new-dependencies',
  'permissions-and-auth',
  'env-and-config',
  'network-and-egress',
  'schema-and-migrations',
  'undelivered-scope',
  'preexisting-failures',
]);
export const CHANGE_STATUSES = Object.freeze(['clean', 'attention', 'blocked', 'not-checked']);
export const EXCLUSION_REASONS = Object.freeze([
  'inapplicable-boundary',
  'low-value-presentation',
  'already-covered',
  'hypothetical-risk',
  'design-enforced',
  'ci-or-operator-owned',
  'redundant-layer',
  'disposable-data',
]);
export const CAPABILITY_KINDS = Object.freeze([
  'isolated-database',
  'http-boundary-harness',
  'browser-harness',
  'structured-logs',
  'query-telemetry',
  'trace-collector',
  'egress-capture',
  'fault-injection',
  'migration-rehearsal',
  'casework-adapter',
  'other',
]);
export const CAPABILITY_GAP_STATUSES = Object.freeze(['open', 'bootstrapped', 'accepted-limit']);

const POSTURE_LISTS = ['changeTypes', 'boundaries', 'impacts', 'requiredLayers', 'independence', 'environments'];
const GATE_TEXT = ['kind', 'description', 'command', 'environment', 'independence', 'effects', 'authorization'];
const HIGH_DISCRIMINATION_TYPES = new Set(['tried-to-break-it', 'compared-it', 'rehearsed-it']);
const DEPLOY_SIGNAL_RE = /\b(?:migrat|schema|ddl|deploy|rollout|rollback|infra|terraform|helm|docker|container|bucket|iam|permission|secret|env)\b/i;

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
 * can fix them all, plus quality warnings (promoted to problems with `strict: true`).
 * A valid plan is well formed; it can still be the wrong plan.
 */
export function validatePlan(plan, { strict = false } = {}) {
  const problems = [];
  const warnings = [];
  const add = (at, message) => problems.push({ at, message });
  const warn = (at, message) => (strict ? problems : warnings).push({ at, message });
  if (!isObject(plan)) return { ok: false, problems: [{ at: 'plan', message: 'must be a JSON object' }], warnings: [], counts: null };

  const oneOf = (value, allowed, at) => { if (!allowed.includes(value)) add(at, `must be one of ${allowed.join(', ')}`); };
  if (plan.version !== 2) add('version', 'must be 2');

  let subjectMode = 'pre-code';
  if (plan.subject !== undefined) {
    if (!isObject(plan.subject)) add('subject', 'must be an object');
    else {
      oneOf(plan.subject.mode, SUBJECT_MODES, 'subject.mode');
      if (SUBJECT_MODES.includes(plan.subject.mode)) subjectMode = plan.subject.mode;
      for (const field of ['base', 'head', 'repository']) {
        if (plan.subject[field] !== undefined && !isText(plan.subject[field])) add(`subject.${field}`, 'must be a non-empty string');
      }
    }
  }

  const diffOnly = subjectMode === 'diff-review';
  const diffAware = subjectMode === 'diff-review' || subjectMode === 'spec-and-diff';

  if (plan.spec !== undefined || !diffOnly) {
    if (!isText(plan.spec)) add('spec', 'is required');
    else if (isHostPath(plan.spec)) add('spec', 'must be a relative path');
  }

  if (!isObject(plan.context)) add('context.path', 'is required');
  else if (plan.context.path !== undefined) {
    if (!isText(plan.context.path)) add('context.path', 'is required');
    else if (isHostPath(plan.context.path)) add('context.path', 'must be a relative path');
  } else if (!(diffAware && isText(plan.context.summary))) {
    add('context.path', 'is required');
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

  const index = (items, name, prefix, { required = true } = {}) => {
    const map = new Map();
    if (items === undefined && !required) return map;
    if (!Array.isArray(items) || (required && !items.length)) add(name, required ? 'must be a non-empty array' : 'must be an array');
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
  const changeReceipts = index(plan.changeReceipts, 'changeReceipts', 'CR', { required: false });
  const excludedChecks = index(plan.excludedChecks, 'excludedChecks', 'EX', { required: false });
  const capabilityGaps = index(plan.capabilityGaps, 'capabilityGaps', 'CG', { required: false });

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
    if (failure.origin !== undefined) oneOf(failure.origin, FAILURE_ORIGINS, `${failure.id}.origin`);
    link(failure, 'claims', claims, 'failureHypotheses');
    link(failure, 'gates', gates, 'rejects');
  }

  for (const gate of gates.values()) {
    for (const key of GATE_TEXT) if (!isText(gate[key])) add(gate.id, `${key} is required`);
    oneOf(gate.phase, PHASES, `${gate.id}.phase`);
    if (typeof gate.required !== 'boolean') add(gate.id, 'required must be true or false');
    if (gate.disposable !== undefined && typeof gate.disposable !== 'boolean') add(gate.id, 'disposable must be true or false');
    if (gate.type !== undefined) {
      if (!receiptType(gate.type)) add(gate.id, `type must be one of ${RECEIPT_TYPES.map(type => type.id).join(', ')}`);
    } else {
      warn(gate.id, 'type is omitted; assign one of the nine fixed receipt types');
    }
    if (gate.title !== undefined) {
      if (!isText(gate.title) || gate.title.trim().length > 160) add(gate.id, 'title must be 1 to 160 characters');
      else if (/^(?:EV|CL|FH|AC)-\d+$/i.test(gate.title.trim())) add(gate.id, 'title must describe the behavior, not repeat an id');
    } else {
      warn(gate.id, 'title is omitted; add a plain behavior title');
    }
    const problem = isText(gate.command) ? commandProblem(gate.command) : null;
    if (problem) add(gate.id, `command ${problem}`);
    const artifacts = Array.isArray(gate.artifact) ? gate.artifact : [gate.artifact];
    if (!artifacts.length || !artifacts.every(isText)) add(gate.id, 'artifact must name at least one path');
    else if (artifacts.some(path => isHostPath(path) || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes('..'))) {
      add(gate.id, 'artifact must be a relative path without parent traversal');
    }

    if (gate.scopePaths !== undefined) {
      if (!Array.isArray(gate.scopePaths) || !gate.scopePaths.length || !gate.scopePaths.every(isText)) {
        add(gate.id, 'scopePaths must be a non-empty array of relative paths');
      } else if (gate.scopePaths.some(isHostPath)) {
        add(gate.id, 'scopePaths must contain relative paths');
      }
    }

    if (gate.ownerStep !== undefined || !diffAware) {
      if (!Number.isInteger(gate.ownerStep) || gate.ownerStep < 1) add(gate.id, 'ownerStep must be a positive integer');
    }
    if (gate.authorStep !== undefined) {
      if (!Number.isInteger(gate.ownerStep) || gate.ownerStep < 1) add(gate.id, 'authorStep requires a valid ownerStep');
      else if (!Number.isInteger(gate.authorStep) || gate.authorStep < 1 || gate.authorStep >= gate.ownerStep) {
        add(gate.id, 'authorStep must be a positive integer earlier than ownerStep');
      }
    }
    if (gate.timeout !== undefined && (!Number.isInteger(gate.timeout) || gate.timeout < 1 || gate.timeout > 3600)) add(gate.id, 'timeout must be 1 to 3600 seconds');
    if (gate.status !== undefined) oneOf(gate.status, STATUSES, `${gate.id}.status`);

    if (gate.falsified !== undefined) {
      if (!isObject(gate.falsified)) add(gate.id, 'falsified must be an object');
      else {
        if (typeof gate.falsified.observed !== 'boolean') add(gate.id, 'falsified.observed must be true or false');
        if (!isText(gate.falsified.fault) || isPlaceholder(gate.falsified.fault)) add(gate.id, 'falsified.fault must describe the deliberate fault');
        if (!isText(gate.falsified.result) || (gate.falsified.observed && isPlaceholder(gate.falsified.result))) {
          add(gate.id, 'falsified.result must state what failure was observed');
        }
        if (gate.falsified.command !== undefined) {
          if (!isText(gate.falsified.command)) add(gate.id, 'falsified.command must be a non-empty string');
          else {
            const falsifyProblem = commandProblem(gate.falsified.command);
            if (falsifyProblem) add(gate.id, `falsified.command ${falsifyProblem}`);
          }
        }
      }
    }

    if (gate.telemetry !== undefined) {
      if (!isObject(gate.telemetry)) add(gate.id, 'telemetry must be an object');
      else {
        if (gate.telemetry.durationMs !== undefined && (typeof gate.telemetry.durationMs !== 'number' || !Number.isFinite(gate.telemetry.durationMs) || gate.telemetry.durationMs < 0)) {
          add(gate.id, 'telemetry.durationMs must be a non-negative number');
        }
        if (gate.telemetry.exitCode !== undefined && !Number.isInteger(gate.telemetry.exitCode)) {
          add(gate.id, 'telemetry.exitCode must be an integer');
        }
        for (const field of ['queryCount', 'errorLogs', 'warnLogs', 'spanCount']) {
          if (gate.telemetry[field] !== undefined && (!Number.isInteger(gate.telemetry[field]) || gate.telemetry[field] < 0)) {
            add(gate.id, `telemetry.${field} must be a non-negative integer`);
          }
        }
        if (gate.telemetry.outboundHosts !== undefined && (!Array.isArray(gate.telemetry.outboundHosts) || !gate.telemetry.outboundHosts.every(isText))) {
          add(gate.id, 'telemetry.outboundHosts must be an array of non-empty strings');
        }
        if (gate.telemetry.metrics !== undefined) {
          if (!isObject(gate.telemetry.metrics) || Object.values(gate.telemetry.metrics).some(v => typeof v !== 'number' || !Number.isFinite(v))) {
            add(gate.id, 'telemetry.metrics must map keys to finite numbers');
          }
        }
        if (gate.telemetry.artifact !== undefined) {
          if (!isText(gate.telemetry.artifact)) add(gate.id, 'telemetry.artifact must be a non-empty string');
          else if (isHostPath(gate.telemetry.artifact)) add(gate.id, 'telemetry.artifact must be a relative path');
        }
        if (gate.status === 'passed' && Number(gate.telemetry.errorLogs) > 0) {
          warn(gate.id, `passed with ${gate.telemetry.errorLogs} error log(s) observed in telemetry; inspect for swallowed failures`);
        }
      }
    }

    const gap = observationGap(gate);
    if (gap) warn(gate.id, `passed gate ${gap}`);

    link(gate, 'claims', claims, 'gates');
    link(gate, 'rejects', failures, 'gates');
  }

  for (const receipt of changeReceipts.values()) {
    oneOf(receipt.category, CHANGE_CATEGORIES, `${receipt.id}.category`);
    oneOf(receipt.status, CHANGE_STATUSES, `${receipt.id}.status`);
    if (!isText(receipt.summary)) add(receipt.id, 'summary is required');
    if (receipt.items !== undefined && (!Array.isArray(receipt.items) || !receipt.items.every(isText))) {
      add(receipt.id, 'items must be an array of non-empty strings');
    }
    if (receipt.disposition !== undefined && !isText(receipt.disposition)) add(receipt.id, 'disposition must be a non-empty string');
    if (receipt.gates !== undefined) {
      if (!Array.isArray(receipt.gates) || !receipt.gates.every(isText)) add(receipt.id, 'gates must be an array of gate ids');
      else {
        for (const id of receipt.gates) if (!gates.has(id)) add(receipt.id, `gates names unknown ${id}`);
      }
    }
    if (receipt.status === 'attention' && !isText(receipt.disposition) && !list(receipt.gates).length) {
      warn(receipt.id, 'attention item has neither a disposition nor a linked gate');
    }
  }

  for (const excluded of excludedChecks.values()) {
    if (!isText(excluded.category)) add(excluded.id, 'category is required');
    oneOf(excluded.reason, EXCLUSION_REASONS, `${excluded.id}.reason`);
    if (!isText(excluded.explanation) || isPlaceholder(excluded.explanation)) add(excluded.id, 'explanation must state why the check does not apply or has low value');
    if (excluded.target !== undefined && !isText(excluded.target)) add(excluded.id, 'target must be a non-empty string');
    if (excluded.coveredBy !== undefined && (!Array.isArray(excluded.coveredBy) || !excluded.coveredBy.length || !excluded.coveredBy.every(isText))) {
      add(excluded.id, 'coveredBy must be a non-empty array of strings');
    }
    if (excluded.reason === 'already-covered' && !list(excluded.coveredBy).length) {
      add(excluded.id, 'coveredBy is required when reason is already-covered');
    }
  }

  for (const gap of capabilityGaps.values()) {
    oneOf(gap.capability, CAPABILITY_KINDS, `${gap.id}.capability`);
    oneOf(gap.status, CAPABILITY_GAP_STATUSES, `${gap.id}.status`);
    if (!isText(gap.impact)) add(gap.id, 'impact is required');
    if (gap.blocksGates !== undefined) {
      if (!Array.isArray(gap.blocksGates) || !gap.blocksGates.every(isText)) add(gap.id, 'blocksGates must be an array of gate ids');
      else {
        for (const id of gap.blocksGates) if (!gates.has(id)) add(gap.id, `blocksGates names unknown ${id}`);
      }
    }
    if (gap.bootstrap !== undefined && !isText(gap.bootstrap)) add(gap.id, 'bootstrap must be a non-empty string');
    if (gap.rationale !== undefined && !isText(gap.rationale)) add(gap.id, 'rationale must be a non-empty string');
    if (gap.status === 'accepted-limit' && (!isText(gap.rationale) || isPlaceholder(gap.rationale))) {
      add(gap.id, 'rationale is required when status is accepted-limit');
    }
  }

  if (claims.size && ![...claims.values()].some(claim => claim.phase === 'merge')) add('claims', 'at least one claim must be decided at merge');

  // Quality advisories derived from field notes and choosing-checks heuristics.
  if (claims.size >= 3 && [...claims.values()].every(claim => claim.priority === undefined)) {
    warn('claims', 'no claim declares priority; tag must-ship vs important vs nice-to-have');
  }
  if (isObject(plan.posture) && (plan.posture.risk === 'high' || plan.posture.risk === 'critical')) {
    const hasStrongType = [...gates.values()].some(gate => gate.required && HIGH_DISCRIMINATION_TYPES.has(gate.type));
    if (!hasStrongType) {
      warn('gates', `${plan.posture.risk}-risk plan has no required tried-to-break-it, compared-it, or rehearsed-it gate`);
    }
  }
  if (isObject(plan.posture)) {
    const postureText = [...list(plan.posture.changeTypes), ...list(plan.posture.boundaries), ...list(plan.posture.impacts)].join(' ');
    const hasDeployOrPost = [...claims.values()].some(claim => claim.phase === 'deploy' || claim.phase === 'post-deploy');
    if (DEPLOY_SIGNAL_RE.test(postureText) && !hasDeployOrPost) {
      warn('claims', 'posture mentions schema, deployment, or permission boundaries, but no deploy or post-deploy claim is planned');
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    counts: {
      requirements: requirements.size,
      claims: claims.size,
      failureHypotheses: failures.size,
      gates: gates.size,
      changeReceipts: changeReceipts.size,
      excludedChecks: excludedChecks.size,
      capabilityGaps: capabilityGaps.size,
    },
  };
}
