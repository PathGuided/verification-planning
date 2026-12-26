import { validatePlan } from './plan.mjs';
import { assessPlan, isPlaceholder, observationGap, stalenessIssue, telemetryAnomalies } from './receipts.mjs';

export const POLICY_PROFILES = Object.freeze({
  default: Object.freeze({
    name: 'default',
    description: 'Require valid plan, passed non-stale merge gates with concrete proof/boundary, zero swallowed error logs, zero blocked change receipts, and zero open merge-blocking capability gaps.',
    requireObservationFields: true,
    blockSwallowedErrors: true,
    blockBlockedChangeReceipts: true,
    blockUnaddressedAttentionReceipts: false,
    blockOpenMergeCapabilityGaps: true,
    requireFalsifiedMustShip: false,
    blockOptionalFailures: false,
    blockValidationWarnings: false,
  }),
  strict: Object.freeze({
    name: 'strict',
    description: 'Default policy plus blocking on unaddressed attention change receipts and optional merge gate failures.',
    requireObservationFields: true,
    blockSwallowedErrors: true,
    blockBlockedChangeReceipts: true,
    blockUnaddressedAttentionReceipts: true,
    blockOpenMergeCapabilityGaps: true,
    requireFalsifiedMustShip: false,
    blockOptionalFailures: true,
    blockValidationWarnings: false,
  }),
  'automated-merge': Object.freeze({
    name: 'automated-merge',
    description: 'Strict policy plus mandatory falsification proof (falsified.observed === true) on every required must-ship merge gate.',
    requireObservationFields: true,
    blockSwallowedErrors: true,
    blockBlockedChangeReceipts: true,
    blockUnaddressedAttentionReceipts: true,
    blockOpenMergeCapabilityGaps: true,
    requireFalsifiedMustShip: true,
    blockOptionalFailures: true,
    blockValidationWarnings: false,
  }),
});

const VALID_PHASES = new Set(['merge', 'deploy', 'all']);

function resolveRules(profile, overrides) {
  const base = POLICY_PROFILES[profile];
  if (!base) {
    throw new Error(`Unknown policy profile "${profile}"; expected one of ${Object.keys(POLICY_PROFILES).join(', ')}`);
  }
  const merged = { ...base };
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    for (const [key, value] of Object.entries(overrides)) {
      if (key === 'name' || key === 'description') continue;
      if (key in base && typeof value === 'boolean') merged[key] = value;
    }
  }
  return merged;
}

function isAddressedAttentionReceipt(receipt) {
  const hasSubstantiveDisposition = !isPlaceholder(receipt.disposition);
  const hasLinkedGates = Array.isArray(receipt.gates) && receipt.gates.length > 0;
  return hasSubstantiveDisposition || hasLinkedGates;
}

/**
 * Evaluate a v2 evidence plan against a deterministic automation policy profile.
 * Separates merge allowance from deployment allowance and produces structured blockers,
 * warnings, and executable `verification-plan ...` remediation commands.
 */
export function evaluatePolicy(plan, {
  commit = null,
  changedFiles = null,
  profile = 'default',
  overrides = {},
  phase = 'merge',
  planPath = '<plan.json>',
} = {}) {
  if (!VALID_PHASES.has(phase)) {
    throw new Error(`Unknown policy phase "${phase}"; expected one of merge, deploy, all`);
  }

  const rules = resolveRules(profile, overrides);
  const planRef = typeof planPath === 'string' && planPath.trim() ? planPath.trim() : '<plan.json>';
  const validation = validatePlan(plan);

  if (!validation.ok) {
    const blockers = validation.problems.map(problem => ({
      code: 'INVALID_PLAN',
      at: problem.at,
      message: problem.message,
      remediation: `Fix structural plan error at ${problem.at}: ${problem.message}`,
    }));
    const warnings = validation.warnings.map(w => ({
      code: 'PLAN_WARNING',
      at: w.at,
      message: w.message,
    }));
    return {
      valid: false,
      profile: rules.name,
      rules,
      commit,
      mergeAllowed: false,
      deployAllowed: false,
      exitCode: 2,
      blockers,
      deployBlockers: [],
      warnings,
      nextCommands: [`verification-plan validate ${planRef}`],
      assessment: null,
      validation,
    };
  }

  const assessment = assessPlan(plan, { commit, changedFiles });
  const claimsById = new Map(plan.claims.map(claim => [claim.id, claim]));
  const gatesById = new Map(plan.gates.map(gate => [gate.id, gate]));
  const isMustShipGate = gate => Array.isArray(gate.claims)
    && gate.claims.some(id => claimsById.get(id)?.priority === 'must-ship');

  const mergeBlockers = [];
  const deployBlockers = [];
  const warnings = [];
  const mergeCommands = new Set();
  const deployCommands = new Set();
  const coveredWarningKeys = new Set();

  const recordMergeBlocker = (code, at, message, remediation, command = null) => {
    mergeBlockers.push({ code, at, message, remediation });
    if (command) mergeCommands.add(command);
  };
  const recordDeployBlocker = (code, at, message, remediation, command = null) => {
    deployBlockers.push({ code, at, message, remediation });
    if (command) deployCommands.add(command);
  };
  const recordWarning = (code, at, message) => {
    warnings.push({ code, at, message });
  };

  const evaluatePhaseGates = (targetPhase, addBlocker, addCommand) => {
    const prefix = targetPhase === 'deploy' ? 'DEPLOY' : 'MERGE';
    const phaseLabel = targetPhase === 'deploy' ? 'deploy' : 'merge';

    for (const gate of plan.gates) {
      if (gate.phase !== targetPhase) continue;

      const required = gate.required !== false;
      const stale = stalenessIssue(gate, commit, { changedFiles });
      const gap = observationGap(gate);
      const anomalies = telemetryAnomalies(gate);
      const runCmd = `verification-plan run ${planRef} --gate ${gate.id} --write`;

      if (gate.status === 'failed') {
        if (required) {
          addBlocker(
            `${prefix}_GATE_FAILED`,
            gate.id,
            `Required ${phaseLabel} gate ${gate.id} failed.`,
            `Fix the underlying failure for ${gate.id}, re-run it, and record concrete proof and observedCommit.`,
            runCmd,
          );
        } else if (rules.blockOptionalFailures) {
          addBlocker(
            `OPTIONAL_${prefix}_GATE_FAILED`,
            gate.id,
            `Optional ${phaseLabel} gate ${gate.id} failed.`,
            `Fix optional gate ${gate.id} or intentionally remove it before proceeding.`,
            runCmd,
          );
        } else {
          recordWarning(`OPTIONAL_${prefix}_GATE_FAILED`, gate.id, `Optional ${phaseLabel} gate ${gate.id} failed.`);
        }
      } else if (stale) {
        if (required) {
          addBlocker(
            `${prefix}_GATE_STALE`,
            gate.id,
            `Required ${phaseLabel} gate ${gate.id} is stale: ${stale}`,
            `Re-run ${gate.id} on the candidate commit or record a concrete non-placeholder applicability reason explaining why the earlier run still holds.`,
            runCmd,
          );
        } else {
          recordWarning(`OPTIONAL_${prefix}_GATE_STALE`, gate.id, `Optional ${phaseLabel} gate ${gate.id} is stale: ${stale}`);
        }
      } else if (gate.status !== 'passed') {
        const statusLabel = gate.status ?? 'planned';
        if (required) {
          addBlocker(
            `${prefix}_GATE_NOT_PASSED`,
            gate.id,
            `Required ${phaseLabel} gate ${gate.id} has status "${statusLabel}" instead of "passed".`,
            `Execute ${gate.id} and record concrete proof, honest boundary, and observedCommit.`,
            runCmd,
          );
        } else {
          recordWarning(`OPTIONAL_${prefix}_GATE_NOT_PASSED`, gate.id, `Optional ${phaseLabel} gate ${gate.id} is ${statusLabel}.`);
        }
      } else {
        if (gap) {
          coveredWarningKeys.add(`gap:${gate.id}`);
          if (required && rules.requireObservationFields) {
            addBlocker(
              'EMPTY_PROOF_OR_BOUNDARY',
              gate.id,
              `Passed ${phaseLabel} gate ${gate.id} ${gap}.`,
              `Update ${gate.id} with concrete observed proof (what was seen) and an honest boundary (what it does not show).`,
              `verification-plan show ${planRef}${commit ? ` --commit ${commit}` : ''}`,
            );
          } else {
            recordWarning('EMPTY_PROOF_OR_BOUNDARY', gate.id, `Passed ${phaseLabel} gate ${gate.id} ${gap}.`);
          }
        }

        if (anomalies.length > 0) {
          coveredWarningKeys.add(`errlog:${gate.id}`);
          const errCount = Number(gate.telemetry?.errorLogs || 0);
          const tapCmd = `verification-plan tap --no-error-logs -- ${gate.command}`;
          if (rules.blockSwallowedErrors) {
            addBlocker(
              'SWALLOWED_ERROR_LOGS',
              gate.id,
              `Passed ${phaseLabel} gate ${gate.id} emitted ${errCount} error log(s) in telemetry.`,
              `Inspect error logs emitted during ${gate.id}, fix any swallowed exception, and re-run under verification-plan tap --no-error-logs.`,
              tapCmd,
            );
          } else {
            recordWarning('SWALLOWED_ERROR_LOGS', gate.id, `Passed ${phaseLabel} gate ${gate.id} emitted ${errCount} error log(s) in telemetry.`);
          }
        }
      }

      if (targetPhase === 'merge' && required && isMustShipGate(gate) && gate.falsified?.observed !== true) {
        const baseRef = plan.subject?.base || 'main';
        const falsifyCmd = `verification-plan falsify --base ${baseRef} --plan ${planRef} --gate ${gate.id} --write -- ${gate.command}`;
        if (rules.requireFalsifiedMustShip) {
          addBlocker(
            'UNFALSIFIED_MUST_SHIP_GATE',
            gate.id,
            `Required must-ship merge gate ${gate.id} lacks observed falsification proof (falsified.observed !== true).`,
            `Prove ${gate.id} rejects a broken implementation by running falsification against base or a deliberate fault injection and setting falsified.observed: true.`,
            falsifyCmd,
          );
        } else {
          recordWarning(
            'UNFALSIFIED_MUST_SHIP_GATE',
            gate.id,
            `Required must-ship merge gate ${gate.id} has no observed falsification proof.`,
          );
        }
      }
    }
  };

  evaluatePhaseGates('merge', recordMergeBlocker, cmd => mergeCommands.add(cmd));
  evaluatePhaseGates('deploy', recordDeployBlocker, cmd => deployCommands.add(cmd));

  for (const receipt of plan.changeReceipts || []) {
    if (receipt.status === 'blocked') {
      if (rules.blockBlockedChangeReceipts) {
        recordMergeBlocker(
          'BLOCKED_CHANGE_RECEIPT',
          receipt.id,
          `Change receipt ${receipt.id} (${receipt.category}) is blocked: ${receipt.summary}`,
          `Resolve the ${receipt.category} hazard flagged by ${receipt.id}, add a verifying gate if needed, and re-scan the diff.`,
          'verification-plan scan --working-tree',
        );
      } else {
        recordWarning('BLOCKED_CHANGE_RECEIPT', receipt.id, `Change receipt ${receipt.id} (${receipt.category}) is blocked: ${receipt.summary}`);
      }
    } else if (receipt.status === 'attention') {
      if (!isAddressedAttentionReceipt(receipt)) {
        coveredWarningKeys.add(`attention:${receipt.id}`);
        if (rules.blockUnaddressedAttentionReceipts) {
          recordMergeBlocker(
            'UNADDRESSED_ATTENTION_RECEIPT',
            receipt.id,
            `Change receipt ${receipt.id} (${receipt.category}) requires attention with neither a substantive disposition nor a linked gate: ${receipt.summary}`,
            `Record a concrete disposition explaining why ${receipt.id} (${receipt.category}) is safe, or link it to a verifying gate in ${planRef}.`,
            'verification-plan scan --working-tree',
          );
        } else {
          recordWarning(
            'UNADDRESSED_ATTENTION_RECEIPT',
            receipt.id,
            `Change receipt ${receipt.id} (${receipt.category}) has neither a disposition nor a linked gate: ${receipt.summary}`,
          );
        }
      }
    } else if (receipt.status === 'not-checked') {
      recordWarning('UNCHECKED_CHANGE_RECEIPT', receipt.id, `Change receipt ${receipt.id} (${receipt.category}) was not checked: ${receipt.summary}`);
    }
  }

  for (const gap of plan.capabilityGaps || []) {
    if (gap.status !== 'open') continue;
    const blockedGates = Array.isArray(gap.blocksGates)
      ? gap.blocksGates.map(id => gatesById.get(id)).filter(Boolean)
      : [];
    const blocksMerge = blockedGates.some(gate => gate.phase === 'merge');
    const blocksDeploy = blockedGates.some(gate => gate.phase === 'deploy');
    const defaultRemediation = gap.bootstrap
      || `Bootstrap ${gap.capability} or document an accepted-limit rationale on ${gap.id}.`;

    if (blocksMerge) {
      const cmd = gap.capability === 'casework-adapter'
        ? 'verification-plan casework adapter node'
        : `verification-plan run ${planRef} --phase merge --write`;
      if (rules.blockOpenMergeCapabilityGaps) {
        recordMergeBlocker(
          'OPEN_MERGE_CAPABILITY_GAP',
          gap.id,
          `Open capability gap ${gap.id} (${gap.capability}) blocks merge gate(s): ${gap.impact}`,
          defaultRemediation,
          cmd,
        );
      } else {
        recordWarning('OPEN_MERGE_CAPABILITY_GAP', gap.id, `Open capability gap ${gap.id} (${gap.capability}) blocks merge gate(s): ${gap.impact}`);
      }
    }

    if (blocksDeploy) {
      recordDeployBlocker(
        'OPEN_DEPLOY_CAPABILITY_GAP',
        gap.id,
        `Open capability gap ${gap.id} (${gap.capability}) blocks deploy gate(s): ${gap.impact}`,
        defaultRemediation,
        `verification-plan run ${planRef} --phase deploy --write`,
      );
    }

    if (!blocksMerge && !blocksDeploy) {
      recordWarning('OPEN_CAPABILITY_GAP', gap.id, `Open capability gap ${gap.id} (${gap.capability}): ${gap.impact}`);
    }
  }

  for (const warn of validation.warnings) {
    if (coveredWarningKeys.has(`gap:${warn.at}`) && warn.message.includes('passed gate does not say')) continue;
    if (coveredWarningKeys.has(`errlog:${warn.at}`) && warn.message.includes('error log(s) observed in telemetry')) continue;
    if (coveredWarningKeys.has(`attention:${warn.at}`) && warn.message.includes('attention item has neither')) continue;

    if (rules.blockValidationWarnings) {
      recordMergeBlocker(
        'PLAN_WARNING',
        warn.at,
        warn.message,
        `Resolve validation warning at ${warn.at}: ${warn.message}`,
        `verification-plan validate ${planRef} --strict`,
      );
    } else {
      recordWarning('PLAN_WARNING', warn.at, warn.message);
    }
  }

  const mergeAllowed = mergeBlockers.length === 0;
  const deployAllowed = mergeAllowed && deployBlockers.length === 0;

  let activeBlockers;
  let activeCommands;
  let allowedForPhase;
  if (phase === 'deploy') {
    activeBlockers = [...mergeBlockers, ...deployBlockers];
    activeCommands = new Set([...mergeCommands, ...deployCommands]);
    allowedForPhase = deployAllowed;
  } else if (phase === 'all') {
    activeBlockers = [...mergeBlockers, ...deployBlockers];
    activeCommands = new Set([...mergeCommands, ...deployCommands]);
    allowedForPhase = mergeAllowed && deployAllowed;
  } else {
    activeBlockers = mergeBlockers;
    activeCommands = mergeCommands;
    allowedForPhase = mergeAllowed;
  }

  return {
    valid: true,
    profile: rules.name,
    rules,
    commit,
    mergeAllowed,
    deployAllowed,
    exitCode: allowedForPhase ? 0 : 1,
    blockers: activeBlockers,
    deployBlockers,
    warnings,
    nextCommands: [...activeCommands],
    assessment,
    validation,
  };
}
