import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { validatePlan } from './plan.mjs';
import { runWithTelemetry } from './runner.mjs';
import { redactText } from './telemetry.mjs';

const RM_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

function gitSync(repoDir, args, { input = undefined, timeout = 30_000 } = {}) {
  return spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    timeout,
    input,
    windowsHide: true,
  });
}

function gitResolveSha(repoDir, ref) {
  const res = gitSync(repoDir, ['rev-parse', '--verify', ref], { timeout: 10_000 });
  return res.status === 0 ? res.stdout.trim() : null;
}

function gitWorktreeSignature(repoDir) {
  const status = gitSync(repoDir, ['status', '--porcelain', '--untracked-files=no'], { timeout: 10_000 });
  if (status.status !== 0) return null;
  const diff = gitSync(repoDir, ['diff', '--binary'], { timeout: 10_000 });
  if (diff.status !== 0) return null;
  return `${status.stdout}\0${diff.stdout}`;
}

async function withDetachedWorktree(repoDir, ref, fn) {
  const baseTemp = mkdtempSync(join(tmpdir(), 'vp-eval-wt-'));
  const wtDir = join(baseTemp, 'checkout');
  const add = gitSync(repoDir, ['worktree', 'add', '--detach', wtDir, ref], { timeout: 30_000 });
  if (add.status !== 0) {
    try { rmSync(baseTemp, RM_OPTS); } catch { /* ignore cleanup errors */ }
    throw new Error(`git worktree add failed for ${ref}: ${redactText((add.stderr || add.stdout || '').trim())}`);
  }
  try {
    return await fn(wtDir);
  } finally {
    gitSync(repoDir, ['worktree', 'remove', '--force', wtDir], { timeout: 15_000 });
    gitSync(repoDir, ['worktree', 'prune'], { timeout: 15_000 });
    try { rmSync(baseTemp, RM_OPTS); } catch { /* ignore cleanup errors */ }
  }
}

function resolvePatchText(fault, repoDir) {
  if (typeof fault.patchContent === 'string' && fault.patchContent.length > 0) {
    return { ok: true, patchText: fault.patchContent };
  }
  if (typeof fault.patchFile === 'string' && fault.patchFile.trim().length > 0) {
    const raw = fault.patchFile.trim();
    const candidates = isAbsolute(raw) ? [raw] : [resolve(repoDir, raw), resolve(process.cwd(), raw)];
    const found = candidates.find(candidate => existsSync(candidate));
    if (!found) {
      return { ok: false, error: `Patch file not found: ${raw}` };
    }
    return { ok: true, patchText: readFileSync(found, 'utf8') };
  }
  return { ok: true, patchText: null };
}

function applyGitPatch(wtDir, patchText) {
  const first = gitSync(wtDir, ['apply', '--whitespace=nowarn', '-'], { input: patchText, timeout: 30_000 });
  if (first.status === 0) return { ok: true, error: null };

  // Fallback for CRLF/LF differences across platforms (e.g. Windows core.autocrlf).
  const retry = gitSync(wtDir, ['apply', '--ignore-whitespace', '--whitespace=nowarn', '-'], { input: patchText, timeout: 30_000 });
  if (retry.status === 0) return { ok: true, error: null };

  const detail = (first.stderr || first.stdout || retry.stderr || retry.stdout || 'git apply failed').trim();
  return { ok: false, error: redactText(detail) };
}

async function injectFault(wtDir, fault, repoDir, timeoutMs) {
  const hasPatch = (typeof fault.patchContent === 'string' && fault.patchContent.length > 0)
    || (typeof fault.patchFile === 'string' && fault.patchFile.trim().length > 0);
  const hasCommand = typeof fault.faultCommand === 'string' && fault.faultCommand.trim().length > 0;

  if (!hasPatch && !hasCommand) {
    return { applied: false, error: 'Fault must specify patchFile, patchContent, or faultCommand' };
  }

  if (hasPatch) {
    const resolved = resolvePatchText(fault, repoDir);
    if (!resolved.ok) return { applied: false, error: resolved.error };
    const patchRes = applyGitPatch(wtDir, resolved.patchText);
    if (!patchRes.ok) return { applied: false, error: `git apply failed: ${patchRes.error}` };
  }

  if (hasCommand) {
    const cmdTimeout = timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : 30_000;
    const cmdRes = await runWithTelemetry({
      shellCommand: fault.faultCommand,
      cwd: wtDir,
      timeoutMs: cmdTimeout,
    });
    if (!cmdRes.ok) {
      const detail = redactText((cmdRes.stderr || cmdRes.stdout || '').trim()).slice(0, 300);
      return { applied: false, error: `faultCommand failed (exit ${cmdRes.exitCode})${detail ? `: ${detail}` : ''}` };
    }
  }

  return { applied: true, error: null };
}

async function executeGate(gate, wtDir, { timeoutMs, assertions = {}, resetIfDirty = false, headSha = null } = {}) {
  const beforeSig = gitWorktreeSignature(wtDir);
  const gateTimeout = Number.isInteger(gate.timeout) && gate.timeout > 0
    ? (timeoutMs > 0 ? Math.min(gate.timeout * 1000, timeoutMs) : gate.timeout * 1000)
    : timeoutMs;

  const run = await runWithTelemetry({
    shellCommand: gate.command,
    cwd: wtDir,
    timeoutMs: gateTimeout,
    assertions,
  });

  const afterSig = gitWorktreeSignature(wtDir);
  const dirtiedWorktree = beforeSig !== null && afterSig !== null && beforeSig !== afterSig;

  if (dirtiedWorktree && resetIfDirty && headSha) {
    gitSync(wtDir, ['reset', '--hard', headSha], { timeout: 15_000 });
    gitSync(wtDir, ['clean', '-fd'], { timeout: 15_000 });
  }

  const ok = run.ok && !dirtiedWorktree;
  return {
    id: gate.id,
    title: gate.title ?? null,
    phase: gate.phase,
    type: gate.type ?? null,
    disposable: Boolean(gate.disposable),
    ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    dirtiedWorktree,
    durationMs: run.durationMs,
    assertionFailures: run.assertionFailures,
    anomalies: run.anomalies,
    telemetry: run.gateTelemetry,
    proof: dirtiedWorktree
      ? `${run.proof} Gate modified tracked files in the working tree, so the pass is rejected.`
      : run.proof,
  };
}

/**
 * Execution-graded fault-bank evaluator.
 *
 * Step A (Clean baseline): runs all required `merge` gates of `plan` against clean `head`
 * inside a detached Git worktree so `repoDir` is never mutated.
 *
 * Step B (Fault injection kill rate): for each fault `{ id, title, patchFile?, patchContent?,
 * faultCommand?, phase = 'merge' }`, materializes a fresh detached worktree of `head`, injects
 * the fault, runs the plan's required gates for `fault.phase`, and marks the fault `killed: true`
 * iff at least one required gate that passed on clean `head` fails under the fault (non-zero
 * exit, dirty worktree, or telemetry assertion failure).
 */
export async function evaluatePlanExecution(plan, {
  repoDir = process.cwd(),
  head = 'HEAD',
  faults = [],
  cleanControl = false,
  timeoutMs = 60_000,
  assertionsByGate = {},
} = {}) {
  const overallStart = performance.now();
  const validation = validatePlan(plan);
  const faultList = Array.isArray(faults) ? faults : [];
  const allGates = Array.isArray(plan?.gates) ? plan.gates : [];
  const requiredGatesCount = allGates.filter(g => g.required === true).length;
  const disposableGates = allGates.filter(g => g.disposable === true).length;
  const maintainedGates = allGates.length - disposableGates;

  if (!validation.ok) {
    return {
      valid: false,
      problems: validation.problems,
      cleanControl: Boolean(cleanControl),
      baselinePassed: false,
      falseAlarm: false,
      baselineGates: [],
      faults: {
        total: faultList.length,
        killed: 0,
        survived: faultList.length,
        killRate: faultList.length > 0 ? 0 : null,
        details: faultList.map((fault, index) => ({
          id: fault?.id || `FAULT-${index + 1}`,
          title: fault?.title || fault?.description || `Fault ${index + 1}`,
          phase: fault?.phase || 'merge',
          applied: false,
          injectionError: 'Skipped because plan failed structural validation',
          killed: false,
          killedBy: [],
          failedGates: [],
          baselineFailedGates: [],
          durationMs: 0,
          gates: [],
        })),
      },
      cost: {
        requiredGates: requiredGatesCount,
        disposableGates,
        maintainedGates,
        baselineDurationMs: 0,
        totalDurationMs: Math.round(performance.now() - overallStart),
      },
    };
  }

  const root = resolve(repoDir);
  const headSha = gitResolveSha(root, head);
  if (!headSha) {
    throw new Error(`Cannot resolve head ref "${head}" in ${root}`);
  }

  const gateAssertions = assertionsByGate && typeof assertionsByGate === 'object' ? assertionsByGate : {};

  // Step A: Clean baseline on required merge gates.
  const baselineStart = performance.now();
  const requiredMergeGates = allGates.filter(g => g.phase === 'merge' && g.required === true);
  const baselineGates = [];
  const baselineOkByPhase = new Map();
  const mergeOkMap = new Map();

  if (requiredMergeGates.length > 0) {
    await withDetachedWorktree(root, headSha, async wtDir => {
      for (const gate of requiredMergeGates) {
        const res = await executeGate(gate, wtDir, {
          timeoutMs,
          assertions: gateAssertions[gate.id] ?? {},
          resetIfDirty: true,
          headSha,
        });
        baselineGates.push(res);
        mergeOkMap.set(gate.id, res.ok);
      }
    });
  }
  baselineOkByPhase.set('merge', mergeOkMap);

  const baselineDurationMs = Math.round(performance.now() - baselineStart);
  const baselinePassed = baselineGates.length > 0 && baselineGates.every(g => g.ok);
  const falseAlarm = Boolean(cleanControl) && !baselinePassed;

  // Lazy clean baseline for non-merge fault phases (e.g. deploy) so perpetually broken gates cannot claim kills.
  const getPhaseBaselineOk = async phase => {
    if (baselineOkByPhase.has(phase)) return baselineOkByPhase.get(phase);
    const phaseGates = allGates.filter(g => g.phase === phase && g.required === true);
    const okMap = new Map();
    if (phaseGates.length > 0) {
      await withDetachedWorktree(root, headSha, async wtDir => {
        for (const gate of phaseGates) {
          const res = await executeGate(gate, wtDir, {
            timeoutMs,
            assertions: gateAssertions[gate.id] ?? {},
            resetIfDirty: true,
            headSha,
          });
          okMap.set(gate.id, res.ok);
        }
      });
    }
    baselineOkByPhase.set(phase, okMap);
    return okMap;
  };

  // Step B: Fault injection kill rate.
  const faultDetails = [];
  for (const [index, rawFault] of faultList.entries()) {
    const fault = rawFault && typeof rawFault === 'object' ? rawFault : {};
    const faultId = fault.id || `FAULT-${index + 1}`;
    const faultTitle = fault.title || fault.description || `Fault ${index + 1}`;
    const phase = fault.phase || 'merge';
    const phaseGates = allGates.filter(g => g.phase === phase && g.required === true);
    const phaseBaseline = await getPhaseBaselineOk(phase);
    const faultStart = performance.now();

    const detail = await withDetachedWorktree(root, headSha, async wtDir => {
      const injected = await injectFault(wtDir, fault, root, timeoutMs);
      if (!injected.applied) {
        return {
          id: faultId,
          title: faultTitle,
          phase,
          applied: false,
          injectionError: injected.error,
          killed: false,
          killedBy: [],
          failedGates: [],
          baselineFailedGates: [],
          durationMs: Math.round(performance.now() - faultStart),
          gates: [],
        };
      }

      const gateResults = [];
      const killedBy = [];
      const failedGates = [];
      const baselineFailedGates = [];

      for (const gate of phaseGates) {
        const res = await executeGate(gate, wtDir, {
          timeoutMs,
          assertions: gateAssertions[gate.id] ?? {},
        });
        gateResults.push(res);
        if (!res.ok) {
          failedGates.push(gate.id);
          if (phaseBaseline.get(gate.id) === true) killedBy.push(gate.id);
          else baselineFailedGates.push(gate.id);
        }
      }

      return {
        id: faultId,
        title: faultTitle,
        phase,
        applied: true,
        injectionError: null,
        killed: killedBy.length > 0,
        killedBy,
        failedGates,
        baselineFailedGates,
        durationMs: Math.round(performance.now() - faultStart),
        gates: gateResults,
      };
    });

    faultDetails.push(detail);
  }

  const killed = faultDetails.filter(d => d.killed).length;
  const survived = faultDetails.length - killed;
  const killRate = faultDetails.length > 0 ? Math.round((killed / faultDetails.length) * 1000) / 1000 : null;
  const totalDurationMs = Math.round(performance.now() - overallStart);

  return {
    valid: true,
    problems: [],
    head: headSha,
    cleanControl: Boolean(cleanControl),
    baselinePassed,
    falseAlarm,
    baselineGates,
    faults: {
      total: faultDetails.length,
      killed,
      survived,
      killRate,
      details: faultDetails,
    },
    cost: {
      requiredGates: requiredGatesCount,
      disposableGates,
      maintainedGates,
      baselineDurationMs,
      totalDurationMs,
    },
  };
}

/** Load and parse a fault-bank JSON manifest file. */
export function loadFaultBankManifest(manifestPath) {
  const fullPath = resolve(manifestPath);
  const manifest = JSON.parse(readFileSync(fullPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Fault-bank manifest must be a JSON object: ${manifestPath}`);
  }
  return manifest;
}

/** Render an execution-graded evaluation scorecard as concise plain text. */
export function renderEvalReport(scorecard) {
  const lines = [];
  const killSummary = scorecard.faults.total > 0
    ? `${scorecard.faults.killed}/${scorecard.faults.total} faults killed (${Math.round((scorecard.faults.killRate ?? 0) * 100)}%)`
    : 'clean control (no faults)';
  lines.push(
    `EVAL  valid=${scorecard.valid}  baseline=${scorecard.baselinePassed ? 'PASS' : 'FAIL'}  falseAlarm=${scorecard.falseAlarm}  ${killSummary}  duration=${scorecard.cost.totalDurationMs}ms`,
  );
  lines.push(
    `  COST  required=${scorecard.cost.requiredGates}  disposable=${scorecard.cost.disposableGates}  maintained=${scorecard.cost.maintainedGates}  baselineMs=${scorecard.cost.baselineDurationMs}`,
  );
  for (const gate of scorecard.baselineGates) {
    lines.push(`  BASE  ${gate.ok ? 'PASS' : 'FAIL'}  ${gate.id}  ${gate.proof}`);
  }
  for (const fault of scorecard.faults.details) {
    const status = !fault.applied ? 'ERROR' : fault.killed ? 'KILLED' : 'SURVIVED';
    const by = fault.killedBy.length ? ` by ${fault.killedBy.join(', ')}` : '';
    const pre = !fault.killed && fault.baselineFailedGates?.length
      ? ` (already failed on baseline: ${fault.baselineFailedGates.join(', ')})`
      : '';
    const err = fault.injectionError ? ` (${fault.injectionError})` : '';
    lines.push(`  FAULT  ${status}  ${fault.id} [${fault.phase}] ${fault.title}${by}${pre}${err}`);
  }
  return lines.join('\n');
}
