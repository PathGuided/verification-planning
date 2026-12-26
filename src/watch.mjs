import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createExecutionReceipt } from './attestation.mjs';
import { normalizeSignature, parseLogLine, redactText } from './telemetry.mjs';

const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])$/i;

function sanitizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (typeof k === 'string' && k.trim() && v !== undefined && v !== null) {
      out[k.trim()] = String(v);
    }
  }
  return out;
}

function parseWatchUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new TypeError('runPostDeployWatch requires a non-empty http:// or https:// url');
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new TypeError(`Invalid watch url: ${redactText(url)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Watch url must use http:// or https:// protocol (got "${parsed.protocol}")`);
  }
  return parsed;
}

function formatSafeUrl(rawUrl, parsedUrl) {
  // Always strip credentials and sensitive query params before putting a URL into receipts or errors.
  const copy = new URL(parsedUrl.toString());
  const hadCredentials = Boolean(copy.username || copy.password);
  if (hadCredentials) {
    copy.username = '';
    copy.password = '';
  }
  const redacted = redactText(copy.toString());
  if (hadCredentials) {
    return redacted.replace(/^(https?:\/\/)/i, '$1[redacted]@');
  }
  return redactText(rawUrl.trim());
}

function expectedStatusMatches(statusCode, expectedStatus) {
  if (Array.isArray(expectedStatus)) {
    return expectedStatus.map(Number).includes(statusCode);
  }
  return statusCode === Number(expectedStatus);
}

function formatExpectedStatus(expectedStatus) {
  if (Array.isArray(expectedStatus)) return expectedStatus.join(' or ');
  return String(expectedStatus);
}

function inspectLogFile(logFile) {
  const fullPath = resolve(String(logFile));
  const content = readFileSync(fullPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const errorSigCounts = new Map();
  let totalLines = 0;
  let errorLogs = 0;
  let warnLogs = 0;

  for (const rawLine of lines) {
    const parsed = parseLogLine(rawLine);
    if (!parsed) continue;
    totalLines += 1;
    if (parsed.level === 'error') {
      errorLogs += 1;
      const sig = normalizeSignature(parsed.message) || 'error';
      const prev = errorSigCounts.get(sig) || {
        signature: sig,
        count: 0,
        sample: redactText(parsed.message).slice(0, 180),
      };
      prev.count += 1;
      errorSigCounts.set(sig, prev);
    } else if (parsed.level === 'warn') {
      warnLogs += 1;
    }
  }

  const errorSignatures = [...errorSigCounts.values()]
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature))
    .slice(0, 20);

  return {
    totalLines,
    errorLogs,
    warnLogs,
    errorSignatures,
  };
}

function requireWatchGate(gate) {
  if (gate.phase !== 'post-deploy' || gate.type !== 'watched-it') {
    throw new Error('Watch requires a post-deploy watched-it gate');
  }
}

function resolveWatchGate(gate, plan) {
  if (gate === null || gate === undefined) return null;
  if (typeof gate === 'object' && !Array.isArray(gate)) return gate;
  if (typeof gate === 'string' && gate.trim()) {
    if (!plan || !Array.isArray(plan.gates)) {
      throw new TypeError('plan with gates[] is required when gate is specified as a gate ID string');
    }
    const found = plan.gates.find(g => g.id === gate.trim());
    if (!found) throw new Error(`Gate ${gate} not found in plan`);
    return found;
  }
  throw new TypeError('gate must be a gate object or gate ID string');
}

/**
 * Execute a strictly read-only post-deploy HTTP GET probe and optional log-file error scan,
 * producing a `watched-it` receipt and (when `gate` is provided) a digest-bound / signed
 * `verification-planning.receipt.v1` execution receipt.
 */
export async function runPostDeployWatch({
  url,
  expectedStatus = 200,
  expectedBodyIncludes = null,
  maxLatencyMs = 5000,
  headers = {},
  timeoutMs = 10_000,
  logFile = null,
  maxErrorLogs = 0,
  releaseId = null,
  commitSha = null,
  gate = null,
  plan = null,
  signingKey = null,
  keyId = null,
} = {}) {
  const parsedUrl = parseWatchUrl(url);
  const safeUrl = formatSafeUrl(url, parsedUrl);
  const resolvedGate = resolveWatchGate(gate, plan);
  if (resolvedGate) requireWatchGate(resolvedGate);
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : 10_000;
  const effectiveMaxLatencyMs = maxLatencyMs !== null && maxLatencyMs !== undefined && Number.isFinite(Number(maxLatencyMs))
    ? Number(maxLatencyMs)
    : null;
  const effectiveMaxErrorLogs = Number.isFinite(Number(maxErrorLogs)) && Number(maxErrorLogs) >= 0
    ? Number(maxErrorLogs)
    : 0;

  const failures = [];
  let statusCode = null;
  let bodyText = '';
  let timedOut = false;

  const start = performance.now();
  try {
    const response = await fetch(url.trim(), {
      method: 'GET',
      headers: sanitizeHeaders(headers),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    statusCode = response.status;
    bodyText = await response.text();
  } catch (err) {
    const name = err?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      timedOut = true;
      failures.push(`HTTP GET ${safeUrl} timed out after ${effectiveTimeoutMs}ms`);
    } else {
      const detail = redactText(err?.cause?.message || err?.message || String(err));
      failures.push(`HTTP GET ${safeUrl} failed: ${detail}`);
    }
  }
  const durationMs = Math.max(0, Math.round(performance.now() - start));

  if (statusCode !== null) {
    if (!expectedStatusMatches(statusCode, expectedStatus)) {
      failures.push(`HTTP status ${statusCode} did not match expected ${formatExpectedStatus(expectedStatus)}`);
    }
    if (typeof expectedBodyIncludes === 'string' && expectedBodyIncludes.length > 0) {
      if (!bodyText.includes(expectedBodyIncludes)) {
        failures.push(`Response body did not include expected text "${redactText(expectedBodyIncludes).slice(0, 120)}"`);
      }
    }
    if (effectiveMaxLatencyMs !== null && durationMs > effectiveMaxLatencyMs) {
      failures.push(`Latency ${durationMs}ms exceeded maxLatencyMs ${effectiveMaxLatencyMs}ms`);
    }
  }

  let logTotal = 0;
  let errorLogs = 0;
  let warnLogs = 0;
  let errorSignatures = [];
  const hasLogFile = typeof logFile === 'string' && logFile.trim().length > 0;
  const safeLogName = hasLogFile ? redactText(basename(logFile.trim())) : null;

  if (hasLogFile) {
    try {
      const inspected = inspectLogFile(logFile.trim());
      logTotal = inspected.totalLines;
      errorLogs = inspected.errorLogs;
      warnLogs = inspected.warnLogs;
      errorSignatures = inspected.errorSignatures;
      if (errorLogs > effectiveMaxErrorLogs) {
        const topSig = errorSignatures.length ? ` (top: ${errorSignatures[0].signature})` : '';
        failures.push(`Observed ${errorLogs} error log(s) in ${safeLogName}, exceeding maxErrorLogs ${effectiveMaxErrorLogs}${topSig}`);
      }
    } catch (err) {
      const detail = redactText(err?.message || String(err));
      failures.push(`Failed to read log file "${safeLogName}": ${detail}`);
    }
  }

  const ok = failures.length === 0;
  const host = parsedUrl.hostname.toLowerCase();
  const outboundHosts = host && !LOCAL_HOST_RE.test(host) ? [host] : [];

  const releaseNote = releaseId ? ` for release ${redactText(String(releaseId))}` : '';
  const bodyNote = typeof expectedBodyIncludes === 'string' && expectedBodyIncludes.length > 0
    ? ', matched expected body text'
    : '';
  const logNote = hasLogFile
    ? `, ${errorLogs} error log(s) across ${logTotal} parsed log line(s)`
    : '';
  const budgetNote = effectiveMaxLatencyMs !== null ? ` (budget ${effectiveMaxLatencyMs}ms)` : '';

  const proof = ok
    ? `Read-only GET ${safeUrl} returned HTTP ${statusCode} in ${durationMs}ms${budgetNote}${bodyNote}${logNote}${releaseNote}.`
    : `Post-deploy watch for GET ${safeUrl} failed in ${durationMs}ms${releaseNote}: ${failures.join('; ')}.`;

  const boundary = `Point-in-time read-only HTTP GET probe of ${safeUrl}${hasLogFile ? ` plus local log scan (${safeLogName})` : ' without application log inspection'}; does not prove sustained production load, mutating write paths, or unprobed endpoints.`;

  const metrics = {
    ...(statusCode !== null ? { http_status: statusCode } : {}),
    watch_latency_ms: durationMs,
    error_logs: errorLogs,
    warn_logs: warnLogs,
  };

  const telemetrySummary = ok
    ? `GET ${safeUrl} -> HTTP ${statusCode} in ${durationMs}ms; ${errorLogs} error log${errorLogs === 1 ? '' : 's'}${warnLogs ? `; ${warnLogs} warning${warnLogs === 1 ? '' : 's'}` : ''}.`
    : `GET ${safeUrl} failed in ${durationMs}ms (${statusCode !== null ? `HTTP ${statusCode}` : (timedOut ? 'timeout' : 'network error')}); ${errorLogs} error log${errorLogs === 1 ? '' : 's'}; ${failures.length} failure${failures.length === 1 ? '' : 's'}.`;

  const gateTelemetry = {
    durationMs,
    exitCode: ok ? 0 : 1,
    queryCount: 0,
    errorLogs,
    warnLogs,
    spanCount: 1,
    ...(outboundHosts.length ? { outboundHosts } : {}),
    metrics,
    summary: telemetrySummary,
  };

  const receipt = {
    phase: 'post-deploy',
    type: 'watched-it',
    status: ok ? 'passed' : 'failed',
    proof,
    boundary,
    observedCommit: commitSha ?? null,
    telemetry: gateTelemetry,
  };

  let executionReceipt = null;
  if (resolvedGate) {
    executionReceipt = createExecutionReceipt({
      gate: resolvedGate,
      plan: plan ?? null,
      headSha: commitSha ?? null,
      dirtyBefore: false,
      dirtyAfter: false,
      runResult: {
        command: `GET ${safeUrl}`,
        ok,
        exitCode: ok ? 0 : 1,
        timedOut,
        durationMs,
        assertionFailures: failures,
        telemetry: {
          queries: { count: 0, uniquePatterns: 0, nPlusOneSuspects: [] },
          logs: {
            total: logTotal,
            errors: errorLogs,
            warnings: warnLogs,
            errorSignatures,
          },
          spans: {
            total: 1,
            errorCount: ok ? 0 : 1,
            byKind: { 'http.watch': 1 },
            names: ['post-deploy-watch'],
            slowSpans: effectiveMaxLatencyMs !== null && durationMs > effectiveMaxLatencyMs
              ? [{ name: 'post-deploy-watch', durationMs }]
              : [],
          },
          outboundHosts,
          anomalies: ok ? [] : failures.map(message => ({ kind: 'watch-failure', message })),
          metrics,
        },
      },
      signingKey,
      keyId,
    });
  }

  return {
    ok,
    url: safeUrl,
    releaseId: releaseId ?? null,
    commitSha: commitSha ?? null,
    statusCode,
    durationMs,
    timedOut,
    errorLogs,
    warnLogs,
    errorSignatures,
    failures,
    receipt,
    executionReceipt,
  };
}

/** Attach a `runPostDeployWatch` receipt onto a named gate in a cloned evidence plan. */
export function applyWatchToGate(plan, gateId, watchResult, { commit = null } = {}) {
  const updated = structuredClone(plan);
  const gate = updated.gates?.find(g => g.id === gateId);
  if (!gate) throw new Error(`Gate ${gateId} not found in plan`);
  requireWatchGate(gate);
  const receipt = watchResult?.receipt;
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('watchResult must include a receipt object');
  }

  gate.status = receipt.status;
  gate.proof = receipt.proof;
  gate.boundary = receipt.boundary;
  const effectiveCommit = commit || receipt.observedCommit || null;
  if (effectiveCommit) gate.observedCommit = effectiveCommit;
  if (receipt.telemetry) gate.telemetry = structuredClone(receipt.telemetry);
  return { updatedPlan: updated, receipt };
}
