import { receiptType } from './receipt-types.mjs';
import { observationGap, orderGates, stalenessIssue } from './receipts.mjs';

/** A plan, or a plan with results filled in, as text a reader can weigh. */
export function renderPlan(plan, { commit = null } = {}) {
  const claims = new Map(plan.claims.map(claim => [claim.id, claim]));
  const failures = new Map(plan.failureHypotheses.map(failure => [failure.id, failure]));
  const lines = [];
  const row = (label, value) => { if (value) lines.push(`  ${label.padEnd(16)}${value}`); };
  for (const gate of orderGates(plan, commit)) {
    const stale = stalenessIssue(gate, commit);
    const type = receiptType(gate.type);
    const status = stale ? 'STALE' : (gate.status ?? 'planned').toUpperCase();
    lines.push(`${status}  ${gate.title ?? claims.get(gate.claims[0]).statement}`);
    row('How we know', type?.label);
    row('Check', gate.description);
    row('Would fail if', gate.rejects.map(id => failures.get(id).statement).join(' '));
    row('What was seen', gate.proof);
    row('Limits', gate.boundary ?? (type && `Does not show ${type.limit[0].toLowerCase()}${type.limit.slice(1)}`));
    row('Needs a look', stale ?? observationGap(gate));
    row('Decided at', gate.phase === 'merge' ? null : gate.phase);
    row('Run it', gate.command);
    row('Reference', [gate.id, ...gate.claims].join(', '));
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
