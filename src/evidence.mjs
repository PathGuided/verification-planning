import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { sha256Hex } from './attestation.mjs';
import { receiptType, RECEIPT_TYPES } from './receipt-types.mjs';

export const EVIDENCE_SCHEMA = 'verification-planning.evidence.v1';
export const EVIDENCE_KINDS = Object.freeze([
  'visual',
  'coverage',
  'security',
  'performance',
  'migration',
  'generic',
]);

const VALID_STATUSES = new Set(['passed', 'failed', 'blocked', 'pending']);
const VALID_RECEIPT_TYPES = new Set(RECEIPT_TYPES.map(t => t.id));
const DEFAULT_RECEIPT_BY_KIND = Object.freeze({
  visual: 'looked-at-it',
  coverage: 'ran-it',
  security: 'tried-to-break-it',
  performance: 'measured-it',
  migration: 'rehearsed-it',
  generic: 'ran-it',
});

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const round1 = n => Math.round(Number(n) * 10) / 10;
const round2 = n => Math.round(Number(n) * 100) / 100;

function normalizeRelPath(p, baseDir = null) {
  if (!p) return null;
  const raw = String(p).replace(/\\/g, '/');
  if (baseDir && isAbsolute(p)) {
    const rel = relative(resolve(baseDir), resolve(p)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return raw.replace(/^\.\//, '');
}

function epistemicFor(typeId, customLimit = null) {
  const meta = receiptType(typeId) || receiptType('ran-it');
  return {
    label: meta.label,
    shows: meta.shows,
    limit: customLimit || meta.limit,
  };
}

/** Validate a `verification-planning.evidence.v1` payload without external dependencies. */
export function validateEvidence(payload) {
  const problems = [];
  const add = (at, message) => problems.push({ at, message });

  if (!isObject(payload)) {
    return { ok: false, problems: [{ at: 'evidence', message: 'must be a JSON object' }] };
  }
  if (payload.schema !== EVIDENCE_SCHEMA) {
    add('schema', `must be "${EVIDENCE_SCHEMA}"`);
  }
  if (!EVIDENCE_KINDS.includes(payload.kind)) {
    add('kind', `must be one of ${EVIDENCE_KINDS.join(', ')}`);
  }
  if (!VALID_RECEIPT_TYPES.has(payload.receiptType)) {
    add('receiptType', `must be a known receipt type (${[...VALID_RECEIPT_TYPES].join(', ')})`);
  }
  if (!VALID_STATUSES.has(payload.status)) {
    add('status', 'must be one of passed, failed, blocked, pending');
  }
  if (typeof payload.title !== 'string' || !payload.title.trim()) {
    add('title', 'must be a non-empty string');
  }
  if (typeof payload.summary !== 'string' || !payload.summary.trim()) {
    add('summary', 'must be a non-empty string');
  }
  if (!isObject(payload.epistemic)) {
    add('epistemic', 'must be an object with label, shows, limit');
  } else {
    for (const field of ['label', 'shows', 'limit']) {
      if (typeof payload.epistemic[field] !== 'string' || !payload.epistemic[field].trim()) {
        add(`epistemic.${field}`, 'must be a non-empty string');
      }
    }
  }
  if (!isObject(payload.data)) {
    add('data', 'must be an object');
    return { ok: false, problems };
  }

  if (payload.kind === 'visual') {
    if (!Array.isArray(payload.data.captures)) add('data.captures', 'must be an array');
    if (!isObject(payload.data.checks)) add('data.checks', 'must be an object');
  } else if (payload.kind === 'coverage') {
    if (typeof payload.data.diffPct !== 'number' || payload.data.diffPct < 0 || payload.data.diffPct > 100) {
      add('data.diffPct', 'must be a number between 0 and 100');
    }
    if (!Array.isArray(payload.data.files)) add('data.files', 'must be an array');
  } else if (payload.kind === 'security') {
    if (!isObject(payload.data.counts)) add('data.counts', 'must be an object');
    if (!Array.isArray(payload.data.findings)) add('data.findings', 'must be an array');
  } else if (payload.kind === 'performance') {
    if (!isObject(payload.data.metrics)) add('data.metrics', 'must be an object');
  } else if (payload.kind === 'migration') {
    if (typeof payload.data.engine !== 'string' || !payload.data.engine.trim()) {
      add('data.engine', 'must be a non-empty string');
    }
    if (!Array.isArray(payload.data.steps)) add('data.steps', 'must be an array');
  }

  return { ok: problems.length === 0, problems };
}

/** Parse LCOV text into a Map<normalizedPath, { lines: Map<lineNum, hits>, branchesFound, branchesHit }>. */
export function parseLcov(lcovText, { baseDir = null } = {}) {
  const files = new Map();
  let currentPath = null;
  let current = null;

  for (const rawLine of String(lcovText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      currentPath = normalizeRelPath(line.slice(3).trim(), baseDir);
      current = files.get(currentPath) || { lines: new Map(), branchesFound: 0, branchesHit: 0 };
      files.set(currentPath, current);
    } else if (line.startsWith('DA:') && current) {
      const [numStr, hitStr] = line.slice(3).split(',');
      const lineNum = Number(numStr);
      const hits = Number(hitStr);
      if (Number.isInteger(lineNum) && lineNum > 0 && Number.isFinite(hits)) {
        const prev = current.lines.get(lineNum) ?? 0;
        current.lines.set(lineNum, prev + Math.max(0, hits));
      }
    } else if (line.startsWith('BRF:') && current) {
      current.branchesFound += Math.max(0, Number(line.slice(4)) || 0);
    } else if (line.startsWith('BRH:') && current) {
      current.branchesHit += Math.max(0, Number(line.slice(4)) || 0);
    } else if (line === 'end_of_record') {
      currentPath = null;
      current = null;
    }
  }
  return files;
}

/** Compute added/modified line numbers per file from `git diff -U0 <baseRef>`. */
export function gitChangedLines(repoDir, baseRef = 'HEAD') {
  const result = new Map();
  if (!repoDir) return result;
  const res = spawnSync('git', ['-C', resolve(repoDir), 'diff', '-U0', baseRef], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return result;

  let currentFile = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim().replace(/\\/g, '/');
      if (!result.has(currentFile)) result.set(currentFile, new Set());
    } else if (line.startsWith('@@ ') && currentFile) {
      const match = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (match) {
        const start = Number(match[1]);
        const count = match[2] === undefined ? 1 : Number(match[2]);
        const set = result.get(currentFile);
        for (let i = 0; i < count; i += 1) set.add(start + i);
      }
    }
  }
  return result;
}

function collapseLineRanges(sortedLineNums) {
  if (!sortedLineNums.length) return [];
  const ranges = [];
  let start = sortedLineNums[0];
  let prev = sortedLineNums[0];
  for (let i = 1; i < sortedLineNums.length; i += 1) {
    const n = sortedLineNums[i];
    if (n === prev + 1) {
      prev = n;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = n;
      prev = n;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges;
}

function readUncoveredSnippet(repoDir, relPath, uncoveredLines, lineMap, maxLines = 8) {
  if (!repoDir || !uncoveredLines.length) return [];
  const abs = resolve(repoDir, relPath);
  if (!existsSync(abs)) return [];
  try {
    const sourceLines = readFileSync(abs, 'utf8').split(/\r?\n/);
    const first = uncoveredLines[0];
    const start = Math.max(1, first - 2);
    const end = Math.min(sourceLines.length, start + maxLines - 1);
    const out = [];
    for (let ln = start; ln <= end; ln += 1) {
      const hits = lineMap.get(ln);
      out.push({
        line: ln,
        hit: hits === undefined ? !uncoveredLines.includes(ln) : hits > 0,
        code: sourceLines[ln - 1] ?? '',
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Build a canonical `coverage` evidence artifact from LCOV + optional git diff changed lines. */
export function collectCoverageEvidence({
  lcovText,
  repoDir = null,
  baseRef = null,
  changedLinesByFile = null,
  tests = null,
  minDiffPct = null,
  previousDiffPct = null,
  title = 'Test suite & diff coverage report',
  commit = null,
  command = null,
} = {}) {
  const parsed = parseLcov(lcovText, { baseDir: repoDir });
  const changedMap = changedLinesByFile || (repoDir && baseRef ? gitChangedLines(repoDir, baseRef) : null);

  let totalCoveredAll = 0;
  let totalLinesAll = 0;
  let diffCoveredAll = 0;
  let diffLinesAll = 0;
  let branchesFound = 0;
  let branchesHit = 0;

  const fileRows = [];
  for (const [path, record] of parsed.entries()) {
    branchesFound += record.branchesFound;
    branchesHit += record.branchesHit;

    let fileTotal = 0;
    let fileCovered = 0;
    for (const hits of record.lines.values()) {
      fileTotal += 1;
      if (hits > 0) fileCovered += 1;
    }
    totalLinesAll += fileTotal;
    totalCoveredAll += fileCovered;

    const changedSet = changedMap?.get(path) || null;
    if (changedMap && changedMap.size > 0 && !changedSet) continue;

    let scopedTotal = 0;
    let scopedCovered = 0;
    const uncovered = [];
    for (const [ln, hits] of [...record.lines.entries()].sort((a, b) => a[0] - b[0])) {
      if (changedSet && !changedSet.has(ln)) continue;
      scopedTotal += 1;
      if (hits > 0) scopedCovered += 1;
      else uncovered.push(ln);
    }

    if (scopedTotal === 0 && changedSet) continue;

    const cov = changedSet ? scopedCovered : fileCovered;
    const tot = changedSet ? scopedTotal : fileTotal;
    diffCoveredAll += cov;
    diffLinesAll += tot;

    const pct = tot > 0 ? round1((cov / tot) * 100) : 100;
    fileRows.push({
      path,
      pct,
      covered: cov,
      total: tot,
      uncoveredRanges: collapseLineRanges(uncovered),
      snippets: readUncoveredSnippet(repoDir, path, uncovered, record.lines),
    });
  }

  fileRows.sort((a, b) => a.pct - b.pct || a.path.localeCompare(b.path));

  const diffPct = diffLinesAll > 0 ? round1((diffCoveredAll / diffLinesAll) * 100) : 100;
  const totalPct = totalLinesAll > 0 ? round1((totalCoveredAll / totalLinesAll) * 100) : null;
  const branchPct = branchesFound > 0 ? round1((branchesHit / branchesFound) * 100) : null;
  const diffDeltaPct = typeof previousDiffPct === 'number' ? round1(diffPct - previousDiffPct) : null;

  const testsPassed = Number.isInteger(tests?.passed) ? tests.passed : null;
  const testsFailed = Number.isInteger(tests?.failed) ? tests.failed : 0;
  const testsTotal = Number.isInteger(tests?.total)
    ? tests.total
    : (testsPassed !== null ? testsPassed + testsFailed : null);

  const belowMin = typeof minDiffPct === 'number' && diffPct < minDiffPct;
  const status = testsFailed > 0 || belowMin ? 'failed' : 'passed';
  const summaryBits = [
    `${diffPct}% diff coverage (${diffCoveredAll}/${diffLinesAll} lines)`,
    ...(testsTotal !== null ? [`${testsPassed ?? testsTotal}/${testsTotal} tests passed`] : []),
    ...(branchPct !== null ? [`${branchPct}% branch`] : []),
  ];

  return {
    schema: EVIDENCE_SCHEMA,
    kind: 'coverage',
    receiptType: 'ran-it',
    status,
    title,
    summary: summaryBits.join(' · '),
    generatedAt: new Date().toISOString(),
    commit,
    producer: { tool: 'verification-planning.evidence', version: '1', command },
    epistemic: epistemicFor('ran-it'),
    data: {
      diffPct,
      diffDeltaPct,
      totalPct,
      branchPct,
      testsPassed,
      testsFailed,
      testsTotal,
      changedLinesCovered: diffCoveredAll,
      changedLinesTotal: diffLinesAll,
      files: fileRows,
    },
  };
}

/** Build a canonical `security` evidence artifact from `casework security`, `casework` abuse probes, SARIF, and egress telemetry. */
export function collectSecurityEvidence({
  caseworkSecurity = null,
  caseworkAbuse = null,
  sarif = null,
  egressBlocked = false,
  strayHosts = [],
  falsified = null,
  title = 'InfoSec, abuse & egress audit report',
  commit = null,
  command = null,
} = {}) {
  const findings = [];
  const counts = { critical: 0, high: 0, medium: 0, low: 0, passed: 0 };

  if (isObject(caseworkSecurity) && Array.isArray(caseworkSecurity.findings)) {
    for (const f of caseworkSecurity.findings) {
      const sev = String(f.severity || 'low').toLowerCase();
      if (sev in counts) counts[sev] += 1;
      findings.push({
        id: f.id || `SEC-${findings.length + 1}`,
        severity: sev,
        rule: f.rule || 'security-rule',
        location: f.location || (f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : null),
        summary: f.summary || f.message || 'Security finding detected.',
        excerpt: f.excerpt || null,
        disposition: null,
      });
    }
    if (caseworkSecurity.findings.length === 0) {
      counts.passed += 1;
      findings.push({
        id: 'SEC-PASS-1',
        severity: 'pass',
        rule: 'Static secret & risky-sink scan',
        location: `${caseworkSecurity.filesScanned ?? 0} files scanned`,
        summary: '0 hardcoded secrets, disabled TLS checks, or risky eval sinks detected.',
        excerpt: null,
        disposition: null,
      });
    }
  }

  let caseworkSummary = null;
  if (isObject(caseworkAbuse)) {
    const passed = caseworkAbuse.status === 'passed';
    const runCount = caseworkAbuse.combinations?.run ?? caseworkAbuse.cases ?? null;
    const totalCount = caseworkAbuse.combinations?.total ?? runCount;
    const counterexample = !passed && caseworkAbuse.input !== undefined
      ? `${JSON.stringify(caseworkAbuse.input)} -> ${caseworkAbuse.diagnostic || caseworkAbuse.actual || 'failed'}`
      : null;

    caseworkSummary = {
      passed: passed ? runCount : Math.max(0, (runCount ?? 1) - 1),
      total: totalCount,
      scope: caseworkAbuse.scope || null,
      counterexample,
    };

    if (passed) {
      counts.passed += 1;
      findings.push({
        id: 'CW-PASS',
        severity: 'pass',
        rule: `Casework ${caseworkAbuse.check || 'abuse'} check`,
        location: caseworkAbuse.scope ? `scope: ${caseworkAbuse.scope}` : null,
        summary: `Refused ${runCount ?? 'all'} tested abuse/boundary combinations.`,
        excerpt: null,
        disposition: null,
      });
    } else {
      counts.high += 1;
      findings.push({
        id: caseworkAbuse.id || 'CW-FAIL',
        severity: 'high',
        rule: `Casework ${caseworkAbuse.check || 'abuse'} counterexample`,
        location: caseworkAbuse.id || null,
        summary: caseworkAbuse.diagnostic || 'Abuse / boundary expectation failed.',
        excerpt: counterexample,
        disposition: null,
      });
    }
  }

  if (isObject(sarif) && Array.isArray(sarif.runs)) {
    for (const run of sarif.runs) {
      for (const res of Array.isArray(run.results) ? run.results : []) {
        const level = String(res.level || 'warning').toLowerCase();
        const sev = level === 'error' ? 'high' : (level === 'warning' ? 'medium' : 'low');
        counts[sev] += 1;
        const loc = res.locations?.[0]?.physicalLocation;
        const uri = loc?.artifactLocation?.uri || null;
        const line = loc?.region?.startLine || null;
        findings.push({
          id: res.ruleId || `SARIF-${findings.length + 1}`,
          severity: sev,
          rule: res.ruleId || 'sarif-finding',
          location: uri ? `${uri}${line ? `:${line}` : ''}` : null,
          summary: res.message?.text || 'Static analysis alert.',
          excerpt: null,
          disposition: null,
        });
      }
    }
  }

  const hosts = Array.isArray(strayHosts) ? [...new Set(strayHosts.map(String))] : [];
  if (hosts.length > 0) {
    counts.high += 1;
    findings.push({
      id: 'EGRESS-1',
      severity: 'high',
      rule: 'Stray outbound network egress',
      location: hosts.join(', '),
      summary: `Unexpected outbound host connection(s) observed: ${hosts.join(', ')}.`,
      excerpt: null,
      disposition: null,
    });
  }

  const securityFailed =
    (isObject(caseworkSecurity) && caseworkSecurity.status === 'failed') ||
    (isObject(caseworkAbuse) && caseworkAbuse.status === 'failed') ||
    counts.critical > 0 ||
    counts.high > 0 ||
    hosts.length > 0;

  const receiptKind = caseworkAbuse || falsified ? 'tried-to-break-it' : 'read-it';
  const summary = `${counts.critical} Critical · ${counts.high} High · ${counts.medium} Med · ${counts.low} Low · ${hosts.length} stray hosts`;

  return {
    schema: EVIDENCE_SCHEMA,
    kind: 'security',
    receiptType: receiptKind,
    status: securityFailed ? 'failed' : 'passed',
    title,
    summary,
    generatedAt: new Date().toISOString(),
    commit,
    producer: { tool: 'verification-planning.evidence', version: '1', command },
    epistemic: epistemicFor(receiptKind),
    data: {
      counts,
      egress: { blocked: Boolean(egressBlocked), strayHosts: hosts },
      casework: caseworkSummary,
      falsified: isObject(falsified) ? falsified : null,
      findings,
    },
  };
}

/** Build a canonical `performance` evidence artifact from `casework latency` + runtime telemetry. */
export function collectPerformanceEvidence({
  caseworkLatency = null,
  telemetry = null,
  spans = null,
  budget = null,
  baseline = null,
  workload = null,
  title = 'Performance latency & SQL telemetry report',
  commit = null,
  command = null,
} = {}) {
  const latMetrics = isObject(caseworkLatency?.metrics) ? caseworkLatency.metrics : {};
  const mergedBudget = {
    ...(isObject(caseworkLatency?.budget) ? caseworkLatency.budget : {}),
    ...(isObject(budget) ? budget : {}),
  };
  const mergedBaseline = isObject(baseline)
    ? baseline
    : (isObject(caseworkLatency?.baseline) ? caseworkLatency.baseline : null);

  const sqlQueries = Number.isInteger(telemetry?.queryCount) ? telemetry.queryCount : null;
  const errorLogs = Number.isInteger(telemetry?.errorLogs)
    ? telemetry.errorLogs
    : (Number.isInteger(telemetry?.logs?.errors) ? telemetry.logs.errors : 0);
  const nPlusOne = Boolean(
    telemetry?.nPlusOne ||
    (Array.isArray(telemetry?.anomalies) && telemetry.anomalies.some(a => /n\+1/i.test(String(a))))
  );

  const metrics = {
    minMs: latMetrics.minMs ?? null,
    meanMs: latMetrics.meanMs ?? null,
    p50Ms: latMetrics.p50Ms ?? null,
    p95Ms: latMetrics.p95Ms ?? (typeof telemetry?.durationMs === 'number' ? round2(telemetry.durationMs) : null),
    p99Ms: latMetrics.p99Ms ?? null,
    maxMs: latMetrics.maxMs ?? null,
    sqlQueries,
    nPlusOne,
    rssDeltaMb: typeof telemetry?.metrics?.rssDeltaMb === 'number' ? round2(telemetry.metrics.rssDeltaMb) : null,
    errorLogs,
  };

  const breaches = Array.isArray(caseworkLatency?.breaches) ? [...caseworkLatency.breaches] : [];
  if (typeof mergedBudget.p95Ms === 'number' && typeof metrics.p95Ms === 'number' && metrics.p95Ms > mergedBudget.p95Ms) {
    if (!breaches.some(b => b.metric === 'p95Ms')) {
      breaches.push({ metric: 'p95Ms', observedMs: metrics.p95Ms, budgetMs: mergedBudget.p95Ms });
    }
  }
  if (typeof mergedBudget.maxSqlQueries === 'number' && typeof sqlQueries === 'number' && sqlQueries > mergedBudget.maxSqlQueries) {
    breaches.push({ metric: 'sqlQueries', observed: sqlQueries, budget: mergedBudget.maxSqlQueries });
  }
  if (nPlusOne) {
    breaches.push({ metric: 'nPlusOne', observed: true, budget: false });
  }

  const deltas = isObject(caseworkLatency?.deltas) ? { ...caseworkLatency.deltas } : {};
  if (mergedBaseline && !('p95Pct' in deltas) && typeof mergedBaseline.p95Ms === 'number' && mergedBaseline.p95Ms > 0 && typeof metrics.p95Ms === 'number') {
    deltas.p95Pct = round1(((metrics.p95Ms - mergedBaseline.p95Ms) / mergedBaseline.p95Ms) * 100);
  }

  const normalizedSpans = Array.isArray(spans)
    ? spans.map(s => ({
        label: String(s.label || s.name || 'span'),
        count: s.count ?? '1×',
        durationMs: round2(Number(s.durationMs ?? s.ms ?? 0)),
        anomaly: Boolean(s.anomaly || s.bad),
      }))
    : [];

  const failed = caseworkLatency?.status === 'failed' || breaches.length > 0 || errorLogs > 0;
  const summaryParts = [];
  if (typeof metrics.p95Ms === 'number') {
    summaryParts.push(
      typeof mergedBudget.p95Ms === 'number'
        ? `p95 ${metrics.p95Ms}ms / ${mergedBudget.p95Ms}ms budget`
        : `p95 ${metrics.p95Ms}ms`
    );
  }
  if (sqlQueries !== null) {
    summaryParts.push(`${sqlQueries} SQL queries${nPlusOne ? ' (N+1 detected)' : ' (0 N+1)'}`);
  }
  summaryParts.push(`${errorLogs} error logs`);

  return {
    schema: EVIDENCE_SCHEMA,
    kind: 'performance',
    receiptType: 'measured-it',
    status: failed ? 'failed' : 'passed',
    title,
    summary: summaryParts.join(' · '),
    generatedAt: new Date().toISOString(),
    commit,
    producer: { tool: 'verification-planning.evidence', version: '1', command },
    epistemic: epistemicFor('measured-it'),
    data: {
      workload: workload || null,
      samples: caseworkLatency?.samples ?? null,
      budget: mergedBudget,
      metrics,
      baseline: mergedBaseline,
      deltas: Object.keys(deltas).length ? deltas : null,
      breaches,
      spans: normalizedSpans,
    },
  };
}

/** Parse `uishot` key:value stdout output into a capture descriptor + browser checks. */
export function parseUishotOutput(text) {
  const out = { file: null, url: null, viewport: null, width: null, height: null, consoleErrors: 0, uxAuditFindings: 0 };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const idx = raw.indexOf(':');
    if (idx < 0) continue;
    const key = raw.slice(0, idx).trim().toLowerCase();
    const val = raw.slice(idx + 1).trim();
    if (key === 'file') out.file = val;
    else if (key === 'url') out.url = val;
    else if (key === 'size') {
      out.viewport = val;
      const m = /^(\d+)x(\d+)/.exec(val);
      if (m) {
        out.width = Number(m[1]);
        out.height = Number(m[2]);
      }
    } else if (key === 'console_errors') out.consoleErrors = Number(val) || 0;
    else if (key === 'ux_audit_findings') out.uxAuditFindings = Number(val) || 0;
  }
  return out;
}

/** Build a canonical `visual` evidence artifact with SHA-256 hashes of captured screenshots. */
export function collectVisualEvidence({
  captures = [],
  uishotText = null,
  baseDir = null,
  route = null,
  checks = null,
  title = 'Live app screenshots & visual QA captures',
  commit = null,
  command = null,
} = {}) {
  const rawList = Array.isArray(captures) ? [...captures] : [];
  let parsedChecks = {
    consoleErrors: checks?.consoleErrors ?? 0,
    networkErrors: checks?.networkErrors ?? 0,
    uxAuditFindings: checks?.uxAuditFindings ?? 0,
    a11yViolations: checks?.a11yViolations ?? 0,
  };
  let resolvedRoute = route;

  if (typeof uishotText === 'string' && uishotText.trim()) {
    const u = parseUishotOutput(uishotText);
    if (u.file) {
      rawList.push({
        id: basename(u.file, '.png'),
        label: u.viewport ? `Capture (${u.viewport})` : basename(u.file),
        path: u.file,
        viewport: u.viewport,
        width: u.width,
        height: u.height,
      });
    }
    if (!resolvedRoute && u.url) {
      try { resolvedRoute = new URL(u.url).pathname; } catch { resolvedRoute = u.url; }
    }
    parsedChecks.consoleErrors = Math.max(parsedChecks.consoleErrors, u.consoleErrors);
    parsedChecks.uxAuditFindings = Math.max(parsedChecks.uxAuditFindings, u.uxAuditFindings);
  }

  const normalizedCaptures = rawList.map((c, idx) => {
    const absPath = c.path ? (isAbsolute(c.path) ? c.path : resolve(baseDir || process.cwd(), c.path)) : null;
    let digest = c.sha256 || null;
    if (!digest && absPath && existsSync(absPath)) {
      digest = sha256Hex(readFileSync(absPath));
    }
    return {
      id: c.id || `capture-${idx + 1}`,
      label: c.label || c.viewport || `Capture ${idx + 1}`,
      path: normalizeRelPath(c.path, baseDir),
      sha256: digest,
      viewport: c.viewport || (c.width && c.height ? `${c.width}x${c.height}` : null),
      width: c.width ?? null,
      height: c.height ?? null,
      baselinePath: normalizeRelPath(c.baselinePath, baseDir),
      diffPath: normalizeRelPath(c.diffPath, baseDir),
      diffPct: typeof c.diffPct === 'number' ? round2(c.diffPct) : null,
    };
  });

  const failed = parsedChecks.consoleErrors > 0 || parsedChecks.networkErrors > 0 || parsedChecks.uxAuditFindings > 0;
  const summary = `${normalizedCaptures.length} capture${normalizedCaptures.length === 1 ? '' : 's'} · ${parsedChecks.consoleErrors} console errors · ${parsedChecks.uxAuditFindings} DOM UX findings`;

  return {
    schema: EVIDENCE_SCHEMA,
    kind: 'visual',
    receiptType: 'looked-at-it',
    status: failed ? 'failed' : 'passed',
    title,
    summary,
    generatedAt: new Date().toISOString(),
    commit,
    producer: { tool: 'verification-planning.evidence', version: '1', command },
    epistemic: epistemicFor('looked-at-it'),
    data: {
      route: resolvedRoute || null,
      captures: normalizedCaptures,
      checks: parsedChecks,
    },
  };
}

/** Build a canonical `migration` evidence artifact from `rehearseSqlMigration` output. */
export function collectMigrationEvidence({
  rehearsal,
  postDeployWatch = null,
  title = 'Disposable database migration rehearsal',
  commit = null,
  command = null,
} = {}) {
  const steps = Array.isArray(rehearsal?.steps)
    ? rehearsal.steps.map(s => ({
        name: String(s.name || s.step || 'Migration step'),
        detail: s.detail || s.sql || s.message || null,
        durationMs: typeof s.durationMs === 'number' ? round2(s.durationMs) : null,
        status: s.ok === false || s.status === 'failed' ? 'failed' : (s.status || 'passed'),
      }))
    : [
        { name: 'Seed disposable copy', detail: rehearsal?.seedSummary || 'Populated fixture copy', durationMs: null, status: rehearsal?.ok ? 'passed' : 'failed' },
        { name: 'Migrate UP', detail: rehearsal?.migrationFile || 'Schema migration applied', durationMs: rehearsal?.durationMs ?? null, status: rehearsal?.ok ? 'passed' : 'failed' },
      ];

  const ok = rehearsal?.ok !== false && steps.every(s => s.status === 'passed');
  const engine = rehearsal?.engine || 'sqlite';

  return {
    schema: EVIDENCE_SCHEMA,
    kind: 'migration',
    receiptType: 'rehearsed-it',
    status: ok ? 'passed' : 'failed',
    title,
    summary: rehearsal?.receipt?.proof || `${steps.filter(s => s.status === 'passed').length}/${steps.length} rehearsal steps passed on ${engine}`,
    generatedAt: new Date().toISOString(),
    commit,
    producer: { tool: 'verification-planning.evidence', version: '1', command },
    epistemic: epistemicFor('rehearsed-it', rehearsal?.receipt?.boundary || null),
    data: {
      engine,
      rowCount: rehearsal?.rowCount ?? null,
      steps,
      postDeployWatch: isObject(postDeployWatch) ? postDeployWatch : null,
    },
  };
}

/**
 * Inspect stdout from a gate command and automatically extract a canonical
 * `verification-planning.evidence.v1` payload if the command emitted either:
 *  - a `verification-planning.evidence.v1` JSON object directly,
 *  - `casework latency --json` output, or
 *  - `casework security --json` output.
 */
export function detectEvidenceInOutput(stdout, { telemetry = null, commit = null, command = null, title = null } = {}) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;

  if (parsed.schema === EVIDENCE_SCHEMA) {
    const check = validateEvidence(parsed);
    return check.ok ? parsed : null;
  }
  if (parsed.check === 'latency' && isObject(parsed.metrics)) {
    return collectPerformanceEvidence({
      caseworkLatency: parsed,
      telemetry,
      title: title || 'Performance latency & budget analysis',
      commit,
      command,
    });
  }
  if (parsed.check === 'security' && isObject(parsed.counts)) {
    return collectSecurityEvidence({
      caseworkSecurity: parsed,
      egressBlocked: Boolean(telemetry?.egressBlocked),
      strayHosts: telemetry?.outboundHosts || [],
      title: title || 'Static security & secret audit',
      commit,
      command,
    });
  }
  return null;
}

/** Attach a validated `verification-planning.evidence.v1` artifact onto a gate in a cloned plan. */
export function applyEvidenceToGate(plan, gateId, evidence, { commit = null } = {}) {
  const check = validateEvidence(evidence);
  if (!check.ok) {
    throw new Error(`Invalid evidence artifact: ${check.problems.map(p => `${p.at}: ${p.message}`).join('; ')}`);
  }
  const updatedPlan = structuredClone(plan);
  const gate = updatedPlan.gates?.find(g => g.id === gateId);
  if (!gate) throw new Error(`Gate ${gateId} not found in plan`);

  gate.evidence = evidence;
  gate.type = gate.type || evidence.receiptType || DEFAULT_RECEIPT_BY_KIND[evidence.kind];
  gate.status = evidence.status;
  gate.proof = evidence.summary;
  gate.boundary = gate.boundary || evidence.epistemic.limit;
  if (commit || evidence.commit) gate.observedCommit = commit || evidence.commit;

  return { updatedPlan, gate, evidence };
}

/** Render a concise one-line Markdown summary for PR receipts or CLI display. */
export function renderEvidenceSummary(evidence) {
  if (!isObject(evidence)) return null;
  const tag = evidence.epistemic?.label || evidence.receiptType || evidence.kind;
  return `[${evidence.kind}/${tag}] ${evidence.summary}`;
}
