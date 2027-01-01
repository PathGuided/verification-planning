import { spawnSync } from 'node:child_process';
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export const RECEIPT_SCHEMA = 'verification-planning.receipt.v1';
export const IN_TOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
export const IN_TOTO_TEST_RESULT_PREDICATE_TYPE = 'https://in-toto.io/attestation/test-result/v0.1';
export const SLSA_VSA_PREDICATE_TYPE = 'https://slsa.dev/verification_summary/v1';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const normalizePath = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

function safeGit(repoDir, args) {
  if (!repoDir) return null;
  const res = spawnSync('git', ['-C', resolve(repoDir), ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  return res.stdout.trim();
}

function gitTrackedDirty(repoDir) {
  if (!repoDir) return null;
  const res = spawnSync('git', ['-C', resolve(repoDir), 'status', '--porcelain', '--untracked-files=no'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (res.status !== 0) return null;
  return res.stdout.trim().length > 0;
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function canonicalizeValue(value, seen) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (typeof value.toJSON === 'function') {
    return canonicalizeValue(value.toJSON(), seen);
  }
  if (seen.has(value)) throw new TypeError('Cannot canonicalize circular structure');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map(item => (
        item === undefined || typeof item === 'function' || typeof item === 'symbol'
          ? 'null'
          : canonicalizeValue(item, seen)
      ));
      return `[${items.join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      const v = value[key];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(key)}:${canonicalizeValue(v, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/** Serialize any JSON-compatible value into deterministic sorted-key JSON. */
export function canonicalJson(value) {
  return canonicalizeValue(value, new WeakSet());
}

/** Compute lowercase hexadecimal SHA-256 over a string, Buffer/TypedArray, or JSON value. */
export function sha256Hex(data) {
  const hash = createHash('sha256');
  if (typeof data === 'string') {
    hash.update(data, 'utf8');
  } else if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
    hash.update(data);
  } else {
    hash.update(canonicalJson(data), 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Compute the immutable contract digest for a gate and its linked claims/failure hypotheses.
 * Any post-run mutation to command, phase, required flag, receipt type, scopePaths,
 * or linked claim/failure statements invalidates prior receipts.
 */
export function gateDefinitionDigest(gate, plan = null) {
  if (!isPlainObject(gate)) throw new TypeError('gateDefinitionDigest requires a gate object');

  const claimMap = new Map(
    (Array.isArray(plan?.claims) ? plan.claims : [])
      .filter(c => isPlainObject(c) && typeof c.id === 'string')
      .map(c => [c.id, c]),
  );
  const failureMap = new Map(
    (Array.isArray(plan?.failureHypotheses) ? plan.failureHypotheses : [])
      .filter(f => isPlainObject(f) && typeof f.id === 'string')
      .map(f => [f.id, f]),
  );

  const claimIds = Array.isArray(gate.claims) ? [...gate.claims].map(String).sort() : [];
  const rejectIds = Array.isArray(gate.rejects) ? [...gate.rejects].map(String).sort() : [];
  const scopePaths = Array.isArray(gate.scopePaths)
    ? [...new Set(gate.scopePaths.map(normalizePath).filter(Boolean))].sort()
    : [];

  const linkedClaims = claimIds.map(id => {
    const claim = claimMap.get(id);
    return {
      id,
      statement: typeof claim?.statement === 'string' ? claim.statement : null,
      phase: typeof claim?.phase === 'string' ? claim.phase : null,
      priority: typeof claim?.priority === 'string' ? claim.priority : null,
    };
  });

  const linkedFailures = rejectIds.map(id => {
    const failure = failureMap.get(id);
    return {
      id,
      statement: typeof failure?.statement === 'string' ? failure.statement : null,
      origin: typeof failure?.origin === 'string' ? failure.origin : null,
    };
  });

  const contract = {
    id: typeof gate.id === 'string' ? gate.id : null,
    phase: typeof gate.phase === 'string' ? gate.phase : null,
    required: Boolean(gate.required),
    type: typeof gate.type === 'string' ? gate.type : null,
    command: typeof gate.command === 'string' ? gate.command : null,
    claims: claimIds,
    rejects: rejectIds,
    scopePaths,
    linkedClaims,
    linkedFailures,
  };

  return sha256Hex(canonicalJson(contract));
}

/** Generate an Ed25519 signing key pair in standard SPKI/PKCS8 PEM encodings. */
export function generateSigningKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function normalizeTelemetry(runResult) {
  const raw = isPlainObject(runResult?.telemetry)
    ? runResult.telemetry
    : isPlainObject(runResult?.gateTelemetry)
      ? runResult.gateTelemetry
      : {};

  const queryCount = Number.isInteger(raw.queries?.count)
    ? raw.queries.count
    : Number.isInteger(raw.queryCount)
      ? raw.queryCount
      : Number.isInteger(raw.queries)
        ? raw.queries
        : 0;
  const uniquePatterns = Number.isInteger(raw.queries?.uniquePatterns) ? raw.queries.uniquePatterns : 0;
  const nPlusOneSuspects = Array.isArray(raw.queries?.nPlusOneSuspects) ? raw.queries.nPlusOneSuspects : [];

  const errorLogs = Number.isInteger(raw.logs?.errors)
    ? raw.logs.errors
    : Number.isInteger(raw.errorLogs)
      ? raw.errorLogs
      : 0;
  const warnLogs = Number.isInteger(raw.logs?.warnings)
    ? raw.logs.warnings
    : Number.isInteger(raw.warnLogs)
      ? raw.warnLogs
      : 0;
  const logTotal = Number.isInteger(raw.logs?.total) ? raw.logs.total : errorLogs + warnLogs;
  const errorSignatures = Array.isArray(raw.logs?.errorSignatures) ? raw.logs.errorSignatures : [];

  const spanCount = Number.isInteger(raw.spans?.total)
    ? raw.spans.total
    : Number.isInteger(raw.spanCount)
      ? raw.spanCount
      : 0;
  const spanErrorCount = Number.isInteger(raw.spans?.errorCount)
    ? raw.spans.errorCount
    : Number.isInteger(raw.errorSpans)
      ? raw.errorSpans
      : 0;
  const spanByKind = isPlainObject(raw.spans?.byKind) ? raw.spans.byKind : {};
  const spanNames = Array.isArray(raw.spans?.names) ? [...raw.spans.names].map(String).sort() : [];
  const slowSpans = Array.isArray(raw.spans?.slowSpans) ? raw.spans.slowSpans : [];

  const outboundHosts = Array.isArray(raw.outboundHosts)
    ? [...new Set(raw.outboundHosts.map(String))].sort()
    : [];

  const rawAnomalies = Array.isArray(raw.anomalies)
    ? raw.anomalies
    : Array.isArray(runResult?.anomalies)
      ? runResult.anomalies
      : [];
  const anomalies = rawAnomalies.map(item => (
    typeof item === 'string'
      ? { kind: 'anomaly', message: item }
      : isPlainObject(item)
        ? { kind: String(item.kind || 'anomaly'), message: String(item.message || '') }
        : { kind: 'anomaly', message: String(item) }
  ));

  const metrics = {};
  if (isPlainObject(raw.metrics)) {
    for (const key of Object.keys(raw.metrics).sort()) {
      const value = raw.metrics[key];
      if (typeof value === 'number' && Number.isFinite(value)) metrics[key] = value;
    }
  }

  return {
    queries: {
      count: queryCount,
      uniquePatterns,
      nPlusOneSuspects,
    },
    logs: {
      total: logTotal,
      errors: errorLogs,
      warnings: warnLogs,
      errorSignatures,
    },
    spans: {
      total: spanCount,
      errorCount: spanErrorCount,
      byKind: spanByKind,
      names: spanNames,
      slowSpans,
    },
    errorLogs,
    warnLogs,
    spanCount,
    outboundHosts,
    anomalies,
    metrics,
  };
}

function normalizeArtifact(artifactPath, repoDir) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) return null;
  const baseDir = repoDir ? resolve(repoDir) : process.cwd();
  const fullPath = isAbsolute(artifactPath) ? resolve(artifactPath) : resolve(baseDir, artifactPath);
  if (!existsSync(fullPath)) return null;
  let stat;
  try {
    stat = statSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const bytes = readFileSync(fullPath);

  let storedPath;
  if (repoDir) {
    const rel = relative(baseDir, fullPath);
    storedPath = !isAbsolute(rel) && !rel.startsWith('..')
      ? normalizePath(rel)
      : fullPath.replace(/\\/g, '/');
  } else {
    storedPath = isAbsolute(artifactPath) ? fullPath.replace(/\\/g, '/') : normalizePath(artifactPath);
  }

  return {
    path: storedPath,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
  };
}

function normalizeFalsification(falsification, headSha) {
  if (!isPlainObject(falsification)) return null;
  const src = isPlainObject(falsification.receipt) ? falsification.receipt : falsification;
  return {
    observed: Boolean(src.observed ?? falsification.observed),
    fault: typeof src.fault === 'string' ? src.fault : null,
    result: typeof src.result === 'string' ? src.result : null,
    command: typeof src.command === 'string' ? src.command : null,
    commit: typeof src.commit === 'string' ? src.commit : (headSha ?? null),
  };
}

function isEd25519PrivateKey(signingKey) {
  if (typeof signingKey === 'string') return PEM_PRIVATE_KEY_RE.test(signingKey);
  if (signingKey && typeof signingKey === 'object' && signingKey.type === 'private') return true;
  return false;
}

function signCanonicalBytes(bytes, signingKey, keyId) {
  if (isEd25519PrivateKey(signingKey)) {
    const sig = cryptoSign(null, bytes, signingKey);
    return {
      algorithm: 'ed25519',
      keyId: keyId ?? null,
      value: sig.toString('base64'),
    };
  }
  if ((typeof signingKey === 'string' && signingKey.length > 0)
    || Buffer.isBuffer(signingKey)
    || (signingKey && typeof signingKey === 'object' && signingKey.type === 'secret')) {
    const mac = createHmac('sha256', signingKey).update(bytes).digest('hex');
    return {
      algorithm: 'hmac-sha256',
      keyId: keyId ?? null,
      value: mac,
    };
  }
  throw new TypeError('signingKey must be an Ed25519 PEM private key, KeyObject, or non-empty HMAC secret');
}

/**
 * Create a canonical, tamper-evident `verification-planning.receipt.v1` execution receipt,
 * optionally signed with Ed25519 or HMAC-SHA256.
 */
export function createExecutionReceipt({
  gate,
  plan = null,
  repoDir = null,
  headSha = null,
  baseSha = null,
  runResult = {},
  artifactPath = null,
  falsification = null,
  evidence = null,
  signingKey = null,
  keyId = null,
  dirtyBefore = undefined,
  dirtyAfter = undefined,
  observedAt = null,
} = {}) {
  if (!isPlainObject(gate) || typeof gate.id !== 'string' || !gate.id.trim()) {
    throw new TypeError('createExecutionReceipt requires a gate object with an id');
  }

  const resolvedHeadSha = headSha || (repoDir ? safeGit(repoDir, ['rev-parse', 'HEAD']) : null) || null;
  const resolvedBaseSha = baseSha ?? null;
  const treeSha = repoDir && resolvedHeadSha
    ? safeGit(repoDir, ['rev-parse', `${resolvedHeadSha}^{tree}`])
    : (repoDir ? safeGit(repoDir, ['rev-parse', 'HEAD^{tree}']) : null);

  const trackedDirtyNow = repoDir ? gitTrackedDirty(repoDir) : null;
  const resolvedDirtyBefore = dirtyBefore !== undefined
    ? Boolean(dirtyBefore)
    : runResult?.dirtyBefore !== undefined
      ? Boolean(runResult.dirtyBefore)
      : trackedDirtyNow !== null
        ? trackedDirtyNow
        : false;
  const resolvedDirtyAfter = dirtyAfter !== undefined
    ? Boolean(dirtyAfter)
    : runResult?.dirtyAfter !== undefined
      ? Boolean(runResult.dirtyAfter)
      : runResult?.dirtiedWorktree !== undefined
        ? Boolean(runResult.dirtiedWorktree) || Boolean(trackedDirtyNow)
        : trackedDirtyNow !== null
          ? trackedDirtyNow
          : false;

  const timedOut = Boolean(runResult?.timedOut);
  const exitCode = Number.isInteger(runResult?.exitCode)
    ? runResult.exitCode
    : (runResult?.ok === true && !timedOut ? 0 : 1);
  const durationMs = typeof runResult?.durationMs === 'number' && Number.isFinite(runResult.durationMs)
    ? Math.max(0, Math.round(runResult.durationMs))
    : 0;
  const assertionFailures = Array.isArray(runResult?.assertionFailures) ? runResult.assertionFailures : [];
  const executionOk = Boolean(runResult?.ok) && !timedOut && exitCode === 0 && assertionFailures.length === 0
    && (evidence == null || evidence.status === 'passed');

  const payload = {
    schema: RECEIPT_SCHEMA,
    receiptId: `rcpt-${randomUUID()}`,
    observedAt: typeof observedAt === 'string' && observedAt.trim() ? observedAt : new Date().toISOString(),
    gateId: gate.id,
    phase: typeof gate.phase === 'string' ? gate.phase : null,
    required: Boolean(gate.required),
    gateDigest: gateDefinitionDigest(gate, plan),
    repo: {
      baseSha: resolvedBaseSha,
      headSha: resolvedHeadSha,
      treeSha: treeSha ?? null,
      dirtyBefore: resolvedDirtyBefore,
      dirtyAfter: resolvedDirtyAfter,
    },
    execution: {
      command: typeof runResult?.command === 'string' ? runResult.command : (typeof gate.command === 'string' ? gate.command : ''),
      exitCode,
      timedOut,
      durationMs,
      ok: executionOk,
    },
    telemetry: normalizeTelemetry(runResult),
    artifact: normalizeArtifact(artifactPath, repoDir),
    falsification: normalizeFalsification(falsification, resolvedHeadSha),
    ...(isPlainObject(evidence) ? { evidence, evidenceDigest: sha256Hex(evidence) } : {}),
  };

  const receiptDigest = sha256Hex(canonicalJson(payload));
  const unsignedReceipt = { ...payload, receiptDigest };

  if (signingKey !== null && signingKey !== undefined) {
    const signedBytes = Buffer.from(canonicalJson(unsignedReceipt), 'utf8');
    const signature = signCanonicalBytes(signedBytes, signingKey, keyId);
    return { ...unsignedReceipt, signature };
  }

  return unsignedReceipt;
}

function isOutsideBase(base, target) {
  const rel = relative(base, target);
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../');
}

function resolveVerifiedArtifactPath(artifactPath, artifactBaseDir) {
  const base = resolve(artifactBaseDir);
  const fullPath = isAbsolute(artifactPath) ? resolve(artifactPath) : resolve(base, artifactPath);
  if (isOutsideBase(base, fullPath)) {
    return { ok: false, error: `artifact path "${artifactPath}" escapes artifactBaseDir` };
  }
  if (existsSync(fullPath)) {
    try {
      const realBase = realpathSync(base);
      const realTarget = realpathSync(fullPath);
      if (isOutsideBase(realBase, realTarget)) {
        return { ok: false, error: `artifact path "${artifactPath}" escapes artifactBaseDir via symlink` };
      }
    } catch {
      // Fall back to lexical check if realpath fails on unreadable parent
    }
  }
  return { ok: true, fullPath };
}

/**
 * Cryptographically and structurally verify an execution receipt (fail-closed).
 * Recomputes `receiptDigest`, checks `gateDefinitionDigest`, verifies artifact file
 * existence and SHA-256 on disk, and verifies Ed25519 or HMAC-SHA256 signatures.
 */
export function verifyExecutionReceipt(receipt, {
  plan = null,
  gate = null,
  artifactBaseDir = null,
  publicKey = null,
  hmacSecret = null,
  requireSignature = false,
} = {}) {
  const errors = [];

  if (!isPlainObject(receipt)) {
    return { valid: false, errors: ['receipt must be a JSON object'] };
  }
  if (receipt.schema !== RECEIPT_SCHEMA) {
    errors.push(`unexpected receipt schema "${String(receipt.schema ?? '')}" (expected "${RECEIPT_SCHEMA}")`);
  }
  if (typeof receipt.gateId !== 'string' || !receipt.gateId.trim()) {
    errors.push('receipt is missing gateId');
  }
  if (typeof receipt.receiptDigest !== 'string' || !SHA256_HEX_RE.test(receipt.receiptDigest)) {
    errors.push('receipt is missing a valid 64-char hex receiptDigest');
  }
  if (typeof receipt.gateDigest !== 'string' || !SHA256_HEX_RE.test(receipt.gateDigest)) {
    errors.push('receipt is missing a valid 64-char hex gateDigest');
  }
  if (!isPlainObject(receipt.repo)) {
    errors.push('receipt is missing repo metadata');
  }
  if (!isPlainObject(receipt.execution)) {
    errors.push('receipt is missing execution metadata');
  }
  if (!isPlainObject(receipt.telemetry)) {
    errors.push('receipt is missing telemetry metadata');
  }

  // 1. Recompute receiptDigest over canonical payload excluding receiptDigest and signature.
  const { receiptDigest, signature, ...payload } = receipt;
  let computedDigest = null;
  try {
    computedDigest = sha256Hex(canonicalJson(payload));
  } catch (err) {
    errors.push(`failed to canonicalize receipt payload: ${err.message}`);
  }
  if (computedDigest && typeof receiptDigest === 'string' && SHA256_HEX_RE.test(receiptDigest)) {
    if (!constantTimeHexEqual(computedDigest, receiptDigest)) {
      errors.push('receiptDigest mismatch: receipt payload was modified after creation');
    }
  }
  if (receipt.evidence !== undefined && receipt.evidence !== null) {
    if (!isPlainObject(receipt.evidence)) {
      errors.push('receipt evidence must be a JSON object');
    } else if (typeof receipt.evidenceDigest !== 'string' || !constantTimeHexEqual(sha256Hex(receipt.evidence), receipt.evidenceDigest)) {
      errors.push('evidenceDigest mismatch: embedded evidence payload was modified after creation');
    }
  }

  // 2. Verify gate contract binding when gate is provided.
  if (gate !== null && gate !== undefined) {
    if (!isPlainObject(gate)) {
      errors.push('provided gate for verification must be an object');
    } else {
      if (receipt.gateId !== gate.id) {
        errors.push(`receipt gateId "${receipt.gateId}" does not match gate "${gate.id}"`);
      }
      if (receipt.phase !== (typeof gate.phase === 'string' ? gate.phase : null)) {
        errors.push(`receipt phase "${receipt.phase}" does not match gate phase "${gate.phase}"`);
      }
      if (receipt.required !== Boolean(gate.required)) {
        errors.push(`receipt required=${receipt.required} does not match gate required=${Boolean(gate.required)}`);
      }
      const expectedGateDigest = gateDefinitionDigest(gate, plan);
      if (!constantTimeHexEqual(receipt.gateDigest, expectedGateDigest)) {
        errors.push('gateDigest mismatch: gate definition or linked claims/failures changed after receipt creation');
      }
    }
  }

  // 3. Verify artifact on disk when artifactBaseDir is supplied and receipt records an artifact.
  if (artifactBaseDir !== null && artifactBaseDir !== undefined && receipt.artifact !== null && receipt.artifact !== undefined) {
    if (!isPlainObject(receipt.artifact) || typeof receipt.artifact.path !== 'string' || !receipt.artifact.path.trim()) {
      errors.push('receipt artifact metadata is malformed');
    } else if (typeof receipt.artifact.sha256 !== 'string' || !SHA256_HEX_RE.test(receipt.artifact.sha256)) {
      errors.push('receipt artifact sha256 is missing or malformed');
    } else {
      const resolved = resolveVerifiedArtifactPath(receipt.artifact.path, artifactBaseDir);
      if (!resolved.ok) {
        errors.push(resolved.error);
      } else if (!existsSync(resolved.fullPath)) {
        errors.push(`artifact file missing on disk: ${receipt.artifact.path}`);
      } else {
        try {
          const stat = statSync(resolved.fullPath);
          if (!stat.isFile()) {
            errors.push(`artifact path is not a regular file: ${receipt.artifact.path}`);
          } else {
            const actualBytes = readFileSync(resolved.fullPath);
            const actualSha = sha256Hex(actualBytes);
            if (!constantTimeHexEqual(actualSha, receipt.artifact.sha256)) {
              errors.push(`artifact SHA-256 mismatch for ${receipt.artifact.path}`);
            }
            if (Number.isInteger(receipt.artifact.bytes) && actualBytes.length !== receipt.artifact.bytes) {
              errors.push(`artifact byte size mismatch for ${receipt.artifact.path} (expected ${receipt.artifact.bytes}, got ${actualBytes.length})`);
            }
          }
        } catch (err) {
          errors.push(`failed to read artifact ${receipt.artifact.path}: ${err.message}`);
        }
      }
    }
  }

  // 4. Verify cryptographic signature when required or when signature + key are present.
  const hasPublicKey = publicKey !== null && publicKey !== undefined;
  const hasHmacSecret = hmacSecret !== null && hmacSecret !== undefined;
  const hasSignature = signature !== null && signature !== undefined;

  if (requireSignature && !hasSignature) {
    errors.push('missing required signature on receipt');
  } else if (hasSignature) {
    if (!isPlainObject(signature) || typeof signature.algorithm !== 'string' || typeof signature.value !== 'string' || !signature.value.trim()) {
      errors.push('receipt signature object is malformed');
    } else {
      const unsignedReceipt = { ...payload, receiptDigest };
      let signedBytes = null;
      try {
        signedBytes = Buffer.from(canonicalJson(unsignedReceipt), 'utf8');
      } catch (err) {
        errors.push(`failed to canonicalize signed receipt bytes: ${err.message}`);
      }

      if (signature.algorithm === 'ed25519') {
        if (!hasPublicKey) {
          if (requireSignature || hasHmacSecret) {
            errors.push('ed25519 signature present but no publicKey was provided for verification');
          }
        } else if (signedBytes) {
          try {
            const sigBuf = Buffer.from(signature.value, 'base64');
            // Reject non-canonical base64 or wrong-length Ed25519 signatures (must be 64 bytes)
            if (sigBuf.length !== 64 || sigBuf.toString('base64') !== signature.value.trim()) {
              errors.push('ed25519 signature is invalid or malformed');
            } else {
              const verified = cryptoVerify(null, signedBytes, publicKey, sigBuf);
              if (!verified) errors.push('ed25519 signature verification failed');
            }
          } catch (err) {
            errors.push(`ed25519 signature verification error: ${err.message}`);
          }
        }
      } else if (signature.algorithm === 'hmac-sha256') {
        if (!hasHmacSecret) {
          if (requireSignature || hasPublicKey) {
            errors.push('hmac-sha256 signature present but no hmacSecret was provided for verification');
          }
        } else if (signedBytes) {
          try {
            const expectedMac = createHmac('sha256', hmacSecret).update(signedBytes).digest('hex');
            if (!constantTimeHexEqual(signature.value, expectedMac)) {
              errors.push('hmac-sha256 signature verification failed');
            }
          } catch (err) {
            errors.push(`hmac-sha256 signature verification error: ${err.message}`);
          }
        }
      } else {
        errors.push(`unsupported signature algorithm "${signature.algorithm}"`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function receiptPassedCleanly(receipt) {
  const execOk = receipt?.execution?.ok === true
    && receipt?.execution?.exitCode === 0
    && receipt?.execution?.timedOut !== true;
  const cleanTree = receipt?.repo?.dirtyAfter === false;
  const errorLogs = Math.max(Number(receipt?.telemetry?.logs?.errors ?? 0), Number(receipt?.telemetry?.errorLogs ?? 0));
  const spanErrors = Number(receipt?.telemetry?.spans?.errorCount ?? 0);
  const anomalies = Array.isArray(receipt?.telemetry?.anomalies) ? receipt.telemetry.anomalies.length : 0;
  return execOk && cleanTree && errorLogs === 0 && spanErrors === 0 && anomalies === 0;
}

/**
 * Export an execution receipt as an in-toto Statement v1 carrying a TestResult predicate.
 */
export function exportInTotoTestResult(receipt, { subjectName = null } = {}) {
  if (!isPlainObject(receipt)) throw new TypeError('exportInTotoTestResult requires a receipt object');

  const name = subjectName || receipt.gateId || 'verification-subject';
  const digest = {};
  if (typeof receipt.repo?.headSha === 'string' && receipt.repo.headSha.trim()) {
    digest.gitCommit = receipt.repo.headSha;
  }
  if (typeof receipt.repo?.treeSha === 'string' && receipt.repo.treeSha.trim()) {
    digest.gitTree = receipt.repo.treeSha;
  }
  digest.sha256 = typeof receipt.receiptDigest === 'string' && SHA256_HEX_RE.test(receipt.receiptDigest)
    ? receipt.receiptDigest
    : sha256Hex(canonicalJson(receipt));

  const subject = [{ name, digest }];
  if (isPlainObject(receipt.artifact) && typeof receipt.artifact.path === 'string' && SHA256_HEX_RE.test(receipt.artifact.sha256 || '')) {
    subject.push({
      name: receipt.artifact.path,
      digest: { sha256: receipt.artifact.sha256 },
    });
  }

  const passed = receiptPassedCleanly(receipt);
  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject,
    predicateType: IN_TOTO_TEST_RESULT_PREDICATE_TYPE,
    predicate: {
      result: passed ? 'PASSED' : 'FAILED',
      configuration: [
        { name: 'gateId', value: receipt.gateId ?? '' },
        { name: 'phase', value: receipt.phase ?? '' },
        { name: 'gateDigest', value: receipt.gateDigest ?? '' },
      ],
      passedTests: passed ? [receipt.gateId] : [],
      warnedTests: [],
      failedTests: passed ? [] : [receipt.gateId],
      receiptId: receipt.receiptId ?? null,
      receiptDigest: receipt.receiptDigest ?? null,
      observedAt: receipt.observedAt ?? null,
      gateId: receipt.gateId ?? null,
      phase: receipt.phase ?? null,
      required: Boolean(receipt.required),
      gateDigest: receipt.gateDigest ?? null,
      repo: receipt.repo ?? null,
      execution: receipt.execution ?? null,
      telemetry: receipt.telemetry ?? null,
      artifact: receipt.artifact ?? null,
      falsification: receipt.falsification ?? null,
    },
  };
}

/**
 * Export a deploy-safety verdict report as a standards-aligned SLSA VSA v1 Statement.
 */
export function exportSlsaVsa(verdictReport, {
  subjectName = 'repository',
  verifierId = 'https://pathguided.com/verification-planning/verifier/v1',
} = {}) {
  if (!isPlainObject(verdictReport)) throw new TypeError('exportSlsaVsa requires a verdictReport object');

  const digest = {};
  if (typeof verdictReport.headSha === 'string' && verdictReport.headSha.trim()) {
    digest.gitCommit = verdictReport.headSha;
  }
  digest.sha256 = sha256Hex(canonicalJson(verdictReport));

  const passed = verdictReport.verdict === 'SAFE' && verdictReport.safeToDeploy === true;
  const verifiedLevels = [];
  if (verdictReport.safeToMerge === true) verifiedLevels.push('VERIFICATION_PLANNING_MERGE_SAFE');
  if (passed) verifiedLevels.push('VERIFICATION_PLANNING_DEPLOY_SAFE');

  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [
      {
        name: subjectName,
        digest,
      },
    ],
    predicateType: SLSA_VSA_PREDICATE_TYPE,
    predicate: {
      verifier: {
        id: verifierId,
      },
      timeVerified: new Date().toISOString(),
      resourceUri: subjectName,
      policy: {
        uri: 'https://pathguided.com/verification-planning/deploy-safety/v1',
      },
      verificationResult: passed ? 'PASSED' : 'FAILED',
      verifiedLevels,
      dependencyLevels: {},
      slsaVersion: '1.0',
      summary: {
        verdict: verdictReport.verdict ?? 'UNSAFE',
        safeToMerge: Boolean(verdictReport.safeToMerge),
        safeToDeploy: Boolean(verdictReport.safeToDeploy),
        exitCode: Number.isInteger(verdictReport.exitCode) ? verdictReport.exitCode : 1,
        evidenceSummary: verdictReport.evidenceSummary ?? null,
        blockers: Array.isArray(verdictReport.blockers) ? verdictReport.blockers : [],
        deployPhase: verdictReport.deployPhase ?? null,
        postDeployWatch: verdictReport.postDeployWatch ?? null,
      },
    },
  };
}
