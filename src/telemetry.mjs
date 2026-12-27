import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SECRET_PATTERNS = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abps]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,})\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi,
];

const URL_CRED_RE = /([a-z][a-z0-9+.-]*:\/\/)([^\s/@"'<>]+)@/gi;
const SENSITIVE_QUERY_RE = /([?&])(token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature|auth|session|jwt|cookie)=([^&#\s]+)/gi;
const URL_HOST_RE = /\bhttps?:\/\/([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|localhost|127\.0\.0\.1)(?::\d+)?/gi;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1)$/i;

const PLAIN_ERROR_RE = /\b(?:ERROR|FATAL|PANIC|CRITICAL|UnhandledPromiseRejection|Traceback \(most recent call last\)|Exception:|TypeError:|ReferenceError:|AssertionError:|ECONNREFUSED|EACCES)\b/;
const PLAIN_WARN_RE = /\b(?:WARN|WARNING|DEPRECATED)\b/;
const SQL_STATEMENT_RE = /\b((?:SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|CREATE|ALTER|DROP)\s+[^\n;]{4,160})/i;

/** Redact common credentials, tokens, and URL-embedded secrets from text. */
export function redactText(text) {
  let out = String(text ?? '');
  out = out.replace(URL_CRED_RE, '$1[redacted]@');
  out = out.replace(SENSITIVE_QUERY_RE, '$1$2=[redacted]');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

/** Normalize SQL or error text into a stable signature for grouping/N+1 detection. */
export function normalizeSignature(text) {
  return redactText(String(text ?? ''))
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/'[^']*'/g, "'?'")
    .replace(/"[^"]*"/g, '"?"')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function normalizeLevel(raw) {
  if (typeof raw === 'number') {
    if (raw >= 50) return 'error';
    if (raw >= 40) return 'warn';
    if (raw >= 30) return 'info';
    return 'debug';
  }
  const lower = String(raw ?? '').trim().toLowerCase();
  if (/^(?:err|error|fatal|crit|critical|emerg|panic|severe)$/.test(lower)) return 'error';
  if (/^(?:warn|warning)$/.test(lower)) return 'warn';
  if (/^(?:info|notice|log)$/.test(lower)) return 'info';
  if (/^(?:debug|trace|verbose)$/.test(lower)) return 'debug';
  return null;
}

function extractHost(urlOrHost) {
  if (typeof urlOrHost !== 'string' || !urlOrHost.trim()) return null;
  const trimmed = urlOrHost.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try { return new URL(trimmed).hostname.toLowerCase(); } catch { return null; }
  }
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(trimmed)) return trimmed.toLowerCase();
  return null;
}

function otlpAttrMap(attributes) {
  const map = {};
  if (!Array.isArray(attributes)) return map;
  for (const attr of attributes) {
    if (!attr || typeof attr.key !== 'string' || !attr.value) continue;
    const v = attr.value;
    if ('stringValue' in v) map[attr.key] = v.stringValue;
    else if ('intValue' in v) map[attr.key] = Number(v.intValue);
    else if ('doubleValue' in v) map[attr.key] = Number(v.doubleValue);
    else if ('boolValue' in v) map[attr.key] = Boolean(v.boolValue);
  }
  return map;
}

/** Parse one stdout/stderr log line (JSON structured log or plain text). */
export function parseLogLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const level = normalizeLevel(obj.level ?? obj.severity ?? obj.severityText ?? obj.lvl);
        const msg = obj.msg ?? obj.message ?? obj.event ?? obj.error ?? obj.err?.message ?? '';
        const sql = obj.sql ?? obj.query ?? obj.statement ?? null;
        const host = extractHost(obj.host ?? obj.hostname ?? obj.url ?? obj.target ?? null);
        const durationMs = Number.isFinite(Number(obj.duration_ms ?? obj.durationMs)) ? Number(obj.duration_ms ?? obj.durationMs) : null;
        return {
          structured: true,
          kind: obj.kind || (sql ? 'db.query' : host ? 'http.out' : 'log'),
          level: level || (obj.err || obj.error ? 'error' : 'info'),
          message: redactText(String(msg)),
          sql: typeof sql === 'string' ? sql : null,
          host,
          durationMs,
          name: typeof obj.name === 'string' ? obj.name : null,
          metrics: obj.metrics && typeof obj.metrics === 'object' ? obj.metrics : null,
        };
      }
    } catch { /* fall through to plain text */ }
  }

  const hosts = [];
  for (const match of trimmed.matchAll(URL_HOST_RE)) {
    const h = match[1].toLowerCase();
    if (!LOCAL_HOST_RE.test(h)) hosts.push(h);
  }
  const sqlMatch = SQL_STATEMENT_RE.exec(trimmed);
  const level = PLAIN_ERROR_RE.test(trimmed) ? 'error' : PLAIN_WARN_RE.test(trimmed) ? 'warn' : 'info';

  return {
    structured: false,
    kind: sqlMatch ? 'db.query' : 'log',
    level,
    message: redactText(trimmed.slice(0, 300)),
    sql: sqlMatch ? sqlMatch[1] : null,
    host: hosts[0] ?? null,
    hosts,
    durationMs: null,
    name: null,
    metrics: null,
  };
}

/** Parse OTLP/HTTP JSON trace payload into normalized span records. */
export function parseOtlpTraces(payload) {
  const spans = [];
  for (const rs of payload?.resourceSpans || []) {
    for (const ss of rs?.scopeSpans || []) {
      for (const span of ss?.spans || []) {
        const attrs = otlpAttrMap(span.attributes);
        const startNs = Number(span.startTimeUnixNano || 0);
        const endNs = Number(span.endTimeUnixNano || 0);
        const durationMs = startNs && endNs && endNs >= startNs ? (endNs - startNs) / 1e6 : null;
        const dbStatement = attrs['db.statement'] || attrs['db.query.text'] || null;
        const dbSystem = attrs['db.system'] || null;
        const httpHost = extractHost(attrs['server.address'] || attrs['url.full'] || attrs['http.url'] || attrs['net.peer.name'] || null);
        const isError = span.status?.code === 2 || span.status?.code === 'STATUS_CODE_ERROR';
        spans.push({
          name: String(span.name || 'unnamed-span'),
          kind: dbStatement || dbSystem ? 'db.query' : httpHost ? 'http.out' : 'span',
          durationMs,
          isError,
          errorMessage: isError ? redactText(span.status?.message || span.name || 'span error') : null,
          sql: dbStatement ? String(dbStatement) : null,
          host: httpHost,
        });
      }
    }
  }
  return spans;
}

/** Parse OTLP/HTTP JSON log payload into normalized log records. */
export function parseOtlpLogs(payload) {
  const logs = [];
  for (const rl of payload?.resourceLogs || []) {
    for (const sl of rl?.scopeLogs || []) {
      for (const rec of sl?.logRecords || []) {
        const sevNum = Number(rec.severityNumber || 0);
        const level = normalizeLevel(rec.severityText)
          || (sevNum >= 17 ? 'error' : sevNum >= 13 ? 'warn' : sevNum >= 9 ? 'info' : 'debug');
        const body = rec.body?.stringValue ?? (typeof rec.body === 'string' ? rec.body : JSON.stringify(rec.body ?? ''));
        logs.push({ level, message: redactText(String(body)) });
      }
    }
  }
  return logs;
}

/** Parse OTLP/HTTP JSON metrics payload into key/value numeric samples. */
export function parseOtlpMetrics(payload) {
  const metrics = [];
  for (const rm of payload?.resourceMetrics || []) {
    for (const sm of rm?.scopeMetrics || []) {
      for (const metric of sm?.metrics || []) {
        const points = metric.sum?.dataPoints || metric.gauge?.dataPoints || metric.histogram?.dataPoints || [];
        for (const dp of points) {
          const val = dp.asDouble ?? dp.asInt ?? dp.sum ?? dp.count;
          if (val !== undefined && Number.isFinite(Number(val))) {
            metrics.push({ name: String(metric.name || 'metric'), value: Number(val) });
          }
        }
      }
    }
  }
  return metrics;
}

/**
 * Create an ephemeral, zero-SaaS local telemetry collector that listens on 127.0.0.1:0
 * for OTLP/HTTP JSON traces/logs/metrics and also collects lightweight JSONL events
 * from $VERIFICATION_TELEMETRY_FILE and stdout/stderr log lines.
 */
export async function createTelemetryCollector({ slowSpanMs = 1000, nPlusOneThreshold = 10 } = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'vp-telemetry-'));
  const jsonlPath = join(tempDir, 'telemetry.jsonl');

  const logEntries = [];
  const spans = [];
  const queries = [];
  const outboundHosts = new Set();
  const customMetrics = new Map();

  const recordMetric = (key, value) => {
    if (typeof key !== 'string' || !key.trim() || !Number.isFinite(Number(value))) return;
    customMetrics.set(key.trim(), Number(value));
  };

  const recordHost = host => {
    const clean = extractHost(host);
    if (clean && !LOCAL_HOST_RE.test(clean)) outboundHosts.add(clean);
  };

  const recordEvent = event => {
    if (!event || typeof event !== 'object') return;
    const kind = String(event.kind || 'event');
    if (kind === 'db.query' || event.sql || event.query) {
      const sql = String(event.sql || event.query || event.name || 'query');
      queries.push({ sql: redactText(sql), signature: normalizeSignature(sql), durationMs: Number.isFinite(Number(event.duration_ms ?? event.durationMs)) ? Number(event.duration_ms ?? event.durationMs) : null });
      spans.push({ name: String(event.name || 'db.query'), kind: 'db.query', durationMs: Number.isFinite(Number(event.duration_ms ?? event.durationMs)) ? Number(event.duration_ms ?? event.durationMs) : null, isError: Boolean(event.error || event.isError) });
    } else if (kind === 'http.out' || event.url || event.host) {
      recordHost(event.host || event.url);
      spans.push({ name: String(event.name || `http ${event.host || event.url || ''}`).trim(), kind: 'http.out', durationMs: Number.isFinite(Number(event.duration_ms ?? event.durationMs)) ? Number(event.duration_ms ?? event.durationMs) : null, isError: Boolean(event.error || (Number(event.status) >= 500)) });
    } else if (kind === 'metric') {
      if (event.name !== undefined && event.value !== undefined) recordMetric(event.name, event.value);
    } else if (kind === 'span') {
      spans.push({ name: String(event.name || 'span'), kind: 'span', durationMs: Number.isFinite(Number(event.duration_ms ?? event.durationMs)) ? Number(event.duration_ms ?? event.durationMs) : null, isError: Boolean(event.error || event.isError) });
    }
    if (kind === 'log' || event.level || event.error) {
      const level = normalizeLevel(event.level) || (event.error ? 'error' : 'info');
      logEntries.push({ level, message: redactText(String(event.msg ?? event.message ?? event.error ?? '')) });
    }
    if (event.metrics && typeof event.metrics === 'object') {
      for (const [k, v] of Object.entries(event.metrics)) recordMetric(k, v);
    }
  };

  const server = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= 4 * 1024 * 1024) chunks.push(chunk);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8').trim();
      try {
        if (path === '/v1/traces') {
          for (const span of parseOtlpTraces(JSON.parse(body))) {
            spans.push(span);
            if (span.sql) queries.push({ sql: redactText(span.sql), signature: normalizeSignature(span.sql), durationMs: span.durationMs });
            if (span.host) recordHost(span.host);
          }
        } else if (path === '/v1/logs') {
          for (const entry of parseOtlpLogs(JSON.parse(body))) logEntries.push(entry);
        } else if (path === '/v1/metrics') {
          for (const m of parseOtlpMetrics(JSON.parse(body))) recordMetric(m.name, m.value);
        } else if (path === '/event') {
          for (const line of body.split(/\r?\n/).filter(Boolean)) recordEvent(JSON.parse(line));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":"invalid json"}');
      }
    });
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  server.unref();

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: url,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_BSP_SCHEDULE_DELAY: '50',
    OTEL_BLRP_SCHEDULE_DELAY: '50',
    VERIFICATION_TELEMETRY_FILE: jsonlPath,
    VERIFICATION_TELEMETRY_URL: url,
  };

  const ingestOutputLine = line => {
    const parsed = parseLogLine(line);
    if (!parsed) return;
    if (parsed.level === 'error' || parsed.level === 'warn' || parsed.structured) {
      logEntries.push({ level: parsed.level, message: parsed.message });
    }
    if (parsed.sql) {
      queries.push({ sql: redactText(parsed.sql), signature: normalizeSignature(parsed.sql), durationMs: parsed.durationMs });
    }
    if (parsed.host) recordHost(parsed.host);
    if (Array.isArray(parsed.hosts)) for (const h of parsed.hosts) recordHost(h);
    if (parsed.metrics) for (const [k, v] of Object.entries(parsed.metrics)) recordMetric(k, v);
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(() => resolveClose()));
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
  };

  const finalize = async ({ exitCode = 0, durationMs = 0, timedOut = false } = {}) => {
    if (existsSync(jsonlPath)) {
      try {
        const text = readFileSync(jsonlPath, 'utf8');
        for (const line of text.split(/\r?\n/).filter(Boolean)) {
          try { recordEvent(JSON.parse(line)); } catch { /* ignore malformed line */ }
        }
      } catch { /* ignore */ }
    }
    await close();

    const errorSigCounts = new Map();
    let errorCount = 0;
    let warnCount = 0;
    for (const entry of logEntries) {
      if (entry.level === 'error') {
        errorCount += 1;
        const sig = normalizeSignature(entry.message) || 'error';
        const prev = errorSigCounts.get(sig) || { signature: sig, count: 0, sample: entry.message.slice(0, 180) };
        prev.count += 1;
        errorSigCounts.set(sig, prev);
      } else if (entry.level === 'warn') {
        warnCount += 1;
      }
    }

    const querySigCounts = new Map();
    for (const q of queries) {
      const prev = querySigCounts.get(q.signature) || { signature: q.signature, count: 0, sample: q.sql.slice(0, 160) };
      prev.count += 1;
      querySigCounts.set(q.signature, prev);
    }
    const nPlusOneSuspects = [...querySigCounts.values()]
      .filter(item => item.count >= nPlusOneThreshold)
      .sort((a, b) => b.count - a.count);

    const spanByKind = {};
    const spanNames = new Set();
    let errorSpans = 0;
    const slowSpans = [];
    for (const s of spans) {
      spanByKind[s.kind] = (spanByKind[s.kind] || 0) + 1;
      const name = redactText(s.name);
      spanNames.add(name);
      if (s.isError) errorSpans += 1;
      if (s.durationMs !== null && s.durationMs >= slowSpanMs) {
        slowSpans.push({ name, durationMs: Math.round(s.durationMs) });
      }
    }

    const hosts = [...outboundHosts].sort();
    const metricsObj = Object.fromEntries([...customMetrics.entries()].sort(([a], [b]) => a.localeCompare(b)));

    const anomalies = [];
    if (exitCode === 0 && (errorCount > 0 || errorSpans > 0)) {
      anomalies.push({
        kind: 'swallowed-error',
        message: `Command exited 0 while emitting ${errorCount} error log(s) and ${errorSpans} error span(s).`,
      });
    }
    for (const suspect of nPlusOneSuspects) {
      anomalies.push({
        kind: 'n-plus-one',
        message: `Repeated query pattern ran ${suspect.count} times: ${suspect.signature}`,
      });
    }
    if (timedOut) {
      anomalies.push({ kind: 'timeout', message: `Command timed out after ${Math.round(durationMs)}ms.` });
    }

    return {
      exitCode,
      durationMs: Math.round(durationMs),
      timedOut,
      logs: {
        total: logEntries.length,
        errors: errorCount,
        warnings: warnCount,
        errorSignatures: [...errorSigCounts.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      },
      queries: {
        count: queries.length,
        uniquePatterns: querySigCounts.size,
        nPlusOneSuspects: nPlusOneSuspects.slice(0, 5),
      },
      spans: {
        total: spans.length,
        errorCount: errorSpans,
        byKind: spanByKind,
        names: [...spanNames].sort(),
        slowSpans: slowSpans.slice(0, 10),
      },
      outboundHosts: hosts,
      metrics: metricsObj,
      anomalies,
    };
  };

  return { url, jsonlPath, env, ingestStdoutLine: ingestOutputLine, ingestStderrLine: ingestOutputLine, finalize, close };
}

/** Evaluate optional telemetry assertions against a finalized telemetry digest. */
export function evaluateTelemetryAssertions(digest, assertions = {}) {
  const failures = [];
  if (assertions.maxQueries !== undefined && digest.queries.count > assertions.maxQueries) {
    failures.push(`query count ${digest.queries.count} exceeded limit ${assertions.maxQueries}`);
  }
  if (assertions.maxErrors !== undefined) {
    const totalErrors = digest.logs.errors + digest.spans.errorCount;
    if (totalErrors > assertions.maxErrors) {
      failures.push(`observed ${totalErrors} error log/span(s), exceeding limit ${assertions.maxErrors}`);
    }
  }
  if (assertions.maxMs !== undefined && digest.durationMs > assertions.maxMs) {
    failures.push(`duration ${digest.durationMs}ms exceeded limit ${assertions.maxMs}ms`);
  }
  if (Array.isArray(assertions.allowHosts)) {
    const allowed = new Set(assertions.allowHosts.map(h => h.toLowerCase()));
    const unexpected = digest.outboundHosts.filter(h => !allowed.has(h.toLowerCase()));
    if (unexpected.length) {
      failures.push(`unexpected outbound host(s): ${unexpected.join(', ')}`);
    }
  }
  if (Array.isArray(assertions.requireSpans)) {
    for (const pattern of assertions.requireSpans) {
      const matched = digest.spans.names.some(name => name.includes(pattern));
      if (!matched) failures.push(`required span "${pattern}" was never observed`);
    }
  }
  if (Array.isArray(assertions.requireMetrics)) {
    for (const rule of assertions.requireMetrics) {
      const actual = digest.metrics[rule.key];
      if (actual === undefined) {
        failures.push(`required metric "${rule.key}" was not emitted`);
        continue;
      }
      const pass = rule.op === '<=' ? actual <= rule.value
        : rule.op === '<' ? actual < rule.value
        : rule.op === '>=' ? actual >= rule.value
        : rule.op === '>' ? actual > rule.value
        : actual === rule.value;
      if (!pass) failures.push(`metric ${rule.key}=${actual} failed constraint ${rule.op} ${rule.value}`);
    }
  }
  return failures;
}

/** Convert a telemetry digest into a compact schema-valid `gate.telemetry` object and human proof line. */
export function toGateTelemetry(digest, { artifact = null } = {}) {
  const parts = [`Exited ${digest.exitCode} in ${digest.durationMs}ms`];
  if (digest.queries.count > 0) {
    const n1 = digest.queries.nPlusOneSuspects.length ? ` (${digest.queries.nPlusOneSuspects.length} N+1 suspect)` : '';
    parts.push(`${digest.queries.count} DB quer${digest.queries.count === 1 ? 'y' : 'ies'}${n1}`);
  }
  parts.push(`${digest.logs.errors} error log${digest.logs.errors === 1 ? '' : 's'}`);
  if (digest.logs.warnings > 0) parts.push(`${digest.logs.warnings} warning${digest.logs.warnings === 1 ? '' : 's'}`);
  if (digest.outboundHosts.length > 0) parts.push(`outbound: ${digest.outboundHosts.join(', ')}`);
  if (digest.spans.total > 0) parts.push(`${digest.spans.total} span${digest.spans.total === 1 ? '' : 's'}`);
  const summary = `${parts.join('; ')}.`;

  const gateTelemetry = {
    durationMs: digest.durationMs,
    exitCode: digest.exitCode,
    queryCount: digest.queries.count,
    errorLogs: digest.logs.errors,
    warnLogs: digest.logs.warnings,
    spanCount: digest.spans.total,
    ...(digest.outboundHosts.length ? { outboundHosts: digest.outboundHosts } : {}),
    ...(Object.keys(digest.metrics).length ? { metrics: digest.metrics } : {}),
    summary,
    ...(artifact ? { artifact } : {}),
  };

  return { gateTelemetry, summary };
}
