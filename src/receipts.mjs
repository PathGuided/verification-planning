import { receiptType } from './receipt-types.mjs';

const PLACEHOLDER = /^(?:passed|pass|ok|done|success|n\/a|none|tbd|todo|pending|not (?:recorded|executed|run)|no (?:result|observation) recorded|see (?:the )?(?:log|output|artifact)s?)\.?$/i;
const PRIORITY_RANK = { 'must-ship': 0, important: 1, 'nice-to-have': 2 };

/** True when text is absent or says only that the check finished. */
export const isPlaceholder = value => typeof value !== 'string' || !value.trim() || PLACEHOLDER.test(value.trim());

/** What a passed check still fails to tell its reader, or null. */
export function observationGap(gate) {
  if (gate.status !== 'passed') return null;
  const missing = [];
  if (isPlaceholder(gate.proof)) missing.push('what was seen');
  if (isPlaceholder(gate.boundary)) missing.push('what it does not show');
  return missing.length ? `does not say ${missing.join(' or ')}` : null;
}

/** Why a result does not vouch for `commit`, or null. A stated `applicability` reason carries it forward. */
export function stalenessIssue(gate, commit) {
  if (gate.status === 'stale') return gate.applicability?.trim() || 'marked stale';
  if (gate.status !== 'passed' || !commit) return null;
  if (!gate.observedCommit) return 'does not record the commit it ran on';
  if (gate.observedCommit === commit || gate.applicability?.trim()) return null;
  return `ran on ${gate.observedCommit.slice(0, 8)}, and nothing says why that still applies to ${commit.slice(0, 8)}`;
}

/**
 * Order checks for a reader: unresolved required checks, passes that say
 * nothing, passes, optional checks, then checks that wait for a release. Within
 * a group, the most important claim comes first, then the sharper kind of check.
 */
export function orderGates(plan, commit = null) {
  const claims = new Map(plan.claims.map(claim => [claim.id, claim]));
  const group = gate => {
    if (gate.status === 'failed') return 0;
    if (gate.phase !== 'merge') return 4;
    if (gate.required === false) return 3;
    if (gate.status !== 'passed' || stalenessIssue(gate, commit)) return 0;
    return observationGap(gate) ? 1 : 2;
  };
  const priority = gate => Math.min(...gate.claims.map(id => PRIORITY_RANK[claims.get(id)?.priority] ?? 1));
  const rank = gate => receiptType(gate.type)?.rank ?? 4;
  return [...plan.gates].sort((a, b) => group(a) - group(b) || priority(a) - priority(b) || rank(a) - rank(b)
    || a.id.localeCompare(b.id, 'en', { numeric: true }));
}
