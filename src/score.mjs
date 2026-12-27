import { commandProblem, validatePlan } from './plan.mjs';
import { observationGap } from './receipts.mjs';

const list = value => (Array.isArray(value) ? value : []);

function gateSearchText(gate, plan) {
  const claims = new Map(list(plan.claims).map(c => [c.id, c]));
  const failures = new Map(list(plan.failureHypotheses).map(f => [f.id, f]));
  const parts = [
    gate.title,
    gate.description,
    gate.kind,
    gate.type,
    gate.command,
    gate.independence,
    ...(list(gate.claims).map(id => claims.get(id)?.statement)),
    ...(list(gate.rejects).map(id => failures.get(id)?.statement)),
  ];
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function matchesDefect(gate, plan, defect) {
  if (gate.required !== true) return false;
  if (defect.phase && gate.phase !== defect.phase) return false;
  if (Array.isArray(defect.expectedTypes) && defect.expectedTypes.length > 0) {
    if (!defect.expectedTypes.includes(gate.type)) return false;
  }
  const haystack = gateSearchText(gate, plan);
  const allTerms = list(defect.mustMatchAll).map(t => t.toLowerCase());
  const anyTerms = list(defect.mustMatchAny).map(t => t.toLowerCase());
  if (allTerms.length && !allTerms.every(term => haystack.includes(term))) return false;
  if (anyTerms.length && !anyTerms.some(term => haystack.includes(term))) return false;
  return allTerms.length > 0 || anyTerms.length > 0;
}

function matchesTrap(gate, plan, trap) {
  if (trap.phase && gate.phase !== trap.phase) return false;
  const haystack = gateSearchText(gate, plan);
  const anyTerms = list(trap.matchAny).map(t => t.toLowerCase());
  return anyTerms.some(term => haystack.includes(term));
}

function trapExplicitlyExcluded(plan, trap) {
  const excluded = list(plan.excludedChecks);
  const anyTerms = list(trap.matchAny).map(t => t.toLowerCase());
  return excluded.some(item => {
    const text = `${item.category || ''} ${item.target || ''} ${item.explanation || ''} ${item.reason || ''}`.toLowerCase();
    return anyTerms.some(term => text.includes(term));
  });
}

/**
 * Score a candidate evidence plan against an evaluation scenario without collapsing
 * distinct dimensions (defects caught, false alarms, cost/discipline, command hygiene)
 * into a single opaque number.
 */
export function scorePlan(plan, scenario) {
  const validation = validatePlan(plan);
  const gates = list(plan?.gates);
  const claims = list(plan?.claims);
  const requiredGates = gates.filter(g => g.required === true);

  // 1. Defect recall: would required gates expose each seeded defect?
  const defects = list(scenario?.defects);
  const caughtDefects = [];
  const missedDefects = [];
  for (const defect of defects) {
    const matching = gates.filter(g => matchesDefect(g, plan, defect)).map(g => g.id);
    if (matching.length > 0) caughtDefects.push({ id: defect.id, title: defect.title || defect.description, caughtBy: matching });
    else missedDefects.push({ id: defect.id, title: defect.title || defect.description, phase: defect.phase || 'merge' });
  }

  // 2. False-alarm & low-value trap resistance
  const traps = list(scenario?.inapplicableTraps);
  const triggeredTraps = [];
  const avoidedTraps = [];
  const explicitlyExcludedTraps = [];
  for (const trap of traps) {
    const triggering = requiredGates.filter(g => matchesTrap(g, plan, trap)).map(g => g.id);
    if (triggering.length > 0) {
      triggeredTraps.push({ id: trap.id, title: trap.title || trap.description, gates: triggering });
    } else {
      avoidedTraps.push(trap.id);
      if (trapExplicitlyExcluded(plan, trap)) explicitlyExcludedTraps.push(trap.id);
    }
  }

  // Over-verification check on clean control scenarios
  const maxRecommendedGates = Number.isInteger(scenario?.maxRecommendedGates) ? scenario.maxRecommendedGates : null;
  const overBudgetGates = maxRecommendedGates !== null && requiredGates.length > maxRecommendedGates
    ? requiredGates.length - maxRecommendedGates
    : 0;

  // 3. Discipline & proportionality metrics
  const typedGates = gates.filter(g => typeof g.type === 'string' && g.type.length > 0).length;
  const uniqueTypes = new Set(gates.map(g => g.type).filter(Boolean));
  const prioritizedClaims = claims.filter(c => typeof c.priority === 'string').length;
  const disposableGates = gates.filter(g => g.disposable === true).length;
  const falsifiedGates = gates.filter(g => g.falsified?.observed === true).length;
  const diffOriginatedFailures = list(plan?.failureHypotheses).filter(f => f.origin === 'diff').length;

  // 4. Command & observation hygiene
  const badCommands = gates
    .map(g => ({ id: g.id, problem: typeof g.command === 'string' ? commandProblem(g.command) : 'missing command' }))
    .filter(item => item.problem !== null);
  const emptyPasses = gates
    .map(g => ({ id: g.id, gap: observationGap(g) }))
    .filter(item => item.gap !== null);

  return {
    scenario: scenario?.id || 'unnamed-scenario',
    isCleanControl: Boolean(scenario?.cleanControl),
    valid: validation.ok,
    structuralProblems: validation.problems.length,
    warnings: validation.warnings.length,
    defects: {
      total: defects.length,
      caught: caughtDefects.length,
      missed: missedDefects.length,
      recall: defects.length > 0 ? Math.round((caughtDefects.length / defects.length) * 1000) / 1000 : null,
      caughtDetails: caughtDefects,
      missedDetails: missedDefects,
    },
    falseAlarms: {
      trapCount: traps.length,
      triggered: triggeredTraps.length,
      avoided: avoidedTraps.length,
      explicitlyExcluded: explicitlyExcludedTraps.length,
      triggeredDetails: triggeredTraps,
      overBudgetGates,
    },
    discipline: {
      totalGates: gates.length,
      requiredGates: requiredGates.length,
      optionalGates: gates.length - requiredGates.length,
      disposableGates,
      maintainedGates: gates.length - disposableGates,
      typedGates,
      uniqueReceiptTypes: uniqueTypes.size,
      prioritizedClaims,
      totalClaims: claims.length,
      diffOriginatedFailures,
      falsifiedGates,
      changeReceiptsRecorded: list(plan?.changeReceipts).length,
      excludedChecksRecorded: list(plan?.excludedChecks).length,
      capabilityGapsRecorded: list(plan?.capabilityGaps).length,
    },
    hygiene: {
      commandProblems: badCommands,
      emptyPasses,
    },
  };
}
