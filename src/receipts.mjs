import { receiptType } from './receipt-types.mjs';

const PLACEHOLDER = /^(?:passed|pass|ok|done|success|lgtm|fine|still (?:fine|applies|valid|good)|unchanged|same|n\/a|none|tbd|todo|pending|not (?:recorded|executed|run)|no (?:result|observation) recorded|see (?:the )?(?:log|output|artifact)s?|recorded\s+\S+\s+in\s+\S+\s+at\s+assessment\s+commit\b.*)\.?$/i;
const PRIORITY_RANK = { 'must-ship': 0, important: 1, 'nice-to-have': 2 };

/** True when text is absent or says only that the check finished. */
export const isPlaceholder = value => typeof value !== 'string' || !value.trim() || PLACEHOLDER.test(value.trim());

/** What a passed check still fails to tell its reader, or null. */
export function observationGap(gate) {
  if (!gate || gate.status !== 'passed') return null;
  const missing = [];
  if (isPlaceholder(gate.proof)) missing.push('what was seen');
  if (isPlaceholder(gate.boundary)) missing.push('what it does not show');
  return missing.length ? `does not say ${missing.join(' or ')}` : null;
}

/** Runtime telemetry anomalies on a passed gate, or empty array. */
export function telemetryAnomalies(gate) {
  if (!gate || gate.status !== 'passed' || !gate.telemetry || typeof gate.telemetry !== 'object') return [];
  const anomalies = [];
  if (Number(gate.telemetry.errorLogs) > 0) {
    anomalies.push(`passed while emitting ${gate.telemetry.errorLogs} error log(s)`);
  }
  return anomalies;
}

const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

function scopeOverlaps(scopePaths, changedFiles) {
  const scopes = scopePaths.map(normalizePath).filter(Boolean);
  const changed = changedFiles.map(normalizePath).filter(Boolean);
  const hits = [];
  for (const file of changed) {
    for (const scope of scopes) {
      if (file === scope || file.startsWith(`${scope}/`) || scope.startsWith(`${file}/`)) {
        hits.push(file);
        break;
      }
    }
  }
  return hits;
}

/**
 * Why a result does not vouch for `commit`, or null.
 * A substantive (non-placeholder) `applicability` reason carries it forward unless
 * `changedFiles` proves a file inside `gate.scopePaths` changed since `observedCommit`.
 */
export function stalenessIssue(gate, commit, { changedFiles = null } = {}) {
  if (!gate) return null;
  if (gate.status === 'stale') return !isPlaceholder(gate.applicability) ? gate.applicability.trim() : 'marked stale';
  if (gate.status !== 'passed' || !commit) return null;
  if (!gate.observedCommit) return 'does not record the commit it ran on';
  if (gate.observedCommit === commit) return null;

  if (Array.isArray(changedFiles) && Array.isArray(gate.scopePaths) && gate.scopePaths.length > 0) {
    const overlapping = scopeOverlaps(gate.scopePaths, changedFiles);
    if (overlapping.length > 0) {
      return `ran on ${gate.observedCommit.slice(0, 8)}, and scoped file(s) changed before ${commit.slice(0, 8)}: ${overlapping.slice(0, 4).join(', ')}`;
    }
    return null;
  }

  if (!isPlaceholder(gate.applicability)) return null;
  if (typeof gate.applicability === 'string' && gate.applicability.trim()) {
    return `ran on ${gate.observedCommit.slice(0, 8)}, and applicability "${gate.applicability.trim()}" does not explain why it still applies to ${commit.slice(0, 8)}`;
  }
  return `ran on ${gate.observedCommit.slice(0, 8)}, and nothing says why that still applies to ${commit.slice(0, 8)}`;
}

/**
 * Order checks for a reader: unresolved required checks, passes that say
 * nothing or have telemetry anomalies, passes, optional checks, then checks
 * that wait for a release. Within a group, the most important claim comes first,
 * then the sharper kind of check.
 */
export function orderGates(plan, commit = null, { changedFiles = null } = {}) {
  const claims = new Map(plan.claims.map(claim => [claim.id, claim]));
  const group = gate => {
    if (gate.status === 'failed') return 0;
    if (gate.phase !== 'merge') return 4;
    if (gate.required === false) return 3;
    if (gate.status !== 'passed' || stalenessIssue(gate, commit, { changedFiles })) return 0;
    return (observationGap(gate) || telemetryAnomalies(gate).length > 0) ? 1 : 2;
  };
  const priority = gate => Math.min(...gate.claims.map(id => PRIORITY_RANK[claims.get(id)?.priority] ?? 1));
  const rank = gate => receiptType(gate.type)?.rank ?? 4;
  return [...plan.gates].sort((a, b) => group(a) - group(b) || priority(a) - priority(b) || rank(a) - rank(b)
    || a.id.localeCompare(b.id, 'en', { numeric: true }));
}

/**
 * Separate merge readiness, deployment safety readiness, post-deploy observation,
 * change-level receipts, capability gaps, and excluded checks into one verdict object.
 */
export function assessPlan(plan, { commit = null, changedFiles = null } = {}) {
  const gates = Array.isArray(plan?.gates) ? plan.gates : [];
  const claims = Array.isArray(plan?.claims) ? plan.claims : [];
  const changeReceipts = Array.isArray(plan?.changeReceipts) ? plan.changeReceipts : [];
  const capabilityGaps = Array.isArray(plan?.capabilityGaps) ? plan.capabilityGaps : [];
  const excludedChecks = Array.isArray(plan?.excludedChecks) ? plan.excludedChecks : [];

  const summarizePhase = phase => {
    const phaseGates = gates.filter(g => g.phase === phase);
    const phaseClaims = claims.filter(c => c.phase === phase);
    const blockers = [];
    const attention = [];
    let passed = 0;
    let failed = 0;
    let stale = 0;
    let missing = 0;
    let emptyPass = 0;
    let falsified = 0;
    let disposable = 0;

    for (const gate of phaseGates) {
      if (gate.disposable) disposable += 1;
      if (gate.falsified?.observed) falsified += 1;
      const staleMsg = stalenessIssue(gate, commit, { changedFiles });
      const gapMsg = observationGap(gate);
      const anomalies = telemetryAnomalies(gate);

      if (gate.status === 'failed') {
        failed += 1;
        if (gate.required !== false) blockers.push(`${gate.id} failed`);
        else attention.push(`${gate.id} (optional) failed`);
      } else if (staleMsg) {
        stale += 1;
        if (gate.required !== false) blockers.push(`${gate.id} is stale: ${staleMsg}`);
        else attention.push(`${gate.id} (optional) is stale: ${staleMsg}`);
      } else if (gate.status === 'passed') {
        passed += 1;
        if (gapMsg) {
          emptyPass += 1;
          attention.push(`${gate.id} ${gapMsg}`);
        }
        for (const anomaly of anomalies) attention.push(`${gate.id} ${anomaly}`);
      } else {
        missing += 1;
        if (gate.required !== false) blockers.push(`${gate.id} is ${gate.status ?? 'planned'}`);
      }
    }

    return {
      claims: phaseClaims.length,
      gates: phaseGates.length,
      passed,
      failed,
      stale,
      missing,
      emptyPass,
      falsified,
      disposable,
      blockers,
      attention,
    };
  };

  const merge = summarizePhase('merge');
  const deploy = summarizePhase('deploy');
  const postDeploy = summarizePhase('post-deploy');

  const blockedChange = changeReceipts.filter(r => r.status === 'blocked');
  const attentionChange = changeReceipts.filter(r => r.status === 'attention');
  const openGaps = capabilityGaps.filter(g => g.status === 'open');

  for (const cr of blockedChange) merge.blockers.push(`${cr.id} (${cr.category}): ${cr.summary}`);
  for (const cr of attentionChange) {
    if (!cr.disposition && !(cr.gates && cr.gates.length)) {
      merge.attention.push(`${cr.id} (${cr.category}) needs disposition or gate: ${cr.summary}`);
    }
  }
  for (const cg of openGaps) {
    const blocksMerge = Array.isArray(cg.blocksGates) && cg.blocksGates.some(id => gates.find(g => g.id === id)?.phase === 'merge');
    const target = blocksMerge ? merge.blockers : merge.attention;
    target.push(`${cg.id} (${cg.capability}): ${cg.impact}`);
  }

  const mergeStatus = merge.blockers.length > 0
    ? (merge.failed > 0 || merge.stale > 0 || blockedChange.length > 0 ? 'blocked' : 'incomplete')
    : (merge.attention.length > 0 ? 'needs-attention' : 'ready');

  const deployStatus = deploy.gates === 0
    ? 'not-applicable'
    : deploy.failed > 0 || deploy.stale > 0
      ? 'blocked'
      : deploy.missing > 0
        ? 'pending'
        : deploy.attention.length > 0
          ? 'needs-attention'
          : 'ready';

  const postDeployStatus = postDeploy.gates === 0
    ? 'not-applicable'
    : postDeploy.failed > 0
      ? 'failed'
      : postDeploy.missing > 0
        ? 'pending'
        : 'observed';

  return {
    commit,
    merge: { status: mergeStatus, ...merge },
    deploy: { status: deployStatus, ...deploy },
    postDeploy: { status: postDeployStatus, ...postDeploy },
    changeReceipts: {
      total: changeReceipts.length,
      clean: changeReceipts.filter(r => r.status === 'clean').length,
      attention: attentionChange.length,
      blocked: blockedChange.length,
      notChecked: changeReceipts.filter(r => r.status === 'not-checked').length,
    },
    capabilityGaps: {
      total: capabilityGaps.length,
      open: openGaps.length,
      bootstrapped: capabilityGaps.filter(g => g.status === 'bootstrapped').length,
      acceptedLimit: capabilityGaps.filter(g => g.status === 'accepted-limit').length,
    },
    excludedChecks: {
      total: excludedChecks.length,
    },
  };
}
