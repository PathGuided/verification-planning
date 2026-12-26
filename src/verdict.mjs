import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { verifyExecutionReceipt } from './attestation.mjs';
import { validatePlan } from './plan.mjs';
import { scanChange } from './scan.mjs';

export const SAFETY_CONTRACT_SCHEMA = 'verification-planning.safety-contract.v1';

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const UI_EXCLUSION_RE = /\b(?:ui|frontend|browser|visual|screenshot|dom|css|template|view|render|screen|component|stylesheet)\b/i;
const MIGRATION_EXCLUSION_RE = /\b(?:migrat(?:ion|e|ions)|schema|ddl|sql)\b/i;
const DEPLOY_EXCLUSION_RE = /\b(?:deploy(?:ment)?(?:\s|-)?(?:config|manifest|rehearsal)|container|dockerfile|helm|terraform|k8s|kubernetes|infra)\b/i;
const EGRESS_EXCLUSION_RE = /\b(?:egress|external\s+(?:integration|host|network|api|service|endpoint)|outbound|network\s+destination|webhook|http\s+client|third-party)\b/i;
const ENV_EXCLUSION_RE = /\b(?:env(?:ironment)?\s+var(?:iable)?s?)\b/i;

const TEST_INTEGRITY_GATE_RE = /\b(?:deleted?\s+test|skipped?\s+test|test[- ]integrity|removed?\s+test|replaced?\s+test|weakened?\s+test)\b/i;
const AUTH_GATE_RE = /\b(?:auth|authoriz|permission|unauthoriz|forbidden|403|401|tenant|guard|rbac|acl|role|refus)\b/i;
const MIGRATION_GATE_RE = /\b(?:migrat|schema|ddl|sql|rollback|rolling|expand|contract|column|table|index)\b/i;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

function safeGit(repoDir, args) {
  const res = spawnSync('git', ['-C', resolve(repoDir), ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  });
  return { ok: res.status === 0, stdout: (res.stdout || '').trim(), stderr: (res.stderr || '').trim() };
}

function gitWorkingTreeChangedFiles(repoDir, baseRef = 'HEAD') {
  const trackedRes = safeGit(repoDir, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', baseRef]);
  if (!trackedRes.ok) return { ok: false, files: [], error: trackedRes.stderr };
  const untrackedRes = safeGit(repoDir, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard']);
  if (!untrackedRes.ok) return { ok: false, files: [], error: untrackedRes.stderr };
  const tracked = trackedRes.stdout ? trackedRes.stdout.split(/\r?\n/).map(normalizePath).filter(Boolean) : [];
  const untracked = untrackedRes.stdout ? untrackedRes.stdout.split(/\r?\n/).map(normalizePath).filter(Boolean) : [];
  return { ok: true, files: [...new Set([...tracked, ...untracked])].sort(), error: null };
}

function gitResolveSha(repoDir, ref) {
  if (!repoDir || !ref) return null;
  const res = safeGit(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (res.ok && res.stdout) return res.stdout;
  const fallback = safeGit(repoDir, ['rev-parse', '--verify', ref]);
  return fallback.ok && fallback.stdout ? fallback.stdout : null;
}

function gitTreeSha(repoDir, ref) {
  if (!repoDir || !ref) return null;
  const res = safeGit(repoDir, ['rev-parse', '--verify', `${ref}^{tree}`]);
  return res.ok && res.stdout ? res.stdout : null;
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOBSTAR>>/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function pathMatchesScope(file, scope) {
  const normFile = normalizePath(file);
  const normScope = normalizePath(scope);
  if (!normFile || !normScope) return false;
  if (normScope.includes('*')) return globToRegex(normScope).test(normFile);
  return normFile === normScope || normFile.startsWith(`${normScope}/`) || normScope.startsWith(`${normFile}/`);
}

function findScopeOverlaps(scopePaths, changedFiles) {
  if (!Array.isArray(scopePaths) || !scopePaths.length || !Array.isArray(changedFiles) || !changedFiles.length) {
    return [];
  }
  const hits = [];
  for (const file of changedFiles) {
    if (scopePaths.some(scope => pathMatchesScope(file, scope))) {
      hits.push(normalizePath(file));
    }
  }
  return [...new Set(hits)].sort();
}

function resolveScanOptions(repoDir, { base = null, head = 'HEAD', workingTree = false, specPath = null, plan = null } = {}) {
  if (workingTree) {
    return { base: base || 'HEAD', head: null, workingTree: true, specPath };
  }
  const targetHead = head || 'HEAD';
  const headSha = gitResolveSha(repoDir, targetHead);

  let effectiveBase = base;
  if (!effectiveBase && plan?.subject?.base && plan.subject.base !== 'working-tree') {
    const planBaseSha = gitResolveSha(repoDir, plan.subject.base);
    if (planBaseSha && planBaseSha !== headSha) effectiveBase = planBaseSha;
  }
  if (!effectiveBase && headSha) {
    const currentBranch = safeGit(repoDir, ['branch', '--show-current']).stdout;
    for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
      if (targetHead === 'HEAD' && candidate === currentBranch) continue;
      const mb = safeGit(repoDir, ['merge-base', candidate, headSha]);
      if (mb.ok && mb.stdout && mb.stdout !== headSha) {
        effectiveBase = mb.stdout;
        break;
      }
    }
  }
  if (!effectiveBase && headSha) {
    const parent = gitResolveSha(repoDir, `${headSha}~1`);
    effectiveBase = parent || EMPTY_TREE_SHA;
  }

  return {
    base: effectiveBase,
    head: headSha || targetHead,
    workingTree: false,
    specPath,
  };
}

function mapMissingCapability(item, openGapByCapability) {
  if (!openGapByCapability.size) return null;
  if (item.type === 'compared-it' || (item.type === 'rehearsed-it' && /migrat|schema|ddl/i.test(item.title || ''))) {
    if (openGapByCapability.has('isolated-database')) return 'isolated-database';
    if (openGapByCapability.has('migration-rehearsal')) return 'migration-rehearsal';
  }
  if (item.type === 'measured-it' && openGapByCapability.has('query-telemetry')) return 'query-telemetry';
  if (item.type === 'used-it' && openGapByCapability.has('http-boundary-harness')) return 'http-boundary-harness';
  if (item.type === 'looked-at-it' && openGapByCapability.has('browser-harness')) return 'browser-harness';
  if (item.type === 'tried-to-break-it' && openGapByCapability.has('casework-adapter')) return 'casework-adapter';
  return null;
}

function extractImpactAdditions(impact) {
  if (!isPlainObject(impact)) return { summary: null, extraObligations: [], extraBlockers: [] };

  const unupdatedCallers = Array.isArray(impact.unupdatedCallers) ? impact.unupdatedCallers : [];
  const untestedModules = Array.isArray(impact.untestedModules) ? impact.untestedModules : [];
  const danglingSchemaRefs = Array.isArray(impact.danglingSchemaRefs) ? impact.danglingSchemaRefs : [];
  const recommendedChecks = Array.isArray(impact.recommendedChecks) ? impact.recommendedChecks : [];

  const impactedFiles = [
    ...(Array.isArray(impact.impactedFiles) ? impact.impactedFiles : []),
    ...(Array.isArray(impact.affectedFiles) ? impact.affectedFiles : []),
    ...(Array.isArray(impact.transitiveFiles) ? impact.transitiveFiles : []),
    ...(Array.isArray(impact.blastRadius) ? impact.blastRadius : []),
    ...unupdatedCallers.map(c => c?.callerFile),
    ...untestedModules.map(m => m?.file),
    ...danglingSchemaRefs.map(d => d?.codeFile),
  ].map(item => (typeof item === 'string' ? normalizePath(item) : normalizePath(item?.path || item?.file || ''))).filter(Boolean);

  const entrypoints = [
    ...(Array.isArray(impact.entrypoints) ? impact.entrypoints : []),
    ...(Array.isArray(impact.affectedEntrypoints) ? impact.affectedEntrypoints : []),
    ...(Array.isArray(impact.routes) ? impact.routes : []),
  ].map(item => (typeof item === 'string' ? item : String(item?.name || item?.path || ''))).filter(Boolean);

  const extraObligations = [];
  const extraBlockers = [];
  const uniqueEntrypoints = [...new Set(entrypoints)];
  const uniqueFiles = [...new Set(impactedFiles)];

  for (const check of recommendedChecks) {
    if (!isPlainObject(check)) continue;
    extraObligations.push({
      phase: check.phase || 'merge',
      priority: check.priority || 'important',
      type: check.type || 'used-it',
      title: check.title || 'Verify semantically impacted caller or schema seam',
      failureHypothesis: check.failureHypothesis || '',
      trigger: Array.isArray(check.trigger) ? [...check.trigger] : [],
      scopePaths: Array.isArray(check.scopePaths) ? check.scopePaths.map(normalizePath).filter(Boolean) : [],
    });
  }

  if (unupdatedCallers.length > 0) {
    extraBlockers.push({
      code: 'unupdated-caller',
      severity: 'blocker',
      surface: 'scope-drift',
      items: unupdatedCallers.map(c => `${c.callerFile}:${c.line} -> ${c.symbol} (${c.kind})`),
      message: `${unupdatedCallers.length} untouched caller(s) still reference removed or signature-changed exports.`,
    });
  }

  if (danglingSchemaRefs.length > 0) {
    extraBlockers.push({
      code: 'dangling-schema-ref',
      severity: 'blocker',
      surface: 'schema-and-migrations',
      items: danglingSchemaRefs.map(d => `${d.codeFile}:${d.line} references ${d.identifier} (${d.ddlKind} in ${d.migrationFile})`),
      message: `${danglingSchemaRefs.length} live code reference(s) still read/write dropped or renamed schema identifier(s).`,
    });
  }

  if (uniqueEntrypoints.length > 0) {
    extraObligations.push({
      phase: 'merge',
      priority: 'must-ship',
      receiptType: 'used-it',
      title: 'Transitively impacted entrypoints work end-to-end',
      failureHypothesis: `Change breaks downstream entrypoint(s): ${uniqueEntrypoints.slice(0, 4).join(', ')}.`,
      trigger: uniqueEntrypoints,
      scopePaths: uniqueFiles,
      requiresFalsification: true,
      missingCapability: null,
    });
  }

  return {
    summary: {
      impactedFileCount: uniqueFiles.length,
      impactedFiles: uniqueFiles,
      affectedEntrypoints: uniqueEntrypoints,
      unupdatedCallerCount: unupdatedCallers.length,
      untestedModuleCount: untestedModules.length,
      danglingSchemaRefCount: danglingSchemaRefs.length,
    },
    extraObligations,
    extraBlockers,
  };
}

/**
 * Answer Q1 ("What would tell us if this code were safe to deploy?") purely from
 * deterministic diff, repository capability, spec, and optional impact-graph facts.
 */
export function buildSafetyContract({
  repoDir,
  base = null,
  head = 'HEAD',
  workingTree = false,
  specPath = null,
  impact = null,
} = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw new TypeError('buildSafetyContract requires repoDir');
  }
  const scanOpts = resolveScanOptions(repoDir, { base, head, workingTree, specPath });
  const scan = scanChange(repoDir, scanOpts);
  const { signals, filesBySurface, recommendations, spec } = scan;

  const openGaps = (recommendations.capabilityGaps || []).filter(g => g.status === 'open');
  const openGapByCapability = new Map(openGaps.map(g => [g.capability, g]));

  const obligations = [];
  let obIdx = 1;
  const pushObligation = (item, phase) => {
    const priority = item.priority || 'important';
    const receiptType = item.type || item.receiptType || 'ran-it';
    obligations.push({
      id: `OB-${obIdx++}`,
      phase,
      priority,
      receiptType,
      title: item.title || '',
      failureHypothesis: item.failureHypothesis || '',
      trigger: Array.isArray(item.trigger) ? [...item.trigger] : [],
      scopePaths: Array.isArray(item.scopePaths) ? [...new Set(item.scopePaths.map(normalizePath).filter(Boolean))] : [],
      requiresFalsification: item.requiresFalsification !== undefined
        ? Boolean(item.requiresFalsification)
        : (phase === 'merge' && (priority === 'must-ship' || receiptType === 'tried-to-break-it')),
      missingCapability: item.missingCapability !== undefined
        ? item.missingCapability
        : mapMissingCapability({ ...item, type: receiptType }, openGapByCapability),
    });
  };

  for (const item of recommendations.mergeReceipts || []) pushObligation(item, 'merge');
  for (const item of recommendations.deployReceipts || []) pushObligation(item, 'deploy');
  for (const item of recommendations.postDeployReceipts || []) pushObligation(item, 'post-deploy');

  const impactInfo = extractImpactAdditions(impact);
  for (const item of impactInfo.extraObligations) {
    pushObligation(item, item.phase);
  }

  // Machine-verified exclusions backed by concrete numeric predicates over the live diff.
  const verifiedExclusions = [];
  let vexIdx = 1;
  const pushExclusion = ({ category, surface, predicate, expression, explanation }) => {
    verifiedExclusions.push({
      id: `VEX-${vexIdx++}`,
      category,
      surface,
      reason: 'inapplicable-boundary',
      predicate,
      expression,
      verified: true,
      explanation,
    });
  };

  const uiFilesChanged = (filesBySurface['ui-frontend'] || []).length;
  if (!signals.hasUiChanges && uiFilesChanged === 0) {
    pushExclusion({
      category: 'Browser journey and visual captures',
      surface: 'ui-frontend',
      predicate: { metric: 'uiFilesChanged', operator: '===', expected: 0, actual: 0 },
      expression: 'uiFilesChanged === 0',
      explanation: 'No UI, template, or stylesheet files changed in this diff.',
    });
  }

  const migrationFilesChanged = signals.migrationFiles.length;
  const destructiveDdlCount = signals.destructiveDdl.length;
  const deployFilesChanged = signals.deployFiles.length;
  if (migrationFilesChanged === 0 && destructiveDdlCount === 0 && deployFilesChanged === 0) {
    pushExclusion({
      category: 'Database migration and deploy-config rehearsal',
      surface: 'schema-migrations',
      predicate: { metric: 'migrationAndDeployFilesChanged', operator: '===', expected: 0, actual: 0 },
      expression: 'migrationFilesChanged === 0 && destructiveDdlCount === 0 && deployFilesChanged === 0',
      explanation: 'No schema migrations, DDL statements, or deployment manifests changed in this diff.',
    });
  }

  const outboundHostsAdded = signals.outboundHosts.length;
  const httpClientFilesChanged = signals.httpClientFiles.length;
  const newEnvVarsAdded = signals.newEnvVars.length;
  const hasExternalSpecSignal = Boolean(spec?.riskSignals?.includes('external-service'));
  if (outboundHostsAdded === 0 && httpClientFilesChanged === 0 && newEnvVarsAdded === 0 && !hasExternalSpecSignal) {
    pushExclusion({
      category: 'Post-deploy external integration watch',
      surface: 'network-and-egress',
      predicate: { metric: 'externalEgressAndEnvChanges', operator: '===', expected: 0, actual: 0 },
      expression: 'outboundHostsAdded === 0 && httpClientFilesChanged === 0 && newEnvVarsAdded === 0',
      explanation: 'No new external network destinations, HTTP clients, or environment variables were introduced.',
    });
  }

  const authFilesChanged = signals.authFiles.length;
  const removedAuthGuards = signals.removedAuthGuards.length;
  const hasAuthSpecSignal = Boolean(spec?.riskSignals?.includes('auth/tenant-isolation'));
  if (authFilesChanged === 0 && removedAuthGuards === 0 && !hasAuthSpecSignal) {
    pushExclusion({
      category: 'Authorization and tenant isolation boundary checks',
      surface: 'auth-security',
      predicate: { metric: 'authSurfaceChanges', operator: '===', expected: 0, actual: 0 },
      expression: 'authFilesChanged === 0 && removedAuthGuards === 0',
      explanation: 'No auth or permission files changed and no authorization guards were removed.',
    });
  }

  const dataQueryFilesChanged = (filesBySurface['data-queries'] || []).length;
  if (dataQueryFilesChanged === 0 && migrationFilesChanged === 0 && signals.possibleNPlusOne.length === 0) {
    pushExclusion({
      category: 'Database query integration checks',
      surface: 'data-queries',
      predicate: { metric: 'dataQueryFilesChanged', operator: '===', expected: 0, actual: 0 },
      expression: 'dataQueryFilesChanged === 0 && migrationFilesChanged === 0',
      explanation: 'No database query or schema files changed in this diff.',
    });
  }

  // Deterministic blockers that must be addressed before shipping.
  const blockersToPlan = [];
  if (signals.deletedTests.length > 0) {
    blockersToPlan.push({
      code: 'deleted-test',
      severity: 'blocker',
      surface: 'test-integrity',
      items: [...signals.deletedTests],
      message: `Deleted test file(s) in diff: ${signals.deletedTests.join(', ')}`,
    });
  }
  if (signals.skippedTests.length > 0) {
    blockersToPlan.push({
      code: 'skipped-test',
      severity: 'blocker',
      surface: 'test-integrity',
      items: [...signals.skippedTests],
      message: `Skipped test(s) introduced in diff: ${signals.skippedTests.join('; ')}`,
    });
  }
  if (signals.weakenedTests.length > 0) {
    blockersToPlan.push({
      code: 'weakened-test',
      severity: 'blocker',
      surface: 'test-integrity',
      items: [...signals.weakenedTests],
      message: `Reduced test assertions in diff: ${signals.weakenedTests.join('; ')}`,
    });
  }
  if (signals.removedAuthGuards.length > 0) {
    blockersToPlan.push({
      code: 'removed-auth-guard',
      severity: 'blocker',
      surface: 'permissions-and-auth',
      items: [...signals.removedAuthGuards],
      message: `Authorization guard removed in diff: ${signals.removedAuthGuards.join('; ')}`,
    });
  }
  if (signals.destructiveDdl.length > 0) {
    blockersToPlan.push({
      code: 'destructive-ddl',
      severity: 'blocker',
      surface: 'schema-and-migrations',
      items: [...signals.destructiveDdl],
      message: `Destructive or lock-risk DDL in diff: ${signals.destructiveDdl.join('; ')}`,
    });
  }
  for (const gap of openGaps) {
    blockersToPlan.push({
      code: 'open-capability-gap',
      severity: 'blocker',
      capability: gap.capability,
      gapId: gap.id,
      message: gap.impact,
      bootstrap: gap.bootstrap ?? null,
    });
  }
  for (const blocker of impactInfo.extraBlockers) {
    blockersToPlan.push(blocker);
  }

  return {
    schema: SAFETY_CONTRACT_SCHEMA,
    subject: scan.subject,
    posture: recommendations.posture,
    changedFiles: scan.changedFiles,
    surfaces: scan.surfaces,
    obligations,
    verifiedExclusions,
    blockersToPlan,
    impactSummary: impactInfo.summary,
  };
}

function gateTextBundle(gate, claimMap, failureMap) {
  const parts = [gate.title, gate.description, gate.kind, gate.command];
  for (const cid of Array.isArray(gate.claims) ? gate.claims : []) {
    const c = claimMap.get(cid);
    if (c?.statement) parts.push(c.statement);
  }
  for (const fid of Array.isArray(gate.rejects) ? gate.rejects : []) {
    const f = failureMap.get(fid);
    if (f?.statement) parts.push(f.statement);
  }
  return parts.filter(Boolean).join(' ');
}

function isMustShipGate(gate, claimMap) {
  if (gate.priority === 'must-ship') return true;
  if (!Array.isArray(gate.claims)) return false;
  return gate.claims.some(cid => claimMap.get(cid)?.priority === 'must-ship');
}

function classifyVerificationErrors(errors) {
  const isGateDefError = e => e.includes('gateDigest mismatch')
    || e.includes('does not match gate phase')
    || e.includes('does not match gate required');
  const gateDefChanged = errors.some(isGateDefError);
  const nonGateDefTamper = errors.some(e => !isGateDefError(e));
  return { gateDefChanged, nonGateDefTamper };
}

function evaluateReceiptTelemetry(receipt) {
  const problems = [];
  const t = receipt?.telemetry;
  if (!isPlainObject(t)) {
    return ['receipt is missing telemetry object'];
  }
  const logsErrors = t.logs?.errors;
  const flatErrors = t.errorLogs;
  if (logsErrors !== undefined && (!Number.isInteger(logsErrors) || logsErrors < 0)) {
    problems.push(`invalid telemetry.logs.errors (${String(logsErrors)})`);
  }
  if (flatErrors !== undefined && (!Number.isInteger(flatErrors) || flatErrors < 0)) {
    problems.push(`invalid telemetry.errorLogs (${String(flatErrors)})`);
  }
  const effectiveErrorLogs = Math.max(Number(logsErrors ?? 0), Number(flatErrors ?? 0));
  if (effectiveErrorLogs > 0) {
    problems.push(`observed ${effectiveErrorLogs} error log(s)`);
  }

  const spanErrors = t.spans?.errorCount;
  if (spanErrors !== undefined && (!Number.isInteger(spanErrors) || spanErrors < 0)) {
    problems.push(`invalid telemetry.spans.errorCount (${String(spanErrors)})`);
  } else if (Number(spanErrors ?? 0) > 0) {
    problems.push(`observed ${spanErrors} error span(s)`);
  }

  if (t.anomalies !== undefined && !Array.isArray(t.anomalies)) {
    problems.push('telemetry.anomalies must be an array');
  } else if (Array.isArray(t.anomalies) && t.anomalies.length > 0) {
    const details = t.anomalies.map(a => (typeof a === 'string' ? a : (a?.message || a?.kind || 'anomaly'))).join('; ');
    problems.push(`observed ${t.anomalies.length} telemetry anomal${t.anomalies.length === 1 ? 'y' : 'ies'}: ${details}`);
  }

  return problems;
}

function verifyFreshnessOrCarryForward({ receipt, gate, currentHeadSha, currentTreeSha, repoDir, workingTree = false }) {
  const observedHead = receipt?.repo?.headSha;
  if (typeof observedHead !== 'string' || !observedHead.trim()) {
    return { ok: false, reason: 'receipt does not record repo.headSha' };
  }
  if (!currentHeadSha) {
    return { ok: false, reason: 'cannot verify receipt freshness because current headSha is unknown' };
  }

  // In workingTree mode, check whether uncommitted tracked/untracked changes exist relative to HEAD.
  if (workingTree && repoDir) {
    const wtFromHead = gitWorkingTreeChangedFiles(repoDir, currentHeadSha);
    if (!wtFromHead.ok) {
      return { ok: false, reason: `failed to inspect working tree changes: ${wtFromHead.error}` };
    }
    if (wtFromHead.files.length > 0) {
      if (!Array.isArray(gate.scopePaths) || gate.scopePaths.length === 0) {
        return {
          ok: false,
          reason: `working tree has uncommitted changes (${wtFromHead.files.slice(0, 4).join(', ')}), and gate has no scopePaths for Git-verified carry-forward`,
        };
      }
      if (observedHead !== currentHeadSha) {
        const isAncestor = safeGit(repoDir, ['merge-base', '--is-ancestor', observedHead, currentHeadSha]);
        if (!isAncestor.ok) {
          return {
            ok: false,
            reason: `receipt commit ${observedHead.slice(0, 8)} is not an ancestor of ${currentHeadSha.slice(0, 8)}`,
          };
        }
      }
      const wtFromObserved = gitWorkingTreeChangedFiles(repoDir, observedHead);
      if (!wtFromObserved.ok) {
        return { ok: false, reason: `failed to compute git diff from ${observedHead.slice(0, 8)} to working tree: ${wtFromObserved.error}` };
      }
      const overlapping = findScopeOverlaps(gate.scopePaths, wtFromObserved.files);
      if (overlapping.length > 0) {
        return {
          ok: false,
          reason: `receipt ran on ${observedHead.slice(0, 8)}, and scoped file(s) changed in working tree: ${overlapping.join(', ')}`,
        };
      }
      return { ok: true, carriedForward: true };
    }
  }

  if (observedHead === currentHeadSha) {
    if (currentTreeSha && typeof receipt.repo?.treeSha === 'string' && receipt.repo.treeSha !== currentTreeSha) {
      return { ok: false, reason: `receipt treeSha ${receipt.repo.treeSha.slice(0, 8)} does not match HEAD tree ${currentTreeSha.slice(0, 8)}` };
    }
    return { ok: true, carriedForward: false };
  }

  // Earlier commit: carry-forward is allowed ONLY via Git-proven zero overlap on non-empty gate.scopePaths.
  if (!repoDir) {
    return {
      ok: false,
      reason: `receipt ran on ${observedHead.slice(0, 8)} instead of ${currentHeadSha.slice(0, 8)}, and repoDir was not provided to verify carry-forward in Git`,
    };
  }
  if (!Array.isArray(gate.scopePaths) || gate.scopePaths.length === 0) {
    return {
      ok: false,
      reason: `receipt ran on ${observedHead.slice(0, 8)} instead of ${currentHeadSha.slice(0, 8)}, and gate has no scopePaths for Git-verified carry-forward`,
    };
  }

  const isAncestor = safeGit(repoDir, ['merge-base', '--is-ancestor', observedHead, currentHeadSha]);
  if (!isAncestor.ok) {
    return {
      ok: false,
      reason: `receipt commit ${observedHead.slice(0, 8)} is not an ancestor of ${currentHeadSha.slice(0, 8)}`,
    };
  }

  const diffRes = safeGit(repoDir, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', `${observedHead}..${currentHeadSha}`]);
  if (!diffRes.ok) {
    return {
      ok: false,
      reason: `failed to compute git diff ${observedHead.slice(0, 8)}..${currentHeadSha.slice(0, 8)}: ${diffRes.stderr}`,
    };
  }

  const changedSinceReceipt = diffRes.stdout
    ? diffRes.stdout.split(/\r?\n/).map(normalizePath).filter(Boolean)
    : [];
  const overlapping = findScopeOverlaps(gate.scopePaths, changedSinceReceipt);
  if (overlapping.length > 0) {
    return {
      ok: false,
      reason: `receipt ran on ${observedHead.slice(0, 8)}, and scoped file(s) changed before ${currentHeadSha.slice(0, 8)}: ${overlapping.join(', ')}`,
    };
  }

  return { ok: true, carriedForward: true };
}

function evaluateSingleReceipt({
  receipt,
  gate,
  plan,
  claimMap,
  currentHeadSha,
  currentTreeSha,
  repoDir,
  workingTree = false,
  effectiveArtifactBaseDir,
  publicKey,
  hmacSecret,
  requireSignature,
  requireFalsifiedMustShip,
}) {
  const verify = verifyExecutionReceipt(receipt, {
    plan,
    gate,
    artifactBaseDir: effectiveArtifactBaseDir,
    publicKey,
    hmacSecret,
    requireSignature,
  });

  if (!verify.valid) {
    const { gateDefChanged, nonGateDefTamper } = classifyVerificationErrors(verify.errors);
    return {
      ok: false,
      tampered: nonGateDefTamper,
      gateDefChanged: gateDefChanged && !nonGateDefTamper,
      stale: false,
      unfalsified: false,
      code: gateDefChanged && !nonGateDefTamper ? 'gate-definition-changed' : 'tampered-receipt',
      message: `${gate.id}: ${verify.errors.join('; ')}`,
      receipt,
    };
  }

  if (receipt.execution?.ok !== true || receipt.execution?.exitCode !== 0 || receipt.execution?.timedOut === true) {
    return {
      ok: false,
      tampered: false,
      gateDefChanged: false,
      stale: false,
      unfalsified: false,
      code: 'gate-failed',
      message: `${gate.id}: execution did not pass cleanly (ok=${String(receipt.execution?.ok)}, exitCode=${String(receipt.execution?.exitCode)}, timedOut=${String(receipt.execution?.timedOut)})`,
      receipt,
    };
  }

  if (receipt.repo?.dirtyAfter !== false) {
    return {
      ok: false,
      tampered: false,
      gateDefChanged: false,
      stale: false,
      unfalsified: false,
      code: 'dirty-worktree',
      message: `${gate.id}: working tree was dirty after execution (dirtyAfter=${String(receipt.repo?.dirtyAfter)})`,
      receipt,
    };
  }

  const telemetryProblems = evaluateReceiptTelemetry(receipt);
  if (telemetryProblems.length > 0) {
    return {
      ok: false,
      tampered: false,
      gateDefChanged: false,
      stale: false,
      unfalsified: false,
      code: 'telemetry-error',
      message: `${gate.id}: ${telemetryProblems.join('; ')}`,
      receipt,
    };
  }

  const freshness = verifyFreshnessOrCarryForward({
    receipt,
    gate,
    currentHeadSha,
    currentTreeSha,
    repoDir,
    workingTree,
  });
  if (!freshness.ok) {
    return {
      ok: false,
      tampered: false,
      gateDefChanged: false,
      stale: true,
      unfalsified: false,
      code: 'stale-receipt',
      message: `${gate.id}: ${freshness.reason}`,
      receipt,
    };
  }

  if (requireFalsifiedMustShip && gate.phase === 'merge' && gate.required === true && isMustShipGate(gate, claimMap)) {
    if (receipt.falsification?.observed !== true) {
      return {
        ok: false,
        tampered: false,
        gateDefChanged: false,
        stale: false,
        unfalsified: true,
        code: 'unfalsified-must-ship',
        message: `${gate.id}: must-ship required merge gate lacks verified falsification.observed === true in its execution receipt`,
        receipt,
      };
    }
  }

  return {
    ok: true,
    tampered: false,
    gateDefChanged: false,
    stale: false,
    unfalsified: false,
    carriedForward: freshness.carriedForward,
    receipt,
  };
}

function extractFileFromSignal(entry) {
  const str = String(entry ?? '');
  const colonIdx = str.indexOf(':');
  return normalizePath(colonIdx > 0 ? str.slice(0, colonIdx) : str);
}

/**
 * Answer Q2 ("Based on that, is it safe to deploy now?") fail-closed using ONLY
 * cryptographically/structurally verified execution receipts and live Git facts.
 * Never trusts hand-edited `gate.status`, `gate.proof`, or `gate.applicability` prose.
 */
export function decideDeploySafety({
  plan,
  receipts = [],
  repoDir = null,
  base = null,
  head = 'HEAD',
  workingTree = false,
  specPath = null,
  artifactBaseDir = null,
  publicKey = null,
  hmacSecret = null,
  requireSignature = false,
  requireFalsifiedMustShip = true,
  requireDeployRehearsal = true,
} = {}) {
  const evidenceSummary = {
    verifiedReceipts: 0,
    unattestedGates: 0,
    tamperedReceipts: 0,
    staleReceipts: 0,
    contradictedExclusions: 0,
    uncoveredDiffHazards: 0,
    unfalsifiedMustShip: 0,
  };
  const blockers = [];
  let hasUnsafeBlocker = false;
  let hasMergeBlocker = false;

  const pushBlocker = ({ code, gateId = undefined, message, command = undefined, unsafe = true, affectsMerge = true }) => {
    const entry = { code, message };
    if (gateId !== undefined) entry.gateId = gateId;
    if (command !== undefined) entry.command = command;
    blockers.push(entry);
    if (unsafe) hasUnsafeBlocker = true;
    if (affectsMerge) hasMergeBlocker = true;
  };

  // Resolve current headSha deterministically.
  let currentHeadSha = null;
  let currentTreeSha = null;
  if (repoDir) {
    const targetRef = workingTree ? 'HEAD' : (head || 'HEAD');
    currentHeadSha = gitResolveSha(repoDir, targetRef);
    currentTreeSha = currentHeadSha ? gitTreeSha(repoDir, currentHeadSha) : null;
  } else if (typeof head === 'string' && COMMIT_SHA_RE.test(head)) {
    currentHeadSha = head;
  } else if (typeof plan?.subject?.head === 'string' && COMMIT_SHA_RE.test(plan.subject.head)) {
    currentHeadSha = plan.subject.head;
  } else if (Array.isArray(receipts)) {
    const heads = [...new Set(receipts.map(r => r?.repo?.headSha).filter(h => typeof h === 'string' && h.trim()))];
    if (heads.length === 1) currentHeadSha = heads[0];
  }

  // Rule 1: Plan must pass validatePlan(plan).
  const planValidation = validatePlan(plan);
  if (!planValidation.ok) {
    for (const problem of planValidation.problems) {
      pushBlocker({
        code: 'invalid-plan',
        message: `${problem.at}: ${problem.message}`,
        unsafe: true,
        affectsMerge: true,
      });
    }
    return {
      verdict: 'UNSAFE',
      safeToMerge: false,
      safeToDeploy: false,
      exitCode: 1,
      headSha: currentHeadSha,
      evidenceSummary,
      blockers,
      deployPhase: { status: 'unsafe', requiredGates: [], verifiedGates: [] },
      postDeployWatch: { status: 'not-applicable', pendingGates: [] },
    };
  }

  const effectiveArtifactBaseDir = artifactBaseDir ?? repoDir ?? null;
  const claimMap = new Map(plan.claims.map(c => [c.id, c]));
  const failureMap = new Map(plan.failureHypotheses.map(f => [f.id, f]));
  const gateMap = new Map(plan.gates.map(g => [g.id, g]));

  // Index receipts by gateId (preserving order so later entries are newer when timestamps tie).
  const receiptsByGate = new Map();
  const receiptList = Array.isArray(receipts) ? receipts : [];
  for (const r of receiptList) {
    const gid = isPlainObject(r) && typeof r.gateId === 'string' ? r.gateId : null;
    if (!gid) {
      evidenceSummary.tamperedReceipts += 1;
      pushBlocker({
        code: 'tampered-receipt',
        message: 'receipts array contains a malformed receipt without gateId',
        unsafe: true,
        affectsMerge: true,
      });
      continue;
    }
    if (!receiptsByGate.has(gid)) receiptsByGate.set(gid, []);
    receiptsByGate.get(gid).push(r);
  }

  // Rule 2, 3, 4: Verify required merge gates and (when requireDeployRehearsal) required deploy gates.
  const verifiedRequiredGateIds = new Set();
  const verifiedDeployGateIds = [];
  const requiredDeployGateIds = plan.gates
    .filter(g => g.phase === 'deploy' && g.required === true)
    .map(g => g.id);
  let deployHasUnsafeIssue = false;

  for (const gate of plan.gates) {
    const isRequiredMerge = gate.phase === 'merge' && gate.required === true;
    const isRequiredDeploy = gate.phase === 'deploy' && gate.required === true;
    const enforceGate = isRequiredMerge || (isRequiredDeploy && requireDeployRehearsal);

    const candidates = receiptsByGate.get(gate.id) || [];

    if (!enforceGate && !isRequiredDeploy && gate.phase !== 'post-deploy') {
      // Optional gate: still flag cryptographic tampering if a tampered receipt was provided.
      for (const candidate of candidates) {
        const check = verifyExecutionReceipt(candidate, {
          plan,
          gate,
          artifactBaseDir: effectiveArtifactBaseDir,
          publicKey,
          hmacSecret,
          requireSignature,
        });
        if (!check.valid) {
          const { nonGateDefTamper } = classifyVerificationErrors(check.errors);
          if (nonGateDefTamper) {
            evidenceSummary.tamperedReceipts += 1;
            pushBlocker({
              code: 'tampered-receipt',
              gateId: gate.id,
              message: `${gate.id}: ${check.errors.join('; ')}`,
              command: gate.command,
              unsafe: true,
              affectsMerge: true,
            });
          }
        }
      }
      continue;
    }

    if (gate.phase === 'post-deploy') {
      // Handled in postDeployWatch below (still check for cryptographic tampering if receipts exist).
      for (const candidate of candidates) {
        const check = verifyExecutionReceipt(candidate, {
          plan,
          gate,
          artifactBaseDir: effectiveArtifactBaseDir,
          publicKey,
          hmacSecret,
          requireSignature,
        });
        if (!check.valid) {
          const { nonGateDefTamper } = classifyVerificationErrors(check.errors);
          if (nonGateDefTamper) {
            evidenceSummary.tamperedReceipts += 1;
            pushBlocker({
              code: 'tampered-receipt',
              gateId: gate.id,
              message: `${gate.id}: ${check.errors.join('; ')}`,
              command: gate.command,
              unsafe: true,
              affectsMerge: true,
            });
          }
        }
      }
      continue;
    }

    if (candidates.length === 0) {
      if (!enforceGate) continue;
      evidenceSummary.unattestedGates += 1;
      const spoofedPass = gate.status === 'passed';
      if (isRequiredDeploy && spoofedPass) deployHasUnsafeIssue = true;
      pushBlocker({
        code: 'unattested-gate',
        gateId: gate.id,
        message: spoofedPass
          ? `${gate.id} claims status="passed" without a verified execution receipt`
          : `${gate.id} (${gate.phase}) has no execution receipt`,
        command: gate.command,
        unsafe: spoofedPass,
        affectsMerge: isRequiredMerge || spoofedPass,
      });
      continue;
    }

    // Evaluate all candidate receipts for this gate in chronological order (stable by input order).
    const sortedCandidates = candidates
      .map((receipt, index) => ({ receipt, index, ts: Date.parse(receipt?.observedAt || '') }))
      .sort((a, b) => {
        const aValid = Number.isFinite(a.ts);
        const bValid = Number.isFinite(b.ts);
        if (aValid && bValid && a.ts !== b.ts) return a.ts - b.ts;
        return a.index - b.index;
      })
      .map(item => item.receipt);

    const evaluations = sortedCandidates.map(receipt => evaluateSingleReceipt({
      receipt,
      gate,
      plan,
      claimMap,
      currentHeadSha,
      currentTreeSha,
      repoDir,
      workingTree,
      effectiveArtifactBaseDir,
      publicKey,
      hmacSecret,
      requireSignature,
      requireFalsifiedMustShip,
    }));

    // Fail closed if ANY candidate receipt for this gate was cryptographically tampered.
    const tamperedEval = evaluations.find(e => e.tampered);
    if (tamperedEval) {
      evidenceSummary.tamperedReceipts += 1;
      if (isRequiredDeploy) deployHasUnsafeIssue = true;
      pushBlocker({
        code: 'tampered-receipt',
        gateId: gate.id,
        message: tamperedEval.message,
        command: gate.command,
        unsafe: true,
        affectsMerge: true,
      });
      continue;
    }

    // Prefer the latest receipt observed at currentHeadSha; otherwise evaluate the latest overall candidate.
    const exactHeadEvals = evaluations.filter(e => e.receipt?.repo?.headSha === currentHeadSha);
    const chosen = exactHeadEvals.length > 0
      ? exactHeadEvals[exactHeadEvals.length - 1]
      : evaluations[evaluations.length - 1];

    if (chosen.ok) {
      evidenceSummary.verifiedReceipts += 1;
      verifiedRequiredGateIds.add(gate.id);
      if (isRequiredDeploy) verifiedDeployGateIds.push(gate.id);
      continue;
    }

    // No passing receipt: report the chosen candidate's failure reason.
    if (!enforceGate) {
      if (isRequiredDeploy) deployHasUnsafeIssue = true;
      continue;
    }
    if (chosen.gateDefChanged) evidenceSummary.tamperedReceipts += 1;
    if (chosen.stale) evidenceSummary.staleReceipts += 1;
    if (chosen.unfalsified) evidenceSummary.unfalsifiedMustShip += 1;
    if (isRequiredDeploy) deployHasUnsafeIssue = true;

    pushBlocker({
      code: chosen.code,
      gateId: gate.id,
      message: chosen.message,
      command: gate.command,
      unsafe: true,
      affectsMerge: isRequiredMerge || chosen.gateDefChanged || chosen.tampered,
    });
  }

  // Evaluate post-deploy watch gates separately (never blocks merge/deploy unless tampered).
  const postDeployGates = plan.gates.filter(g => g.phase === 'post-deploy');
  const pendingPostDeployGates = [];
  let postDeployFailed = false;
  for (const gate of postDeployGates) {
    const candidates = receiptsByGate.get(gate.id) || [];
    if (candidates.length === 0) {
      pendingPostDeployGates.push(gate.id);
      continue;
    }
    const evals = candidates.map(receipt => evaluateSingleReceipt({
      receipt,
      gate,
      plan,
      claimMap,
      currentHeadSha,
      currentTreeSha,
      repoDir,
      workingTree,
      effectiveArtifactBaseDir,
      publicKey,
      hmacSecret,
      requireSignature,
      requireFalsifiedMustShip: false,
    }));
    if (!evals.some(e => e.tampered) && evals.some(e => e.ok)) {
      evidenceSummary.verifiedReceipts += 1;
    } else {
      postDeployFailed = true;
      pendingPostDeployGates.push(gate.id);
    }
  }

  // Rule 5: Live scanChange cross-checks when repoDir is supplied.
  if (repoDir) {
    const scanOpts = resolveScanOptions(repoDir, { base, head, workingTree, specPath, plan });
    const liveScan = scanChange(repoDir, scanOpts);
    const { signals, filesBySurface } = liveScan;

    // 5a. Contradicted exclusions
    for (const ex of Array.isArray(plan.excludedChecks) ? plan.excludedChecks : []) {
      if (ex.reason !== 'inapplicable-boundary') continue;
      const exText = [ex.category, ex.explanation, ex.target].filter(Boolean).join(' ');
      const contradictions = [];

      if (UI_EXCLUSION_RE.test(exText) && (signals.hasUiChanges || (filesBySurface['ui-frontend']?.length ?? 0) > 0)) {
        contradictions.push(`UI files changed: ${(filesBySurface['ui-frontend'] || []).join(', ')}`);
      }
      if (MIGRATION_EXCLUSION_RE.test(exText) && (signals.migrationFiles.length > 0 || signals.destructiveDdl.length > 0)) {
        const items = [...signals.migrationFiles, ...signals.destructiveDdl];
        contradictions.push(`migrations/DDL changed: ${items.join(', ')}`);
      }
      if (DEPLOY_EXCLUSION_RE.test(exText) && signals.deployFiles.length > 0) {
        contradictions.push(`deploy config changed: ${signals.deployFiles.join(', ')}`);
      }
      if (EGRESS_EXCLUSION_RE.test(exText) && (signals.outboundHosts.length > 0 || signals.httpClientFiles.length > 0)) {
        const items = [...signals.outboundHosts, ...signals.httpClientFiles];
        contradictions.push(`external egress changed: ${items.join(', ')}`);
      }
      if (ENV_EXCLUSION_RE.test(exText) && signals.newEnvVars.length > 0) {
        contradictions.push(`new env vars added: ${signals.newEnvVars.join(', ')}`);
      }

      if (contradictions.length > 0) {
        evidenceSummary.contradictedExclusions += 1;
        pushBlocker({
          code: 'exclusion-contradicted-by-diff',
          message: `${ex.id} ("${ex.category}") claims inapplicable-boundary, contradicted by live diff (${contradictions.join('; ')})`,
          unsafe: true,
          affectsMerge: true,
        });
      }
    }

    // Helper: check whether a changeReceipt category links to a verified required gate.
    const verifiedGatesForChangeCategory = category => {
      const linked = new Set();
      for (const cr of Array.isArray(plan.changeReceipts) ? plan.changeReceipts : []) {
        if (cr.category !== category || !Array.isArray(cr.gates)) continue;
        for (const gid of cr.gates) {
          if (verifiedRequiredGateIds.has(gid)) linked.add(gid);
        }
      }
      return linked;
    };

    const verifiedRequiredGates = [...verifiedRequiredGateIds].map(id => gateMap.get(id)).filter(Boolean);

    // 5b. Uncovered diff hazards: deleted or skipped tests
    const testIntegrityHazards = [
      ...signals.deletedTests.map(f => `deleted test: ${f}`),
      ...signals.skippedTests.map(s => `skipped test: ${s}`),
    ];
    if (testIntegrityHazards.length > 0) {
      const hazardFiles = [
        ...signals.deletedTests.map(normalizePath),
        ...signals.skippedTests.map(extractFileFromSignal),
      ].filter(Boolean);
      const linkedTestGates = verifiedGatesForChangeCategory('test-integrity');
      const covered = linkedTestGates.size > 0 || verifiedRequiredGates.some(gate => {
        const scopeCovers = Array.isArray(gate.scopePaths) && findScopeOverlaps(gate.scopePaths, hazardFiles).length > 0;
        const textCovers = TEST_INTEGRITY_GATE_RE.test(gateTextBundle(gate, claimMap, failureMap));
        return scopeCovers || textCovers;
      });
      if (!covered) {
        evidenceSummary.uncoveredDiffHazards += 1;
        pushBlocker({
          code: 'uncovered-diff-hazard',
          message: `Live diff deleted or skipped test(s) without a verified required receipt covering test integrity: ${testIntegrityHazards.join('; ')}`,
          unsafe: true,
          affectsMerge: true,
        });
      }
    }

    // 5b. Uncovered diff hazards: removed auth guards
    if (signals.removedAuthGuards.length > 0) {
      const authHazardFiles = signals.removedAuthGuards.map(extractFileFromSignal).filter(Boolean);
      const linkedAuthGates = verifiedGatesForChangeCategory('permissions-and-auth');
      const covered = linkedAuthGates.size > 0 || verifiedRequiredGates.some(gate => {
        const textCovers = AUTH_GATE_RE.test(gateTextBundle(gate, claimMap, failureMap));
        const scopeCovers = Array.isArray(gate.scopePaths) && findScopeOverlaps(gate.scopePaths, authHazardFiles).length > 0;
        return (scopeCovers && (gate.type === 'tried-to-break-it' || textCovers))
          || (gate.type === 'tried-to-break-it' && textCovers);
      });
      if (!covered) {
        evidenceSummary.uncoveredDiffHazards += 1;
        pushBlocker({
          code: 'uncovered-diff-hazard',
          message: `Live diff removed auth guard(s) without a verified required receipt proving unauthorized refusal: ${signals.removedAuthGuards.join('; ')}`,
          unsafe: true,
          affectsMerge: true,
        });
      }
    }

    // 5b. Uncovered diff hazards: destructive DDL
    if (signals.destructiveDdl.length > 0) {
      const ddlFiles = signals.destructiveDdl.map(extractFileFromSignal).filter(Boolean);
      const linkedMigrationGates = verifiedGatesForChangeCategory('schema-and-migrations');
      const covered = linkedMigrationGates.size > 0 || verifiedRequiredGates.some(gate => {
        const isRehearsal = gate.phase === 'deploy' || gate.type === 'rehearsed-it';
        if (!isRehearsal) return false;
        const scopeCovers = Array.isArray(gate.scopePaths) && findScopeOverlaps(gate.scopePaths, ddlFiles).length > 0;
        const textCovers = MIGRATION_GATE_RE.test(gateTextBundle(gate, claimMap, failureMap));
        return scopeCovers || textCovers;
      });
      if (!covered) {
        evidenceSummary.uncoveredDiffHazards += 1;
        pushBlocker({
          code: 'uncovered-diff-hazard',
          message: `Live diff introduces destructive DDL without a verified required migration rehearsal receipt: ${signals.destructiveDdl.join('; ')}`,
          unsafe: true,
          affectsMerge: true,
        });
      }
    }
  }

  // Rule 6: Open merge/deploy capabilityGaps fail closed (UNSAFE).
  for (const gap of Array.isArray(plan.capabilityGaps) ? plan.capabilityGaps : []) {
    if (gap.status !== 'open') continue;
    const blockedGates = Array.isArray(gap.blocksGates) ? gap.blocksGates : [];
    const postDeployOnly = blockedGates.length > 0
      && blockedGates.every(gid => gateMap.get(gid)?.phase === 'post-deploy');
    if (postDeployOnly) continue;

    pushBlocker({
      code: 'open-capability-gap',
      message: `${gap.id} (${gap.capability}) is open: ${gap.impact}`,
      unsafe: true,
      affectsMerge: true,
    });
  }

  // Compute deployPhase and postDeployWatch summaries.
  const deployPhaseStatus = requiredDeployGateIds.length === 0
    ? 'not-applicable'
    : deployHasUnsafeIssue
      ? 'unsafe'
      : verifiedDeployGateIds.length === requiredDeployGateIds.length
        ? 'verified'
        : 'pending';

  const postDeployStatus = postDeployGates.length === 0
    ? 'not-applicable'
    : postDeployFailed
      ? 'failed'
      : pendingPostDeployGates.length > 0
        ? 'pending'
        : 'observed';

  const allDeployVerified = verifiedDeployGateIds.length === requiredDeployGateIds.length;

  let verdict;
  let safeToMerge;
  let safeToDeploy;
  let exitCode;

  if (hasUnsafeBlocker) {
    verdict = 'UNSAFE';
    safeToMerge = false;
    safeToDeploy = false;
    exitCode = 1;
  } else if (blockers.length > 0 || (requireDeployRehearsal && !allDeployVerified)) {
    verdict = 'INCOMPLETE';
    safeToMerge = !hasMergeBlocker;
    safeToDeploy = false;
    exitCode = 2;
  } else {
    verdict = 'SAFE';
    safeToMerge = true;
    safeToDeploy = allDeployVerified;
    exitCode = 0;
  }

  return {
    verdict,
    safeToMerge,
    safeToDeploy,
    exitCode,
    headSha: currentHeadSha,
    evidenceSummary,
    blockers,
    deployPhase: {
      status: deployPhaseStatus,
      requiredGates: requiredDeployGateIds,
      verifiedGates: verifiedDeployGateIds,
    },
    postDeployWatch: {
      status: postDeployStatus,
      pendingGates: pendingPostDeployGates,
    },
  };
}
