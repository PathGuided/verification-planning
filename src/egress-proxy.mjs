import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { redactText } from './telemetry.mjs';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const HOP_BY_HOP_HEADERS = new Set([
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
]);

function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function isLocalHost(host) {
  return LOCAL_HOSTS.has(normalizeHost(host));
}

function compileAllowHostMatcher(entry) {
  if (typeof entry !== 'string') return null;
  let value = entry.trim().toLowerCase();
  if (!value) return null;

  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end > 0) value = value.slice(1, end);
  } else if (value.includes(':') && value.indexOf(':') === value.lastIndexOf(':')) {
    value = value.slice(0, value.indexOf(':'));
  }

  value = value.replace(/\/.*$/, '');
  if (value.endsWith('.')) value = value.slice(0, -1);
  if (!value) return null;

  if (value.startsWith('*.')) {
    const suffix = value.slice(1); // ".example.com"
    return host => host.length > suffix.length && host.endsWith(suffix);
  }
  if (value.startsWith('.')) {
    const suffix = value;
    return host => host.length > suffix.length && host.endsWith(suffix);
  }
  const exact = normalizeHost(value);
  return host => host === exact;
}

function parseConnectAuthority(authority) {
  if (typeof authority !== 'string' || !authority.trim()) return null;
  const trimmed = authority.trim();
  let rawHost = '';
  let rawPort = '';

  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (v6) {
    rawHost = v6[1];
    rawPort = v6[2] || '443';
  } else {
    const idx = trimmed.lastIndexOf(':');
    if (idx > 0 && trimmed.indexOf(':') === idx) {
      rawHost = trimmed.slice(0, idx);
      rawPort = trimmed.slice(idx + 1);
    } else if (!trimmed.includes(':')) {
      rawHost = trimmed;
      rawPort = '443';
    } else {
      return null;
    }
  }

  const host = normalizeHost(rawHost);
  const port = Number(rawPort);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, connectHost: host, port };
}

function parseHttpTarget(req) {
  const rawUrl = String(req.url || '');
  let parsed = null;
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
  } else if (req.headers.host) {
    try {
      parsed = new URL(rawUrl || '/', `http://${req.headers.host}`);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = normalizeHost(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const rawPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
  return {
    protocol: parsed.protocol,
    host,
    connectHost: host,
    port,
    rawPath,
    redactedPath: redactText(rawPath),
  };
}

function sanitizeForwardHeaders(headers, targetHost, targetPort, protocol) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[key] = value;
  }
  const defaultPort = protocol === 'https:' ? 443 : 80;
  const formattedHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost;
  out.host = targetPort === defaultPort ? formattedHost : `${formattedHost}:${targetPort}`;
  return out;
}

/**
 * Create an ephemeral loopback HTTP + HTTPS CONNECT egress proxy on `127.0.0.1:0`
 * that records outbound hosts and optionally blocks disallowed egress.
 */
export async function createEgressProxy({
  allowHosts = null,
  blockEgress = false,
  allowLocalhost = true,
  onEvent = null,
} = {}) {
  const allowMatchers = Array.isArray(allowHosts)
    ? allowHosts.map(compileAllowHostMatcher).filter(Boolean)
    : [];
  const hasAllowList = allowMatchers.length > 0;
  const events = [];
  const activeSockets = new Set();

  let proxyPort = 0;

  const shouldBlockHost = host => {
    if (hasAllowList) return !allowMatchers.some(match => match(host));
    return Boolean(blockEgress);
  };

  const isHostAllowed = host => {
    const local = isLocalHost(host);
    if (local && allowLocalhost) return true;
    return !shouldBlockHost(host);
  };

  const shouldRecordHost = host => !(isLocalHost(host) && allowLocalhost);

  const recordEvent = event => {
    events.push(event);
    if (typeof onEvent === 'function') {
      try {
        onEvent({ ...event });
      } catch {
        /* never let callback errors break proxy operation */
      }
    }
  };

  const trackSocket = socket => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  };

  const server = createServer((req, res) => {
    const start = performance.now();
    const method = String(req.method || 'GET').toUpperCase();
    const target = parseHttpTarget(req);

    req.on('error', () => {});
    res.on('error', () => {});

    if (!target || (isLocalHost(target.host) && target.port === proxyPort)) {
      req.resume();
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Bad proxy request');
      return;
    }

    const record = shouldRecordHost(target.host);
    let emitted = false;
    const emitOnce = (status, blocked) => {
      if (emitted) return;
      emitted = true;
      if (!record) return;
      recordEvent({
        kind: 'http.out',
        host: target.host,
        port: target.port,
        method,
        path: target.redactedPath,
        status,
        blocked,
        duration_ms: Math.max(0, Math.round(performance.now() - start)),
      });
    };

    if (!isHostAllowed(target.host)) {
      emitOnce(403, true);
      req.resume();
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Forbidden by egress proxy');
      return;
    }

    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const proxyReq = requestFn({
      hostname: target.connectHost,
      port: target.port,
      method,
      path: target.rawPath,
      headers: sanitizeForwardHeaders(req.headers, target.host, target.port, target.protocol),
    }, proxyRes => {
      const status = proxyRes.statusCode || 502;
      proxyRes.on('error', () => {
        emitOnce(status, false);
        if (!res.destroyed) res.destroy();
      });
      res.writeHead(status, proxyRes.headers);
      proxyRes.pipe(res, { end: false });
      proxyRes.once('end', () => {
        emitOnce(status, false);
        if (!res.writableEnded) res.end();
      });
      proxyRes.once('close', () => {
        if (!proxyRes.complete) {
          emitOnce(status, false);
          if (!res.writableEnded && !res.destroyed) res.destroy();
        }
      });
    });

    proxyReq.on('error', () => {
      emitOnce(502, false);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
      }
      if (!res.writableEnded) res.end('Bad Gateway');
    });

    req.on('aborted', () => proxyReq.destroy());
    res.once('close', () => {
      if (!res.writableEnded) proxyReq.destroy();
    });

    req.pipe(proxyReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    const start = performance.now();
    clientSocket.on('error', () => {});
    trackSocket(clientSocket);

    const target = parseConnectAuthority(req.url);
    if (!target || (isLocalHost(target.host) && target.port === proxyPort)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n', () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      return;
    }

    const record = shouldRecordHost(target.host);
    let emitted = false;
    const emitOnce = (status, blocked) => {
      if (emitted) return;
      emitted = true;
      if (!record) return;
      recordEvent({
        kind: 'http.out',
        host: target.host,
        port: target.port,
        method: 'CONNECT',
        status,
        blocked,
        duration_ms: Math.max(0, Math.round(performance.now() - start)),
      });
    };

    if (!isHostAllowed(target.host)) {
      emitOnce(403, true);
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n', () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      return;
    }

    const upstream = connect({ host: target.connectHost, port: target.port });
    trackSocket(upstream);

    let connected = false;

    upstream.once('connect', () => {
      connected = true;
      emitOnce(200, false);
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on('error', () => {
      if (!connected) {
        emitOnce(502, false);
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => {
            if (!clientSocket.destroyed) clientSocket.destroy();
          });
        }
      } else if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });

    clientSocket.once('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.once('close', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n', () => {
        if (!socket.destroyed) socket.destroy();
      });
    }
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  server.unref();

  proxyPort = server.address().port;
  const url = `http://127.0.0.1:${proxyPort}`;
  const noProxy = 'localhost,127.0.0.1,::1';
  const env = {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of [...activeSockets]) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    activeSockets.clear();
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(() => resolveClose()));
  };

  return {
    url,
    port: proxyPort,
    env,
    getEvents: () => events.map(e => ({ ...e })),
    close,
  };
}
