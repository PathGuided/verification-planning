import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { delimiter, extname, join, resolve } from 'node:path';
import { CASEWORK_CHECK_KINDS, parseCaseworkResult } from './casework.mjs';
import { runWithTelemetry } from './runner.mjs';

const INSTALL_URL = 'https://github.com/PathGuided/casework';
const JS_SCRIPT_RE = /\.(?:mjs|cjs|js)$/i;
const WIN_SHELL_SCRIPT_RE = /\.(?:cmd|bat)$/i;
const quoteWinArg = arg => `"${String(arg).replace(/"/g, '""').replace(/%/g, '%%')}"`;

function hasPathSeparator(value) {
  return value.includes('/') || value.includes('\\');
}

function isRunnableFile(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExecutable(bin, cwd = process.cwd()) {
  if (typeof bin !== 'string' || !bin.trim()) return null;
  const trimmed = bin.trim();
  const isWin = process.platform === 'win32';
  const pathExts = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];

  const expandWinCandidates = base => {
    if (!isWin || extname(base)) return [base];
    const set = new Set([base]);
    for (const ext of pathExts) {
      set.add(`${base}${ext}`);
      set.add(`${base}${ext.toLowerCase()}`);
    }
    return [...set];
  };

  if (hasPathSeparator(trimmed)) {
    const abs = resolve(cwd, trimmed);
    if (JS_SCRIPT_RE.test(abs)) {
      return isRegularFile(abs) ? abs : null;
    }
    for (const candidate of expandWinCandidates(abs)) {
      if (isRunnableFile(candidate)) return candidate;
    }
    return null;
  }

  const rawPath = process.env.PATH || process.env.Path || '';
  for (const dir of rawPath.split(delimiter).filter(Boolean)) {
    const cleanDir = dir.replace(/^"(.*)"$/, '$1');
    for (const candidate of expandWinCandidates(join(cleanDir, trimmed))) {
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  return null;
}

function wrapResolvedExecutable(resolved, args, replayBin) {
  if (JS_SCRIPT_RE.test(resolved)) {
    return { found: true, command: process.execPath, args: [resolved, ...args], shellCommand: null, replayBin };
  }
  if (process.platform === 'win32' && WIN_SHELL_SCRIPT_RE.test(resolved)) {
    return {
      found: true,
      command: null,
      args: [],
      shellCommand: [resolved, ...args].map(quoteWinArg).join(' '),
      replayBin,
    };
  }
  return { found: true, command: resolved, args, shellCommand: null, replayBin };
}

function buildSpawnSpec(caseworkBin, tailArgs, cwd) {
  if (Array.isArray(caseworkBin)) {
    if (!caseworkBin.length || !caseworkBin.every(part => typeof part === 'string' && part.length > 0)) {
      throw new Error('caseworkBin array must contain non-empty strings');
    }
    const [exe, ...prefix] = caseworkBin;
    const resolved = resolveExecutable(exe, cwd);
    if (!resolved) return { found: false, label: exe };
    return wrapResolvedExecutable(resolved, [...prefix, ...tailArgs], 'casework');
  }

  const binStr = String(caseworkBin || 'casework').trim();
  const resolved = resolveExecutable(binStr, cwd);
  if (!resolved) return { found: false, label: binStr };

  const replayBin = !hasPathSeparator(binStr) && !JS_SCRIPT_RE.test(binStr) && !WIN_SHELL_SCRIPT_RE.test(binStr)
    ? binStr
    : 'casework';

  return wrapResolvedExecutable(resolved, tailArgs, replayBin);
}

function extractCaseworkJson(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.status === 'string') {
      return parsed;
    }
  } catch { /* try line-level fallback */ }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    if (line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.status === 'string') {
          return parsed;
        }
      } catch { /* try multi-line slice */ }
    }
    try {
      const candidate = lines.slice(i).join('\n').trim();
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.status === 'string') {
        return parsed;
      }
    } catch { /* keep scanning */ }
  }
  return null;
}

function missingCaseworkResult(label) {
  return {
    ok: false,
    available: false,
    status: 'blocked',
    remediation: `Install Casework from ${INSTALL_URL} so "${label}" is available on PATH, or pass a valid caseworkBin path.`,
    casework: null,
    rawCasework: null,
    replayCommand: null,
    proof: null,
    boundary: null,
    telemetry: null,
    gateTelemetry: null,
    assertionFailures: [],
    anomalies: [],
    stdout: '',
    stderr: '',
    updatedPlan: null,
  };
}

/**
 * Execute `<caseworkBin> --json check <kind> ... -- <targetCommand> <targetArgs...>`
 * inside `runWithTelemetry` so a single invocation captures both Casework's minimized
 * counterexample and runtime telemetry (queries, error logs, spans, outbound hosts).
 */
export async function runCaseworkProbe({
  kind,
  caseworkArgs = [],
  targetCommand,
  targetArgs = [],
  cwd = process.cwd(),
  plan = null,
  gateId = null,
  commit = null,
  timeoutMs = 60_000,
  caseworkBin = 'casework',
  assertions = {},
  env = {},
} = {}) {
  if (!CASEWORK_CHECK_KINDS.includes(kind)) {
    throw new Error(`Unsupported Casework kind "${kind}"; expected one of ${CASEWORK_CHECK_KINDS.join(', ')}`);
  }
  if (typeof targetCommand !== 'string' || !targetCommand.trim()) {
    throw new Error('targetCommand must be a non-empty string');
  }
  if (plan !== null && gateId !== null) {
    const exists = Array.isArray(plan?.gates) && plan.gates.some(g => g.id === gateId);
    if (!exists) throw new Error(`Gate ${gateId} not found in plan`);
  }

  const tailArgs = [
    '--json',
    'check',
    kind,
    ...caseworkArgs.map(String),
    '--',
    targetCommand,
    ...targetArgs.map(String),
  ];

  const spec = buildSpawnSpec(caseworkBin, tailArgs, cwd);
  if (!spec.found) {
    return missingCaseworkResult(spec.label);
  }

  const run = await runWithTelemetry({
    command: spec.command,
    args: spec.args,
    shellCommand: spec.shellCommand ?? null,
    cwd,
    env,
    timeoutMs,
    assertions,
  });

  if (!run.stdout.trim() && /\bspawn\b.*\bENOENT\b/i.test(run.stderr)) {
    return missingCaseworkResult(typeof caseworkBin === 'string' ? caseworkBin : spec.command);
  }

  const rawPayload = extractCaseworkJson(run.stdout);
  if (!rawPayload) {
    const detail = run.timedOut
      ? `Casework timed out after ${run.durationMs}ms.`
      : `Casework exited ${run.exitCode} without emitting a parseable JSON payload.`;
    return {
      ok: false,
      available: true,
      status: 'blocked',
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      remediation: `${detail} Inspect stderr and confirm "${spec.replayBin} --json check ${kind}" succeeds.`,
      casework: null,
      rawCasework: null,
      replayCommand: null,
      proof: `${detail} Telemetry: ${run.gateTelemetry.summary}`,
      boundary: 'Casework did not return a structured JSON result, so no boundary or counterexample coverage was established.',
      telemetry: run.telemetry,
      gateTelemetry: run.gateTelemetry,
      assertionFailures: run.assertionFailures,
      anomalies: run.anomalies,
      stdout: run.stdout,
      stderr: run.stderr,
      updatedPlan: null,
    };
  }

  const mapped = parseCaseworkResult(rawPayload);
  const replayCommand = mapped.caseId ? `${spec.replayBin} replay ${mapped.caseId}` : null;

  const telemetryAssertionFailed = run.assertionFailures.length > 0 || run.timedOut;
  const effectiveStatus = mapped.status === 'passed' && telemetryAssertionFailed ? 'failed' : mapped.status;
  const ok = effectiveStatus === 'passed';

  const mergedMetrics = {
    ...(run.gateTelemetry.metrics || {}),
    ...(mapped.metrics || {}),
  };
  const proofSuffix = run.assertionFailures.length
    ? ` Telemetry assertions failed: ${run.assertionFailures.join('; ')}.`
    : '';
  const combinedProof = `${mapped.proof} Telemetry: ${run.gateTelemetry.summary}${proofSuffix}`;
  const mergedGateTelemetry = {
    ...run.gateTelemetry,
    ...(Object.keys(mergedMetrics).length ? { metrics: mergedMetrics } : {}),
    summary: combinedProof,
  };

  let updatedPlan = null;
  if (plan && gateId) {
    updatedPlan = structuredClone(plan);
    const gate = updatedPlan.gates.find(g => g.id === gateId);
    gate.type = 'tried-to-break-it';
    gate.status = effectiveStatus;
    gate.proof = combinedProof;
    gate.boundary = mapped.boundary;
    gate.telemetry = mergedGateTelemetry;
    if (commit) gate.observedCommit = commit;
    if (replayCommand && effectiveStatus !== 'passed') gate.replayCommand = replayCommand;
    else delete gate.replayCommand;
  }

  return {
    ok,
    available: true,
    status: effectiveStatus,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    casework: mapped,
    rawCasework: rawPayload,
    replayCommand,
    proof: combinedProof,
    boundary: mapped.boundary,
    telemetry: run.telemetry,
    gateTelemetry: mergedGateTelemetry,
    assertionFailures: run.assertionFailures,
    anomalies: run.anomalies,
    stdout: run.stdout,
    stderr: run.stderr,
    updatedPlan,
  };
}
