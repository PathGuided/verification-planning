import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createExecutionReceipt } from './attestation.mjs';
import { createEgressProxy } from './egress-proxy.mjs';
import { detectEvidenceInOutput } from './evidence.mjs';
import { PHASES } from './plan.mjs';
import { prepareAutoProbes } from './probes.mjs';
import { createTelemetryCollector, evaluateTelemetryAssertions, redactText, toGateTelemetry } from './telemetry.mjs';

const MAX_CAPTURED_CHARS = 16 * 1024;
const MAX_EVIDENCE_CHARS = 8 * 1024 * 1024;
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
const repoWorktreeLocks = new Map();

function appendCapped(current, chunk) {
  if (current.length >= MAX_CAPTURED_CHARS) return current;
  return (current + chunk).slice(0, MAX_CAPTURED_CHARS);
}

async function withRepoWorktreeLock(repoDir, fn) {
  let resolved = resolve(repoDir);
  try {
    resolved = realpathSync(resolved);
  } catch {
    /* fall back to lexical resolved path */
  }
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const prev = repoWorktreeLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise(resolveLock => {
    release = resolveLock;
  });
  const chain = prev.catch(() => {}).then(() => next);
  repoWorktreeLocks.set(key, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeLocks.get(key) === chain) {
      repoWorktreeLocks.delete(key);
    }
  }
}

function runGitAsync(repoDir, args, timeoutMs = 15_000) {
  return new Promise(resolveGit => {
    const child = spawn('git', ['-C', repoDir, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveGit(result);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref();
        finish({ status: 1, stdout, stderr: `${stderr}\ngit ${args[0] || ''} timed out after ${timeoutMs}ms`.trim() });
      }, timeoutMs);
      timer.unref();
    }

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', err => finish({ status: 1, stdout, stderr: err.message }));
    child.once('close', code => finish({ status: typeof code === 'number' ? code : 1, stdout, stderr }));
  });
}

function gitStatusPorcelain(repoDir) {
  const res = spawnSync('git', ['-C', repoDir, 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

async function gitStatusPorcelainAsync(repoDir) {
  const res = await runGitAsync(repoDir, ['status', '--porcelain', '--untracked-files=no'], 5000);
  return res.status === 0 ? res.stdout.trim() : null;
}

function gitHeadSha(repoDir) {
  const res = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function gitResolveSha(repoDir, ref) {
  const commitRes = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (commitRes.status === 0 && commitRes.stdout.trim()) return commitRes.stdout.trim();
  const res = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', ref], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

/**
 * Execute a command while gleaning structured logs, OTLP spans/logs/metrics,
 * JSONL telemetry events, timing, anomalies, optional zero-edit runtime probes,
 * and optional loopback egress proxy capture/blocking.
 * Pass either `{ command, args }` (no shell) or `{ shellCommand }` (via shell).
 */
export async function runWithTelemetry({
  command = null,
  args = [],
  shellCommand = null,
  cwd = process.cwd(),
  env = {},
  timeoutMs = 120_000,
  assertions = {},
  slowSpanMs = 1000,
  nPlusOneThreshold = 10,
  proxy = false,
  blockEgress = false,
  allowHosts = null,
  autoProbe = 'none',
  evidenceContext = null,
} = {}) {
  const resolvedCwd = resolve(cwd);
  const useProxy = Boolean(proxy || blockEgress);
  const effectiveAllowHosts = Array.isArray(allowHosts)
    ? allowHosts
    : (Array.isArray(assertions?.allowHosts) ? assertions.allowHosts : null);
  const probeRuntime = autoProbe === true ? 'auto' : (autoProbe || 'none');

  const collector = await createTelemetryCollector({ slowSpanMs, nPlusOneThreshold });
  let egressProxy = null;
  let autoProbes = null;
  const proxyEvents = [];

  let stdout = '';
  let evidenceText = evidenceContext ? '' : null;
  let stderr = '';
  let stdoutBuf = '';
  let stderrBuf = '';
  let timedOut = false;
  let exitCode = 1;
  let durationMs = 0;
  let finalized = false;

  try {
    if (useProxy) {
      egressProxy = await createEgressProxy({
        allowHosts: effectiveAllowHosts,
        blockEgress: Boolean(blockEgress),
        onEvent: event => {
          proxyEvents.push(event);
          try {
            appendFileSync(collector.jsonlPath, `${JSON.stringify(event)}\n`, 'utf8');
          } catch {
            /* ignore if collector already closed */
          }
        },
      });
    }

    const proxyEnv = egressProxy ? { ...egressProxy.env, NODE_USE_ENV_PROXY: '1' } : {};
    const baseEnvForProbes = { ...process.env, ...collector.env, ...proxyEnv, ...env };

    if (probeRuntime && probeRuntime !== 'none') {
      autoProbes = prepareAutoProbes({
        runtime: probeRuntime,
        cwd: resolvedCwd,
        telemetryFile: collector.jsonlPath,
        baseEnv: baseEnvForProbes,
      });
    }

    const mergedEnv = { ...baseEnvForProbes, ...(autoProbes ? autoProbes.env : {}) };
    const start = performance.now();

    const spawnOptions = {
      cwd: resolvedCwd,
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    };

    try {
      const child = shellCommand !== null
        ? spawn(shellCommand, { ...spawnOptions, shell: true })
        : spawn(command, args, { ...spawnOptions, shell: false });

      const drainLines = (buf, ingest) => {
        const lines = buf.split(/\r?\n/);
        const tail = lines.pop() ?? '';
        for (const line of lines) ingest(line);
        return tail;
      };

      // Keep the artifact log capped independently of a gate's JSON report.
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', text => {
        stdout = appendCapped(stdout, text);
        if (evidenceText !== null && evidenceText.length <= MAX_EVIDENCE_CHARS) {
          if (!evidenceText && !/^\s*(?:\{|$)/.test(text)) evidenceText = null;
          else evidenceText += evidenceText ? text : text.trimStart();
        }
        stdoutBuf = drainLines(stdoutBuf + text, collector.ingestStdoutLine);
      });
      child.stderr.on('data', chunk => {
        const text = chunk.toString('utf8');
        stderr = appendCapped(stderr, text);
        stderrBuf = drainLines(stderrBuf + text, collector.ingestStderrLine);
      });

      exitCode = await new Promise((resolveExit, rejectExit) => {
        let timer = null;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref();
          }, timeoutMs);
          timer.unref();
        }
        child.once('error', err => {
          if (timer) clearTimeout(timer);
          rejectExit(err);
        });
        child.once('close', code => {
          if (timer) clearTimeout(timer);
          resolveExit(typeof code === 'number' ? code : 1);
        });
      });

      if (stdoutBuf.trim()) collector.ingestStdoutLine(stdoutBuf);
      if (stderrBuf.trim()) collector.ingestStderrLine(stderrBuf);
    } catch (error) {
      stderr = appendCapped(stderr, `\n${error.message}`);
      exitCode = 1;
    }

    durationMs = performance.now() - start;

    // Close proxy and clean up probe temp dirs before finalizing the collector.
    if (egressProxy) {
      await egressProxy.close();
    }
    if (autoProbes) {
      autoProbes.cleanup();
    }

    const recordedProxyEvents = egressProxy ? egressProxy.getEvents() : proxyEvents;
    const telemetry = await collector.finalize({ exitCode, durationMs, timedOut });
    finalized = true;

    const blockedEgressEvents = recordedProxyEvents.filter(e => e.blocked);
    if (blockedEgressEvents.length > 0) {
      const blockedHosts = [...new Set(blockedEgressEvents.map(e => e.host))].sort();
      telemetry.anomalies.push({
        kind: 'blocked-egress',
        message: `Blocked ${blockedEgressEvents.length} disallowed outbound egress attempt(s) to: ${blockedHosts.join(', ')}`,
        hosts: blockedHosts,
        count: blockedEgressEvents.length,
      });
    }

    const assertionFailures = evaluateTelemetryAssertions(telemetry, assertions);
    let evidence = null;
    if (evidenceText) {
      try {
        if (evidenceText.length > MAX_EVIDENCE_CHARS) {
          if (/"schema"\s*:\s*"verification-planning\.evidence\.v1"|"check"\s*:\s*"(latency|security)"/.test(evidenceText)) {
            throw new Error('Evidence report exceeds the 8,388,608 character limit');
          }
        } else {
          evidence = detectEvidenceInOutput(evidenceText, {
            ...evidenceContext,
            strict: true,
            redact: redactText,
            telemetry: {
              ...telemetry,
              egressBlocked: Boolean(blockEgress || blockedEgressEvents.length),
              strayHosts: blockedEgressEvents.map(event => event.host),
            },
          });
          if (evidence && evidence.status !== 'passed') assertionFailures.push(`Evidence ${evidence.status}`);
        }
      } catch (err) {
        assertionFailures.push(`Invalid evidence: ${err.message}`);
      }
    }
    const { gateTelemetry, summary } = toGateTelemetry(telemetry);
    const ok = !timedOut && exitCode === 0 && assertionFailures.length === 0 && blockedEgressEvents.length === 0;

    const extraNotes = [];
    if (assertionFailures.length) extraNotes.push(`Assertions failed: ${assertionFailures.join('; ')}.`);
    if (blockedEgressEvents.length) {
      const blockedHosts = [...new Set(blockedEgressEvents.map(e => e.host))].sort();
      extraNotes.push(`Blocked egress: ${blockedHosts.join(', ')}.`);
    }

    return {
      ok,
      exitCode,
      timedOut,
      durationMs: telemetry.durationMs,
      ...(evidence ? { evidence } : {}),
      stdout: redactText(stdout),
      stderr: redactText(stderr),
      telemetry,
      gateTelemetry,
      proof: ok ? summary : `${summary}${extraNotes.length ? ` ${extraNotes.join(' ')}` : ''}`,
      assertionFailures,
      anomalies: telemetry.anomalies,
      ...(useProxy ? { egressEvents: recordedProxyEvents } : {}),
      ...(autoProbes ? { activeProbes: autoProbes.active } : {}),
    };
  } finally {
    if (egressProxy) {
      try { await egressProxy.close(); } catch { /* ignore */ }
    }
    if (autoProbes) {
      try { autoProbes.cleanup(); } catch { /* ignore */ }
    }
    if (!finalized) {
      try { await collector.close(); } catch { /* ignore */ }
    }
  }
}

// Check existing components before creating directories. realpath alone misses
// dangling links and paths whose final component hasn't been created yet.
function outputPath(base, name) {
  const target = resolve(base, name);
  const rel = relative(base, target);
  if (!rel || isAbsolute(rel) || rel.split(sep)[0] === '..' || /^(?:[\\/]|~|[A-Za-z]:)/.test(name)) {
    throw new Error('Artifact must stay within its output directory');
  }
  let current = base;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
      throw new Error('Artifact output cannot follow a link');
    }
  }
  return target;
}

/**
 * Execute selected gates from an evidence plan in `repoDir` (or each in its own clean
 * detached Git worktree when `isolated: true`, optionally in parallel via `concurrency`),
 * verifying worktree cleanliness, gleaning telemetry, writing relative artifacts,
 * optionally emitting tamper-evident execution receipts (`receiptsDir`), and returning
 * an updated plan copy.
 */
export async function runPlanGates(plan, {
  repoDir = process.cwd(),
  planDir = process.cwd(),
  gateIds = null,
  phase = 'merge',
  writeArtifacts = true,
  timeoutMs = 120_000,
  receiptsDir = null,
  signingKey = null,
  keyId = null,
  baseSha = null,
  falsifyBase = null,
  falsificationsByGate = null,
  proxy = false,
  blockEgress = false,
  allowHosts = null,
  autoProbe = 'none',
  isolated = false,
  concurrency = 1,
  ref = 'HEAD',
} = {}) {
  const resolvedRepoDir = resolve(repoDir);
  const resolvedPlanDir = resolve(planDir);
  const updatedPlan = structuredClone(plan);

  let headCommit;
  if (isolated) {
    const targetRef = typeof ref === 'string' && ref.trim() ? ref.trim() : 'HEAD';
    headCommit = gitResolveSha(resolvedRepoDir, targetRef);
    if (!headCommit) {
      throw new Error(`Cannot resolve git ref "${targetRef}" in ${resolvedRepoDir} for isolated execution`);
    }
  } else {
    headCommit = gitHeadSha(resolvedRepoDir);
  }

  const resolvedBaseSha = baseSha ? (gitResolveSha(resolvedRepoDir, baseSha) || baseSha) : null;
  const selectedIds = Array.isArray(gateIds) && gateIds.length ? new Set(gateIds) : null;
  const claimMap = new Map((Array.isArray(plan?.claims) ? plan.claims : []).map(c => [c.id, c]));
  const originalGatesById = new Map((Array.isArray(plan?.gates) ? plan.gates : []).map(g => [g.id, g]));
  const isMustShipGate = gate => Array.isArray(gate.claims)
    && gate.claims.some(id => claimMap.get(id)?.priority === 'must-ship');

  const selected = [];
  for (const gate of updatedPlan.gates) {
    if (selectedIds) {
      if (!selectedIds.has(gate.id)) continue;
    } else if (gate.phase !== phase) {
      continue;
    }
    selected.push(gate);
  }

  if (selectedIds) {
    const missing = [...selectedIds].filter(id => !originalGatesById.has(id));
    if (missing.length) throw new Error('Unknown gate IDs: ' + missing.join(', '));
  } else if (!PHASES.includes(phase)) {
    throw new Error('Unknown gate phase: ' + phase);
  }

  // Keep the signing key (including aliases) out of the gate and its replays.
  // Undefined entries are omitted by spawn without mutating the harness environment.
  const env = {};
  if (typeof signingKey === 'string' && signingKey) {
    for (const [name, value] of Object.entries(process.env)) {
      if (value === signingKey) env[name] = undefined;
    }
  }

  const parsedConcurrency = Number(concurrency);
  const normalizedConcurrency = Number.isFinite(parsedConcurrency) ? Math.floor(parsedConcurrency) : 1;
  const poolSize = selected.length > 0
    ? Math.max(1, Math.min(normalizedConcurrency, selected.length))
    : 0;

  const executeSingleGate = async gate => {
    const gateTimeout = gate.timeout ? gate.timeout * 1000 : timeoutMs;

    const runInDir = async (execDir, useIsolatedChecks) => {
      const useAsyncStatus = useIsolatedChecks || poolSize > 1;
      const beforeDirty = useAsyncStatus
        ? await gitStatusPorcelainAsync(execDir)
        : gitStatusPorcelain(execDir);
      const dirtyBefore = beforeDirty !== null ? beforeDirty.length > 0 : Boolean(useIsolatedChecks);
      const run = await runWithTelemetry({
        shellCommand: gate.command,
        evidenceContext: { commit: headCommit, command: gate.command, title: gate.title },
        cwd: execDir,
        env,
        timeoutMs: gateTimeout,
        proxy,
        blockEgress,
        allowHosts,
        autoProbe,
      });
      const afterDirty = useAsyncStatus
        ? await gitStatusPorcelainAsync(execDir)
        : gitStatusPorcelain(execDir);
      const dirtiedWorktree = beforeDirty !== null && afterDirty !== null && beforeDirty !== afterDirty;
      const dirtyAfter = afterDirty !== null ? afterDirty.length > 0 : Boolean(useIsolatedChecks);
      return { run, dirtyBefore, dirtyAfter, dirtiedWorktree };
    };

    const { run, dirtyBefore, dirtyAfter, dirtiedWorktree } = isolated
      ? await withDetachedWorktree(resolvedRepoDir, headCommit, wtDir => runInDir(wtDir, true))
      : await runInDir(resolvedRepoDir, false);

    const isolatedDirty = Boolean(isolated) && (dirtyBefore || dirtyAfter);
    const effectiveOk = run.ok && !dirtiedWorktree && !isolatedDirty;

    const primaryArtifact = Array.isArray(gate.artifact) ? gate.artifact[0] : gate.artifact;
    let writtenArtifactPath = null;
    if (writeArtifacts && primaryArtifact) {
      const target = outputPath(resolvedPlanDir, primaryArtifact);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify({
        gate: gate.id,
        command: gate.command,
        observedCommit: headCommit,
        ok: effectiveOk,
        dirtiedWorktree,
        ...(isolated ? { isolated: true, dirtyBefore, dirtyAfter } : {}),
        telemetry: run.telemetry,
        assertionFailures: run.assertionFailures,
        stdout: run.stdout,
        stderr: run.stderr,
      }, null, 2)}\n`, 'utf8');
      writtenArtifactPath = target;
    }

    const detectedEvidence = run.evidence;
    delete gate.evidence;
    if (detectedEvidence) {
      gate.evidence = detectedEvidence;
      if (!gate.boundary && detectedEvidence.epistemic?.limit) {
        gate.boundary = detectedEvidence.epistemic.limit;
      }
    }

    gate.status = effectiveOk ? 'passed' : 'failed';
    if (['blocked', 'pending'].includes(detectedEvidence?.status)) gate.status = detectedEvidence.status;
    if (headCommit) gate.observedCommit = headCommit;
    gate.telemetry = { ...run.gateTelemetry, ...(primaryArtifact ? { artifact: primaryArtifact } : {}) };
    gate.proof = dirtiedWorktree
      ? `${run.proof} Gate modified tracked files in the working tree, so the pass is rejected.`
      : isolatedDirty
        ? `${run.proof} Isolated worktree was dirty (dirtyBefore=${dirtyBefore}, dirtyAfter=${dirtyAfter}), so the pass is rejected.`
        : run.proof;

    let gateFalsification = falsificationsByGate && typeof falsificationsByGate === 'object'
      ? (falsificationsByGate[gate.id] ?? null)
      : null;

    if (!gateFalsification && falsifyBase && effectiveOk && gate.phase === 'merge' && gate.required === true && isMustShipGate(gate)) {
      try {
        const useAutoProbe = Boolean(autoProbe && autoProbe !== 'none');
        const falsifyAssertions = useAutoProbe && run.telemetry.logs.errors === 0 ? { maxErrors: 0 } : {};
        gateFalsification = await falsifyCheck({
          repoDir: resolvedRepoDir,
          base: falsifyBase,
          head: headCommit || 'HEAD',
          shellCommand: gate.command,
          timeoutMs: gateTimeout,
          assertions: falsifyAssertions,
          env,
          proxy,
          blockEgress,
          allowHosts,
          autoProbe,
        });
        gate.falsified = gateFalsification.receipt;
      } catch (err) {
        gateFalsification = {
          observed: false,
          fault: `Base revision ${falsifyBase}`,
          result: `Falsification error: ${err.message}`,
          command: gate.command,
          commit: headCommit,
        };
      }
    }

    let receipt = null;
    let receiptPath = null;
    if (receiptsDir) {
      const rDir = resolve(receiptsDir);
      mkdirSync(rDir, { recursive: true });
      const originalGate = originalGatesById.get(gate.id) || gate;
      receipt = createExecutionReceipt({
        gate: originalGate,
        plan,
        repoDir: resolvedRepoDir,
        headSha: headCommit,
        baseSha: resolvedBaseSha,
        runResult: {
          ...run,
          ok: effectiveOk,
          command: gate.command,
          dirtyBefore,
          dirtyAfter,
          dirtiedWorktree,
        },
        artifactPath: writtenArtifactPath && existsSync(writtenArtifactPath) ? writtenArtifactPath : null,
        falsification: gateFalsification,
        evidence: detectedEvidence,
        signingKey: signingKey ?? null,
        keyId: keyId ?? null,
        dirtyBefore,
        dirtyAfter,
      });
      receiptPath = outputPath(rDir, `${gate.id}.receipt.json`);
      writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    }

    return {
      result: {
        id: gate.id,
        ok: effectiveOk,
        dirtiedWorktree,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        proof: gate.proof,
        anomalies: run.anomalies,
        ...(isolated ? { isolated: true } : {}),
        ...(detectedEvidence ? { evidence: detectedEvidence } : {}),
        ...(receiptPath ? { receiptPath } : {}),
      },
      receipt,
    };
  };

  const orderedResults = new Array(selected.length);
  const orderedReceipts = new Array(selected.length);

  if (poolSize === 1) {
    for (let idx = 0; idx < selected.length; idx += 1) {
      const outcome = await executeSingleGate(selected[idx]);
      orderedResults[idx] = outcome.result;
      if (outcome.receipt) orderedReceipts[idx] = outcome.receipt;
    }
  } else if (poolSize > 1) {
    let nextIndex = 0;
    let firstError = null;
    const worker = async () => {
      while (!firstError) {
        const idx = nextIndex;
        if (idx >= selected.length) return;
        nextIndex += 1;
        try {
          const outcome = await executeSingleGate(selected[idx]);
          orderedResults[idx] = outcome.result;
          if (outcome.receipt) orderedReceipts[idx] = outcome.receipt;
        } catch (err) {
          if (!firstError) firstError = err;
          return;
        }
      }
    };
    await Promise.allSettled(Array.from({ length: poolSize }, () => worker()));
    if (firstError) throw firstError;
  }

  const results = orderedResults;
  const receipts = orderedReceipts.filter(Boolean);

  return { updatedPlan, results, headCommit, receipts };
}

async function withDetachedWorktree(repoDir, ref, fn) {
  const root = resolve(repoDir);
  let baseTemp = null;
  let wtDir = null;

  await withRepoWorktreeLock(root, async () => {
    baseTemp = mkdtempSync(join(tmpdir(), 'vp-wt-'));
    let canonicalBase = baseTemp;
    try {
      canonicalBase = realpathSync(baseTemp);
    } catch {
      /* fall back to original mkdtemp path */
    }
    wtDir = join(canonicalBase, `wt-${randomUUID().slice(0, 12)}`);
    const add = await runGitAsync(root, ['worktree', 'add', '--detach', wtDir, ref], 30_000);
    if (add.status !== 0) {
      try { rmSync(baseTemp, RM_OPTS); } catch { /* ignore */ }
      await runGitAsync(root, ['worktree', 'prune'], 15_000);
      throw new Error(`git worktree add failed for ${ref}: ${(add.stderr || add.stdout || '').trim()}`);
    }
  });

  try {
    return await fn(wtDir);
  } finally {
    await withRepoWorktreeLock(root, async () => {
      if (wtDir) {
        await runGitAsync(root, ['worktree', 'remove', '--force', wtDir], 15_000);
      }
      if (baseTemp) {
        try { rmSync(baseTemp, RM_OPTS); } catch { /* ignore */ }
      }
      await runGitAsync(root, ['worktree', 'prune'], 15_000);
    });
  }
}

/**
 * Run the exact same check + telemetry tap on both `base` and `head` in clean isolated worktrees
 * to compare behavioral outcomes and telemetry deltas (query count, error logs, outbound hosts, duration).
 */
export async function runDiffCheck({
  repoDir = process.cwd(),
  base,
  head = 'HEAD',
  command = null,
  args = [],
  shellCommand = null,
  timeoutMs = 120_000,
  assertions = {},
  env = {},
  proxy = false,
  blockEgress = false,
  allowHosts = null,
  autoProbe = 'none',
} = {}) {
  const root = resolve(repoDir);
  const baseSha = gitResolveSha(root, base);
  if (!baseSha) throw new Error(`Cannot resolve base ref: ${base}`);

  const headIsWorkingTree = head === 'working-tree';
  const headSha = headIsWorkingTree ? null : gitResolveSha(root, head);
  if (!headIsWorkingTree && !headSha) throw new Error(`Cannot resolve head ref: ${head}`);

  const telemetryOpts = {
    command,
    args,
    shellCommand,
    timeoutMs,
    assertions,
    env,
    proxy,
    blockEgress,
    allowHosts,
    autoProbe,
  };

  const baseRun = await withDetachedWorktree(root, baseSha, wtDir => runWithTelemetry({
    ...telemetryOpts,
    cwd: wtDir,
  }));

  const headRun = headIsWorkingTree
    ? await runWithTelemetry({ ...telemetryOpts, cwd: root })
    : await withDetachedWorktree(root, headSha, wtDir => runWithTelemetry({
      ...telemetryOpts,
      cwd: wtDir,
    }));

  const classification = !baseRun.ok && headRun.ok
    ? 'fail-to-pass'
    : baseRun.ok && !headRun.ok
      ? 'pass-to-fail'
      : baseRun.ok && headRun.ok
        ? 'both-pass'
        : 'both-fail';

  const baseHosts = new Set(baseRun.telemetry.outboundHosts);
  const headHosts = new Set(headRun.telemetry.outboundHosts);
  const baseSigs = new Set(baseRun.telemetry.logs.errorSignatures.map(s => s.signature));

  const deltas = {
    queryCountDelta: headRun.telemetry.queries.count - baseRun.telemetry.queries.count,
    errorLogsDelta: headRun.telemetry.logs.errors - baseRun.telemetry.logs.errors,
    warnLogsDelta: headRun.telemetry.logs.warnings - baseRun.telemetry.logs.warnings,
    durationMsDelta: headRun.durationMs - baseRun.durationMs,
    addedOutboundHosts: [...headHosts].filter(h => !baseHosts.has(h)).sort(),
    removedOutboundHosts: [...baseHosts].filter(h => !headHosts.has(h)).sort(),
    newErrorSignatures: headRun.telemetry.logs.errorSignatures
      .filter(s => !baseSigs.has(s.signature))
      .map(s => s.signature),
  };

  return {
    base: { ref: base, sha: baseSha, ok: baseRun.ok, exitCode: baseRun.exitCode, durationMs: baseRun.durationMs, telemetry: baseRun.telemetry, proof: baseRun.proof },
    head: { ref: head, sha: headSha, ok: headRun.ok, exitCode: headRun.exitCode, durationMs: headRun.durationMs, telemetry: headRun.telemetry, proof: headRun.proof },
    classification,
    deltas,
  };
}

/**
 * Prove whether a check can actually fail: either by running against `base` vs `head`
 * (fail-to-pass), or by injecting `faultCommand` in a disposable worktree of `head`.
 * Returns a schema-valid `falsified` receipt object.
 */
export async function falsifyCheck({
  repoDir = process.cwd(),
  base = null,
  head = 'HEAD',
  faultCommand = null,
  faultDescription = null,
  command = null,
  args = [],
  shellCommand = null,
  timeoutMs = 120_000,
  assertions = {},
  env = {},
  proxy = false,
  blockEgress = false,
  allowHosts = null,
  autoProbe = 'none',
} = {}) {
  const root = resolve(repoDir);
  const telemetryOpts = {
    command,
    args,
    shellCommand,
    timeoutMs,
    assertions,
    env,
    proxy,
    blockEgress,
    allowHosts,
    autoProbe,
  };

  if (faultCommand) {
    const headSha = gitResolveSha(root, head);
    if (!headSha) throw new Error(`Cannot resolve head ref: ${head}`);

    const cleanRun = await withDetachedWorktree(root, headSha, wtDir => runWithTelemetry({
      ...telemetryOpts,
      cwd: wtDir,
    }));

    const brokenRun = await withDetachedWorktree(root, headSha, async wtDir => {
      const inject = await runWithTelemetry({ shellCommand: faultCommand, env, cwd: wtDir, timeoutMs: 30_000 });
      if (!inject.ok) throw new Error(`Fault injection command failed (exit ${inject.exitCode}): ${inject.stderr || inject.stdout}`);
      return runWithTelemetry({ ...telemetryOpts, cwd: wtDir });
    });

    const observed = cleanRun.ok && !brokenRun.ok;
    return {
      observed,
      cleanPassed: cleanRun.ok,
      brokenFailed: !brokenRun.ok,
      receipt: {
        observed,
        fault: faultDescription || `Injected fault via: ${faultCommand}`,
        result: observed
          ? `Passed on clean ${headSha.slice(0, 8)} (exit 0) and failed under fault (exit ${brokenRun.exitCode}).`
          : !cleanRun.ok
            ? `Check failed even before injecting fault (exit ${cleanRun.exitCode}).`
            : 'Check still passed after injecting the fault; assertion does not reject this failure.',
        command: shellCommand || [command, ...args].join(' '),
        commit: headSha,
      },
    };
  }

  if (!base) throw new Error('falsifyCheck requires either `base` or `faultCommand`');
  const diff = await runDiffCheck({
    repoDir: root,
    base,
    head,
    ...telemetryOpts,
  });
  const observed = diff.classification === 'fail-to-pass';
  return {
    observed,
    classification: diff.classification,
    diff,
    receipt: {
      observed,
      fault: faultDescription || `Base revision ${diff.base.sha.slice(0, 8)} before the change`,
      result: observed
        ? `Failed on base ${diff.base.sha.slice(0, 8)} (exit ${diff.base.exitCode}) and passed on ${head} (exit ${diff.head.exitCode}).`
        : `Classification was ${diff.classification} (base exit ${diff.base.exitCode}, head exit ${diff.head.exitCode}).`,
      command: shellCommand || [command, ...args].join(' '),
      ...(diff.head.sha ? { commit: diff.head.sha } : {}),
    },
  };
}
