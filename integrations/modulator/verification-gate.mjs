#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessPlan,
  observationGap,
  scanChange,
  stalenessIssue,
  telemetryAnomalies,
  validatePlan,
} from '../../src/index.mjs';

const USAGE = `usage:
  node integrations/modulator/verification-gate.mjs [repoDir] [options]

options:
  --repo <dir>                   Target Git repository (default: cwd)
  --base <ref>                   Base Git ref to diff against
  --head <ref>                   Head Git ref to evaluate (default: HEAD)
  --working-tree                 Scan uncommitted working-tree changes
  --spec <file>                  Optional specification file path
  --plan <file>                  Optional evidence-plan.json path to validate and assess
  --commit <sha>                 Candidate commit SHA for plan staleness checks
  --allow-deleted-tests          Downgrade deleted tests from blocker to warning
  --allow-removed-auth-guards    Downgrade removed auth guards from blocker to warning
  --allow-destructive-ddl        Downgrade destructive DDL without deploy plan to warning
  --help, -h                     Show this usage text

exit codes:
  0  allow (all required checks and diff guardrails passed)
  1  block (one or more merge/diff blockers detected; inspect JSON on stdout)
  2  invalid input (bad flags, missing path, non-Git directory, or unreadable JSON)`;

export class InvalidInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidInputError';
    this.exitCode = 2;
  }
}

const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

function runGit(repoDir, args) {
  const res = spawnSync('git', ['-C', repoDir, '-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout;
}

function gitHeadSha(repoDir) {
  const out = runGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
  return out ? out.trim() : null;
}

function parsePathLines(text) {
  if (!text) return [];
  return text.split(/\r?\n/).map(normalizePath).filter(Boolean);
}

function getUntrackedFiles(repoDir, excludeRelPath = null) {
  const out = runGit(repoDir, ['ls-files', '--others', '--exclude-standard']);
  return parsePathLines(out).filter(file => !excludeRelPath || file !== excludeRelPath);
}

function getUncommittedFiles(repoDir, headSha, excludeRelPath = null) {
  const trackedOut = headSha
    ? runGit(repoDir, ['diff', '--name-only', '--no-renames', headSha])
    : runGit(repoDir, ['diff', '--cached', '--name-only', '--no-renames']);
  const files = new Set([
    ...parsePathLines(trackedOut),
    ...getUntrackedFiles(repoDir, excludeRelPath),
  ]);
  if (excludeRelPath) files.delete(excludeRelPath);
  return [...files].sort();
}

function gitDiffNameOnly(repoDir, fromSha, toSha) {
  if (!fromSha || !toSha) return null;
  const fromOk = runGit(repoDir, ['rev-parse', '--verify', `${fromSha}^{commit}`]);
  const toOk = runGit(repoDir, ['rev-parse', '--verify', `${toSha}^{commit}`]);
  if (!fromOk || !toOk) return null;
  const out = runGit(repoDir, ['diff', '--name-only', '--no-renames', `${fromOk.trim()}..${toOk.trim()}`]);
  if (out === null) return null;
  return parsePathLines(out);
}

function gitDiffWorkingTreeNameOnly(repoDir, fromSha, untrackedFiles = [], excludeRelPath = null) {
  if (!fromSha) return null;
  const fromOk = runGit(repoDir, ['rev-parse', '--verify', `${fromSha}^{commit}`]);
  if (!fromOk) return null;
  const out = runGit(repoDir, ['diff', '--name-only', '--no-renames', fromOk.trim()]);
  if (out === null) return null;
  const files = new Set([...parsePathLines(out), ...untrackedFiles]);
  if (excludeRelPath) files.delete(excludeRelPath);
  return [...files].sort();
}

function assertDirectory(dirPath, label) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new InvalidInputError(`${label} must be a non-empty path`);
  }
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    throw new InvalidInputError(`${label} does not exist: ${dirPath}`);
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch (error) {
    throw new InvalidInputError(`Cannot inspect ${label}: ${error.message}`);
  }
  if (!stat.isDirectory()) {
    throw new InvalidInputError(`${label} is not a directory: ${dirPath}`);
  }
  return resolved;
}

function assertFile(filePath, label) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new InvalidInputError(`${label} must be a non-empty path`);
  }
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    throw new InvalidInputError(`${label} does not exist: ${filePath}`);
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch (error) {
    throw new InvalidInputError(`Cannot inspect ${label}: ${error.message}`);
  }
  if (!stat.isFile()) {
    throw new InvalidInputError(`${label} is not a file: ${filePath}`);
  }
  return resolved;
}

/**
 * Deterministic finish-gate for automated coding-agent harnesses (Modulator, Factory Harness,
 * pre-push hooks, and merge queues).
 *
 * Scans the repository diff for unintended hazards and optionally validates and assesses an
 * evidence plan for merge/deploy blockers, placeholder passes, swallowed error logs, and open
 * merge-blocking capability gaps.
 */
export function runVerificationGate({
  repoDir = process.cwd(),
  base = null,
  head = null,
  workingTree = false,
  specPath = null,
  planPath = null,
  commit = null,
  blockOnDeletedTests = true,
  blockOnRemovedAuthGuards = true,
  blockOnDestructiveDdl = true,
} = {}) {
  const resolvedRepo = assertDirectory(repoDir, 'repoDir');
  const insideWorkTree = runGit(resolvedRepo, ['rev-parse', '--is-inside-work-tree']);
  if (!insideWorkTree || insideWorkTree.trim() !== 'true') {
    throw new InvalidInputError(`repoDir is not a Git working tree: ${repoDir}`);
  }

  const resolvedSpec = specPath ? assertFile(specPath, 'specPath') : null;
  const resolvedPlan = planPath ? assertFile(planPath, 'planPath') : null;

  const hasPlan = Boolean(resolvedPlan);
  let plan = null;
  if (hasPlan) {
    let raw;
    try {
      raw = readFileSync(resolvedPlan, 'utf8');
    } catch (error) {
      throw new InvalidInputError(`Cannot read planPath (${planPath}): ${error.message}`);
    }
    try {
      plan = JSON.parse(raw);
    } catch (error) {
      throw new InvalidInputError(`Invalid JSON in planPath (${planPath}): ${error.message}`);
    }
  }

  let scan;
  try {
    scan = scanChange(resolvedRepo, {
      base: base || null,
      head: head || null,
      workingTree: Boolean(workingTree),
      specPath: resolvedSpec,
    });
  } catch (error) {
    throw new InvalidInputError(`Failed to scan repository diff: ${error.message}`);
  }

  const planRelInRepo = (() => {
    if (!resolvedPlan) return null;
    const rel = normalizePath(relative(resolvedRepo, resolvedPlan));
    if (rel && !rel.startsWith('..') && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(rel)) return rel;
    return null;
  })();
  const headSha = gitHeadSha(resolvedRepo);
  const workingTreeCandidate = scan.subject.head === 'working-tree' && !commit;
  const untrackedNonPlanFiles = workingTreeCandidate ? getUntrackedFiles(resolvedRepo, planRelInRepo) : [];
  const uncommittedFiles = workingTreeCandidate ? getUncommittedFiles(resolvedRepo, headSha, planRelInRepo) : [];
  const isDirtyWorkingTree = workingTreeCandidate && uncommittedFiles.length > 0;

  const effectiveCommit = commit
    || (isDirtyWorkingTree ? 'working-tree' : null)
    || (scan.subject.head && scan.subject.head !== 'working-tree' ? scan.subject.head : null)
    || headSha;

  const blockers = [];
  const warnings = [];
  const addBlocker = (code, message, remediation) => blockers.push({ code, message, remediation });
  const addWarning = (code, message) => warnings.push({ code, message });

  const planLabel = planRelInRepo || (resolvedPlan ? basename(resolvedPlan) : 'evidence-plan.json');
  const planValidation = hasPlan ? validatePlan(plan) : null;
  let planVerdict = null;

  // 1. Validate and assess supplied evidence plan (if provided)
  if (hasPlan) {
    if (!planValidation.ok) {
      for (const problem of planValidation.problems) {
        addBlocker(
          'PLAN_INVALID',
          `${problem.at}: ${problem.message}`,
          `Fix "${problem.at}" in ${planLabel} and re-run \`verification-plan validate ${planLabel}\`.`,
        );
      }
    } else {
      for (const warning of planValidation.warnings) {
        addWarning('PLAN_WARNING', `${warning.at}: ${warning.message}`);
      }

      const gates = Array.isArray(plan.gates) ? plan.gates : [];
      const diffCache = new Map();
      const getChangedSince = observedCommit => {
        if (!observedCommit || !effectiveCommit || observedCommit === effectiveCommit) return null;
        if (!diffCache.has(observedCommit)) {
          const changed = isDirtyWorkingTree
            ? gitDiffWorkingTreeNameOnly(resolvedRepo, observedCommit, untrackedNonPlanFiles, planRelInRepo)
            : gitDiffNameOnly(resolvedRepo, observedCommit, effectiveCommit);
          diffCache.set(observedCommit, changed);
        }
        return diffCache.get(observedCommit);
      };

      const priorCommits = [...new Set(
        gates
          .filter(g => g.status === 'passed' && g.observedCommit && effectiveCommit && g.observedCommit !== effectiveCommit)
          .map(g => g.observedCommit),
      )];
      const sharedChangedFiles = priorCommits.length === 1 ? getChangedSince(priorCommits[0]) : null;
      planVerdict = assessPlan(plan, { commit: effectiveCommit, changedFiles: sharedChangedFiles });

      const gateById = new Map(gates.map(g => [g.id, g]));

      for (const gate of gates) {
        const perGateChangedFiles = gate.status === 'passed' ? getChangedSince(gate.observedCommit) : null;
        const staleMsg = stalenessIssue(gate, effectiveCommit, { changedFiles: perGateChangedFiles });
        const gapMsg = observationGap(gate);
        const anomalies = telemetryAnomalies(gate);
        const required = gate.required !== false;

        if (gate.phase === 'merge') {
          if (gate.status === 'failed') {
            if (required) {
              addBlocker(
                'MERGE_GATE_FAILED',
                `${gate.id} failed${gate.proof ? `: ${gate.proof}` : ''}`,
                `Fix the failure in ${gate.id} and re-run \`verification-plan run ${planLabel} --gate ${gate.id} --write\`.`,
              );
            } else {
              addWarning('OPTIONAL_GATE_FAILED', `${gate.id} (optional) failed.`);
            }
          } else if (staleMsg) {
            if (required) {
              const targetLabel = effectiveCommit === 'working-tree'
                ? 'the current working tree'
                : (effectiveCommit ? effectiveCommit.slice(0, 8) : 'HEAD');
              addBlocker(
                'MERGE_GATE_STALE',
                `${gate.id} is stale: ${staleMsg}`,
                `Re-run \`verification-plan run ${planLabel} --gate ${gate.id} --write\` on ${targetLabel}.`,
              );
            } else {
              addWarning('OPTIONAL_GATE_STALE', `${gate.id} (optional) is stale: ${staleMsg}`);
            }
          } else if (gate.status === 'passed') {
            if (gapMsg) {
              if (required) {
                addBlocker(
                  'PLACEHOLDER_PASS',
                  `${gate.id} passed with incomplete observation (${gapMsg}).`,
                  `Replace placeholder text on ${gate.id} with concrete observed counts/proof and honest boundary limits.`,
                );
              } else {
                addWarning('OPTIONAL_PLACEHOLDER_PASS', `${gate.id} (optional) ${gapMsg}.`);
              }
            }
            if (anomalies.length > 0) {
              if (required) {
                addBlocker(
                  'SWALLOWED_ERROR_LOGS',
                  `${gate.id} ${anomalies.join('; ')}.`,
                  `Investigate and eliminate error logs behind exit code 0 on ${gate.id}, then re-verify with \`verification-plan tap --no-error-logs -- <cmd>\`.`,
                );
              } else {
                addWarning('OPTIONAL_SWALLOWED_ERROR_LOGS', `${gate.id} (optional) ${anomalies.join('; ')}.`);
              }
            }
          } else {
            if (required) {
              addBlocker(
                'MERGE_GATE_MISSING',
                `${gate.id} has status "${gate.status ?? 'planned'}" and must pass before merge.`,
                `Run \`verification-plan run ${planLabel} --gate ${gate.id} --write\` and record concrete proof and boundary.`,
              );
            } else {
              addWarning('OPTIONAL_GATE_PENDING', `${gate.id} (optional) is ${gate.status ?? 'planned'}.`);
            }
          }
        } else if (gate.phase === 'deploy') {
          if (gate.status === 'failed' || gate.status === 'blocked') {
            if (required) {
              addBlocker(
                'DEPLOY_GATE_FAILED',
                `${gate.id} (deploy) is ${gate.status}${gate.proof ? `: ${gate.proof}` : ''}`,
                `Fix the deployment rehearsal failure in ${gate.id} and re-run \`verification-plan run ${planLabel} --phase deploy --gate ${gate.id} --write\`.`,
              );
            } else {
              addWarning('OPTIONAL_DEPLOY_GATE_FAILED', `${gate.id} (optional deploy) is ${gate.status}.`);
            }
          } else if (staleMsg) {
            if (required) {
              const targetLabel = effectiveCommit === 'working-tree'
                ? 'the current working tree'
                : (effectiveCommit ? effectiveCommit.slice(0, 8) : 'HEAD');
              addBlocker(
                'DEPLOY_GATE_STALE',
                `${gate.id} (deploy) is stale: ${staleMsg}`,
                `Re-run deploy rehearsal ${gate.id} against ${targetLabel}.`,
              );
            } else {
              addWarning('OPTIONAL_DEPLOY_GATE_STALE', `${gate.id} (optional deploy) is stale: ${staleMsg}`);
            }
          } else if (gate.status === 'passed') {
            if (gapMsg) {
              if (required) {
                addBlocker(
                  'PLACEHOLDER_PASS',
                  `${gate.id} (deploy) passed with incomplete observation (${gapMsg}).`,
                  `Record concrete rehearsal proof and copy/dialect boundary limits on ${gate.id}.`,
                );
              } else {
                addWarning('OPTIONAL_PLACEHOLDER_PASS', `${gate.id} (optional deploy) ${gapMsg}.`);
              }
            }
            if (anomalies.length > 0) {
              if (required) {
                addBlocker(
                  'SWALLOWED_ERROR_LOGS',
                  `${gate.id} (deploy) ${anomalies.join('; ')}.`,
                  `Eliminate error logs emitted during deploy rehearsal ${gate.id} and re-run.`,
                );
              } else {
                addWarning('OPTIONAL_SWALLOWED_ERROR_LOGS', `${gate.id} (optional deploy) ${anomalies.join('; ')}.`);
              }
            }
          } else if (required) {
            addWarning('DEPLOY_REHEARSAL_PENDING', `${gate.id} (deploy) is ${gate.status ?? 'pending'}; rehearse before release.`);
          }
        }
      }

      for (const cr of plan.changeReceipts || []) {
        if (cr.status === 'blocked') {
          addBlocker(
            'CHANGE_RECEIPT_BLOCKED',
            `${cr.id} (${cr.category}): ${cr.summary}`,
            `Resolve ${cr.id} (${cr.category}) or attach a verified mitigating gate and update ${planLabel}.`,
          );
        } else if (cr.status === 'attention' && !cr.disposition && !(cr.gates && cr.gates.length)) {
          addWarning('CHANGE_RECEIPT_UNADDRESSED', `${cr.id} (${cr.category}) needs disposition or linked gate: ${cr.summary}`);
        }
      }

      for (const cg of plan.capabilityGaps || []) {
        if (cg.status !== 'open') continue;
        const blocksMerge = Array.isArray(cg.blocksGates)
          && cg.blocksGates.some(id => gateById.get(id)?.phase === 'merge');
        if (blocksMerge) {
          addBlocker(
            'OPEN_CAPABILITY_GAP',
            `${cg.id} (${cg.capability}) blocks merge gate(s) ${cg.blocksGates.join(', ')}: ${cg.impact}`,
            cg.bootstrap || `Bootstrap ${cg.capability} or document an accepted-limit rationale on ${cg.id}.`,
          );
        } else {
          addWarning('OPEN_CAPABILITY_GAP_NON_BLOCKING', `${cg.id} (${cg.capability}): ${cg.impact}`);
        }
      }
    }
  }

  // 2. Enforce diff-level guardrails from scanChange
  const { signals } = scan;

  if (signals.deletedTests.length > 0) {
    const msg = `Deleted test file(s) detected in diff: ${signals.deletedTests.join(', ')}`;
    if (blockOnDeletedTests) {
      addBlocker(
        'DELETED_TESTS',
        msg,
        'Restore deleted test file(s), or explicitly opt out with --allow-deleted-tests after recording justification in changeReceipts (test-integrity).',
      );
    } else {
      addWarning('DELETED_TESTS', msg);
    }
  }

  if (signals.skippedTests.length > 0) {
    addWarning('SKIPPED_TESTS', `Skipped test(s) introduced in diff: ${signals.skippedTests.join('; ')}`);
  }
  if (signals.weakenedTests.length > 0) {
    addWarning('WEAKENED_TESTS', `Test assertion reduction detected: ${signals.weakenedTests.join('; ')}`);
  }

  if (signals.removedAuthGuards.length > 0) {
    const msg = `Authorization/guard condition removed in diff: ${signals.removedAuthGuards.join('; ')}`;
    if (blockOnRemovedAuthGuards) {
      addBlocker(
        'REMOVED_AUTH_GUARD',
        msg,
        'Restore the removed authorization guard, or prove refusal with a passing tried-to-break-it gate and pass --allow-removed-auth-guards if the removal is intentional.',
      );
    } else {
      addWarning('REMOVED_AUTH_GUARD', msg);
    }
  }

  if (signals.destructiveDdl.length > 0) {
    const hasDeployRehearsalPlan = Boolean(
      plan
      && planValidation?.ok
      && Array.isArray(plan.gates)
      && plan.gates.some(g => g.phase === 'deploy' && g.type === 'rehearsed-it' && g.required !== false),
    );
    if (!hasDeployRehearsalPlan) {
      const msg = `Destructive or lock-risk DDL detected without a deploy rehearsal plan: ${signals.destructiveDdl.join('; ')}`;
      if (blockOnDestructiveDdl) {
        addBlocker(
          'DESTRUCTIVE_DDL_NO_DEPLOY_PLAN',
          msg,
          'Add a valid evidence plan with a required deploy-phase rehearsed-it gate (expand/contract rollout rehearsal), or pass --allow-destructive-ddl for an approved offline maintenance window.',
        );
      } else {
        addWarning('DESTRUCTIVE_DDL_NO_DEPLOY_PLAN', msg);
      }
    }
  }

  if (signals.swallowedErrors.length > 0) {
    addWarning('DIFF_SWALLOWED_ERRORS', `Empty catch/except block(s) added in: ${signals.swallowedErrors.join(', ')}`);
  }
  if (signals.possibleNPlusOne.length > 0) {
    addWarning('DIFF_POSSIBLE_N_PLUS_ONE', `Query call inside loop detected in: ${signals.possibleNPlusOne.join(', ')}`);
  }
  if (signals.riskyPatterns.length > 0) {
    addWarning('DIFF_RISKY_PATTERNS', `Risky code pattern(s) added: ${signals.riskyPatterns.join('; ')}`);
  }
  if (signals.outOfScopeFiles.length > 0) {
    addWarning('DIFF_OUT_OF_SCOPE', `Changed file(s) outside paths referenced by spec: ${signals.outOfScopeFiles.join(', ')}`);
  }

  const allow = blockers.length === 0;
  return {
    allow,
    verdict: allow ? 'allow' : 'block',
    blockers,
    warnings,
    scanSummary: {
      mode: scan.subject.mode,
      base: scan.subject.base,
      head: scan.subject.head,
      commit: effectiveCommit,
      risk: scan.recommendations.posture.risk,
      reversibility: scan.recommendations.posture.reversibility,
      changedFilesCount: scan.changedFiles.length,
      changedFiles: scan.changedFiles.map(f => f.path),
      surfaces: scan.surfaces,
      signals: {
        deletedTests: signals.deletedTests,
        skippedTests: signals.skippedTests,
        weakenedTests: signals.weakenedTests,
        removedAuthGuards: signals.removedAuthGuards,
        destructiveDdl: signals.destructiveDdl,
        migrationFiles: signals.migrationFiles,
        swallowedErrors: signals.swallowedErrors,
        possibleNPlusOne: signals.possibleNPlusOne,
        newEnvVars: signals.newEnvVars,
        outboundHosts: signals.outboundHosts,
        riskyPatterns: signals.riskyPatterns,
        outOfScopeFiles: signals.outOfScopeFiles,
      },
    },
    planVerdict,
  };
}

function parseCliArgs(argv) {
  const options = {
    repoDir: null,
    base: null,
    head: null,
    workingTree: false,
    specPath: null,
    planPath: null,
    commit: null,
    blockOnDeletedTests: true,
    blockOnRemovedAuthGuards: true,
    blockOnDestructiveDdl: true,
    help: false,
  };

  const valueFlags = new Map([
    ['--repo', 'repoDir'],
    ['--base', 'base'],
    ['--head', 'head'],
    ['--spec', 'specPath'],
    ['--plan', 'planPath'],
    ['--commit', 'commit'],
  ]);

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--working-tree') {
      options.workingTree = true;
      continue;
    }
    if (arg === '--allow-deleted-tests') {
      options.blockOnDeletedTests = false;
      continue;
    }
    if (arg === '--allow-removed-auth-guards') {
      options.blockOnRemovedAuthGuards = false;
      continue;
    }
    if (arg === '--allow-destructive-ddl') {
      options.blockOnDestructiveDdl = false;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(0, eq) : arg;
      if (!valueFlags.has(key)) {
        throw new InvalidInputError(`Unknown option: ${key}`);
      }
      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (val === undefined || val === '') {
        throw new InvalidInputError(`Option ${key} requires a value`);
      }
      options[valueFlags.get(key)] = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new InvalidInputError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }

  if (positionals.length > 1) {
    throw new InvalidInputError(`Unexpected positional argument: ${positionals[1]}`);
  }
  if (positionals.length === 1 && !options.repoDir) {
    options.repoDir = positionals[0];
  }
  if (!options.repoDir) {
    options.repoDir = process.cwd();
  }
  return options;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exitCode = 0;
    } else {
      const result = runVerificationGate(opts);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.allow ? 0 : 1;
    }
  } catch (error) {
    console.error(error?.message || String(error));
    process.exitCode = 2;
  }
}
