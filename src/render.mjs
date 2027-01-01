import { receiptType } from './receipt-types.mjs';
import { assessPlan, observationGap, orderGates, stalenessIssue, telemetryAnomalies } from './receipts.mjs';

const escapeCell = value => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const truncate = (value, max = 120) => {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

/** A plan, or a plan with results filled in, as text a reader can weigh. */
export function renderPlan(plan, { commit = null, changedFiles = null, includeHeader = false } = {}) {
  const claims = new Map(plan.claims.map(claim => [claim.id, claim]));
  const failures = new Map(plan.failureHypotheses.map(failure => [failure.id, failure]));
  const lines = [];
  const row = (label, value) => { if (value) lines.push(`  ${label.padEnd(16)}${value}`); };

  const hasExtras = Boolean(
    includeHeader
    || (plan.changeReceipts && plan.changeReceipts.length)
    || (plan.capabilityGaps && plan.capabilityGaps.length)
    || (plan.excludedChecks && plan.excludedChecks.length)
  );

  if (hasExtras) {
    const verdict = assessPlan(plan, { commit, changedFiles });
    lines.push(`VERDICT  merge=${verdict.merge.status}  deploy=${verdict.deploy.status}  post-deploy=${verdict.postDeploy.status}${commit ? `  commit=${commit.slice(0, 8)}` : ''}`);
    lines.push('');

    const flaggedChanges = (plan.changeReceipts || []).filter(r => r.status === 'blocked' || r.status === 'attention');
    if (flaggedChanges.length) {
      lines.push('CHANGE RECEIPTS NEEDING ATTENTION');
      for (const cr of flaggedChanges) {
        lines.push(`  ${cr.status.toUpperCase().padEnd(10)} ${cr.id} [${cr.category}] ${cr.summary}`);
        if (cr.disposition) lines.push(`             Disposition: ${cr.disposition}`);
        if (cr.gates?.length) lines.push(`             Covered by: ${cr.gates.join(', ')}`);
      }
      lines.push('');
    }

    const openGaps = (plan.capabilityGaps || []).filter(g => g.status === 'open');
    if (openGaps.length) {
      lines.push('OPEN VERIFICATION CAPABILITY GAPS');
      for (const cg of openGaps) {
        lines.push(`  GAP        ${cg.id} [${cg.capability}] ${cg.impact}`);
        if (cg.bootstrap) lines.push(`             Bootstrap: ${cg.bootstrap}`);
      }
      lines.push('');
    }
  }

  for (const gate of orderGates(plan, commit, { changedFiles })) {
    const stale = stalenessIssue(gate, commit, { changedFiles });
    const type = receiptType(gate.type);
    const anomalies = telemetryAnomalies(gate);
    const status = stale ? 'STALE' : (gate.status ?? 'planned').toUpperCase();
    const disposableTag = gate.disposable ? ' [disposable]' : '';
    lines.push(`${status}  ${gate.title ?? claims.get(gate.claims[0]).statement}${disposableTag}`);
    row('How we know', type?.label);
    row('Check', gate.description);
    row('Would fail if', gate.rejects.map(id => failures.get(id).statement).join(' '));
    row('What was seen', gate.proof);
    row('Telemetry', gate.telemetry?.summary);
    if (gate.falsified?.observed) row('Can fail?', `${gate.falsified.fault} -> ${gate.falsified.result}`);
    row('Limits', gate.boundary ?? (type && `Does not show ${type.limit[0].toLowerCase()}${type.limit.slice(1)}`));
    const attention = [stale, observationGap(gate), ...anomalies].filter(Boolean).join('; ');
    row('Needs a look', attention || null);
    row('Decided at', gate.phase === 'merge' ? null : gate.phase);
    row('Run it', gate.command);
    row('Reference', [gate.id, ...gate.claims].join(', '));
    lines.push('');
  }

  if (plan.excludedChecks?.length) {
    lines.push('EXCLUDED / LOW-VALUE CHECKS');
    for (const ex of plan.excludedChecks) {
      lines.push(`  ${ex.id} [${ex.reason}] ${ex.category}: ${ex.explanation}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/**
 * Render a compact GitHub-PR-ready Markdown receipt block ordered failing/stale/missing/unexplained first.
 * Stale or empty passes never display a passing badge.
 */
export function renderMarkdownReceipts(plan, { commit = null, changedFiles = null, title = null } = {}) {
  const claims = new Map(plan.claims.map(c => [c.id, c]));
  const verdict = assessPlan(plan, { commit, changedFiles });
  const gates = orderGates(plan, commit, { changedFiles });

  const heading = title || (plan.spec ? `Verification Receipts — ${plan.spec}` : 'Verification Receipts');
  const lines = [
    '<!-- verification-planning:receipts -->',
    `### ${escapeCell(heading)}`,
    '',
    `- **Merge readiness:** \`${verdict.merge.status}\` (${verdict.merge.passed}/${verdict.merge.gates} merge gates passed${verdict.merge.blockers.length ? `, ${verdict.merge.blockers.length} blocker(s)` : ''})`,
    `- **Deployment safety:** \`${verdict.deploy.status}\`${verdict.deploy.gates ? ` (${verdict.deploy.passed}/${verdict.deploy.gates} deploy gates passed)` : ''}`,
    `- **Post-deploy watch:** \`${verdict.postDeploy.status}\`${verdict.postDeploy.gates ? ` (${verdict.postDeploy.passed}/${verdict.postDeploy.gates} observed)` : ''}`,
  ];
  if (commit) lines.push(`- **Candidate commit:** \`${commit.slice(0, 10)}\``);
  lines.push('');
  lines.push('| Phase | Type | Check | Status | What was seen / Limits |');
  lines.push('| --- | --- | --- | --- | --- |');

  for (const gate of gates) {
    const stale = stalenessIssue(gate, commit, { changedFiles });
    const gap = observationGap(gate);
    const anomalies = telemetryAnomalies(gate);
    const type = receiptType(gate.type);
    const label = gate.title ?? claims.get(gate.claims[0])?.statement ?? gate.id;

    let statusCell;
    if (gate.status === 'failed') statusCell = '❌ Failed';
    else if (stale) statusCell = '⚠️ Stale';
    else if (gate.status === 'blocked') statusCell = '⛔ Blocked';
    else if (gate.status === 'pending' || !gate.status || gate.status === 'planned') statusCell = `⏳ ${gate.status ?? 'planned'}`;
    else if (gap || anomalies.length) statusCell = '⚠️ Needs a look';
    else statusCell = gate.observedCommit && commit && gate.observedCommit !== commit ? '↪️ Carried forward' : '✅ Passed';

    const obsBits = [];
    if (stale) obsBits.push(`Stale: ${stale}`);
    else if (gap) obsBits.push(`Gap: ${gap}`);
    else if (gate.evidence?.summary) obsBits.push(`[${gate.evidence.kind}] ${truncate(gate.evidence.summary, 100)}`);
    else if (gate.proof) obsBits.push(truncate(gate.proof, 100));
    else obsBits.push('No result recorded yet');

    if (anomalies.length) obsBits.push(`Anomaly: ${anomalies[0]}`);
    if (gate.falsified?.observed) obsBits.push('falsified ✓');
    if (gate.boundary && !stale && !gap) obsBits.push(`Limit: ${truncate(gate.boundary, 80)}`);

    const typeText = `${type ? type.label : gate.kind}${gate.disposable ? ' *(disposable)*' : ''}`;
    lines.push(`| ${gate.phase} | ${escapeCell(typeText)} | ${escapeCell(truncate(label, 72))} (\`${gate.id}\`) | ${statusCell} | ${escapeCell(obsBits.join(' · '))} |`);
  }

  const flaggedChanges = (plan.changeReceipts || []).filter(r => r.status === 'blocked' || r.status === 'attention');
  if (flaggedChanges.length) {
    lines.push('', '#### Change receipts needing attention', '');
    for (const cr of flaggedChanges) {
      lines.push(`- **${cr.status.toUpperCase()}** \`${cr.id}\` (${cr.category}): ${cr.summary}${cr.disposition ? ` — *${cr.disposition}*` : ''}`);
    }
  }

  const openGaps = (plan.capabilityGaps || []).filter(g => g.status === 'open');
  if (openGaps.length) {
    lines.push('', '#### Open verification capability gaps', '');
    for (const cg of openGaps) {
      lines.push(`- \`${cg.id}\` (${cg.capability}): ${cg.impact}${cg.bootstrap ? ` — *Bootstrap:* ${cg.bootstrap}` : ''}`);
    }
  }

  if (plan.excludedChecks?.length) {
    lines.push('', '<details>', `<summary>Excluded / low-value checks (${plan.excludedChecks.length})</summary>`, '');
    for (const ex of plan.excludedChecks) {
      lines.push(`- \`${ex.id}\` **${ex.category}** (\`${ex.reason}\`): ${ex.explanation}`);
    }
    lines.push('', '</details>');
  }

  lines.push('', '<!-- /verification-planning:receipts -->');
  return lines.join('\n');
}

/** Render a human-readable summary of a `scanChange` result. */
export function renderScanReport(scan) {
  const { subject, inventory, changedFiles, surfaces, recommendations } = scan;
  const lines = [];
  lines.push(`SCAN  mode=${subject.mode}  base=${subject.base ?? 'none'}  head=${subject.head ?? 'working-tree'}`);
  lines.push(`  Stacks          ${inventory.stacks.join(', ') || 'none detected'}`);
  lines.push(`  Test runners    ${inventory.testRunners.map(r => `${r.runner} (${r.command})`).join(', ') || 'none detected'}`);
  lines.push(`  Changed files   ${changedFiles.length} (${Object.entries(surfaces).map(([k, v]) => `${k}:${v}`).join(', ') || 'none'})`);
  lines.push(`  Inferred risk   ${recommendations.posture.risk} (reversibility: ${recommendations.posture.reversibility}) — ${recommendations.posture.rationale}`);
  lines.push('');

  lines.push('CAPABILITY INVENTORY');
  for (const [key, cap] of Object.entries(inventory.capabilities)) {
    lines.push(`  ${(cap.present ? 'PRESENT' : 'MISSING').padEnd(8)} ${key}${cap.evidence.length ? ` (${cap.evidence.slice(0, 3).join(', ')})` : ''}`);
  }
  lines.push('');

  if (recommendations.changeReceipts.length) {
    lines.push('CHANGE RECEIPTS (WHAT THE DIFF DID)');
    for (const cr of recommendations.changeReceipts) {
      lines.push(`  ${cr.status.toUpperCase().padEnd(10)} ${cr.id} [${cr.category}] ${cr.summary}`);
    }
    lines.push('');
  }

  lines.push('RECOMMENDED MERGE-ABILITY RECEIPTS');
  for (const r of recommendations.mergeReceipts) {
    lines.push(`  [${r.priority}] (${r.type}${r.disposable ? ', disposable' : ''}) ${r.title}`);
    lines.push(`    Would fail if: ${r.failureHypothesis}`);
  }
  lines.push('');

  if (recommendations.deployReceipts.length || recommendations.postDeployReceipts.length) {
    lines.push('RECOMMENDED DEPLOYMENT-SAFETY RECEIPTS');
    for (const r of recommendations.deployReceipts) {
      lines.push(`  [deploy/${r.priority}] (${r.type}) ${r.title}`);
      lines.push(`    Would fail if: ${r.failureHypothesis}`);
    }
    for (const r of recommendations.postDeployReceipts) {
      lines.push(`  [post-deploy/${r.priority}] (${r.type}) ${r.title}`);
      lines.push(`    Would fail if: ${r.failureHypothesis}`);
    }
    lines.push('');
  }

  if (recommendations.capabilityGaps.length) {
    lines.push('MISSING CAPABILITIES TO BOOTSTRAP');
    for (const cg of recommendations.capabilityGaps) {
      lines.push(`  ${cg.id} [${cg.capability}] ${cg.impact}`);
      if (cg.bootstrap) lines.push(`    Bootstrap: ${cg.bootstrap}`);
    }
    lines.push('');
  }

  if (recommendations.excludedChecks.length) {
    lines.push('LOW-VALUE / INAPPLICABLE CHECKS TO SKIP');
    for (const ex of recommendations.excludedChecks) {
      lines.push(`  ${ex.id} [${ex.reason}] ${ex.category}: ${ex.explanation}`);
    }
  }

  return lines.join('\n').trimEnd();
}
