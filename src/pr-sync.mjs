import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { renderMarkdownReceipts } from './render.mjs';

export const RECEIPT_MARKER_START = '<!-- verification-planning:receipts -->';
export const RECEIPT_MARKER_END = '<!-- /verification-planning:receipts -->';

const normalizeLineEndings = text => String(text ?? '').replace(/\r\n?/g, '\n');

function normalizeReceiptBlock(receiptBlock) {
  const normalized = normalizeLineEndings(receiptBlock).trim();
  const startIdx = normalized.indexOf(RECEIPT_MARKER_START);
  if (startIdx !== -1) {
    const endIdx = normalized.indexOf(RECEIPT_MARKER_END, startIdx + RECEIPT_MARKER_START.length);
    if (endIdx !== -1) {
      return normalized.slice(startIdx, endIdx + RECEIPT_MARKER_END.length);
    }
  }
  const stripped = normalized
    .replace(RECEIPT_MARKER_START, '')
    .replace(RECEIPT_MARKER_END, '')
    .trim();
  return stripped
    ? `${RECEIPT_MARKER_START}\n${stripped}\n${RECEIPT_MARKER_END}`
    : `${RECEIPT_MARKER_START}\n${RECEIPT_MARKER_END}`;
}

/**
 * Idempotently insert or replace only the marker-delimited verification receipt block
 * in a PR body or summary Markdown document, preserving all surrounding human prose
 * and normalizing line endings to LF.
 */
export function upsertReceiptBlock(existingBody, receiptBlock) {
  const existing = normalizeLineEndings(existingBody);
  const block = normalizeReceiptBlock(receiptBlock);

  const startIdx = existing.indexOf(RECEIPT_MARKER_START);
  if (startIdx !== -1) {
    const endIdx = existing.indexOf(RECEIPT_MARKER_END, startIdx + RECEIPT_MARKER_START.length);
    if (endIdx === -1) {
      throw new Error(`Malformed receipt block: found ${RECEIPT_MARKER_START} without matching ${RECEIPT_MARKER_END}`);
    }
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + RECEIPT_MARKER_END.length);
    return `${before}${block}${after}`;
  }

  if (existing.includes(RECEIPT_MARKER_END)) {
    throw new Error(`Malformed receipt block: found ${RECEIPT_MARKER_END} without matching ${RECEIPT_MARKER_START}`);
  }

  const trimmedEnd = existing.replace(/\n+$/, '');
  if (!trimmedEnd.trim()) {
    return `${block}\n`;
  }
  return `${trimmedEnd}\n\n${block}\n`;
}

/**
 * Render an evidence plan's Markdown receipts and idempotently upsert them into `filePath`
 * (for example a PR body or handoff summary file), creating parent directories if needed.
 */
export function syncReceiptFile(filePath, plan, { commit = null, changedFiles = null, title = null } = {}) {
  const target = resolve(filePath);
  const existed = existsSync(target);
  const previous = existed ? readFileSync(target, 'utf8') : '';
  const receiptBlock = renderMarkdownReceipts(plan, { commit, changedFiles, title });
  const content = upsertReceiptBlock(previous, receiptBlock);

  const action = !existed
    ? 'created'
    : previous.includes(RECEIPT_MARKER_START)
      ? 'updated'
      : 'appended';
  const changed = !existed || content !== previous;

  if (changed) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }

  return {
    path: target,
    action,
    changed,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
    receiptBlock,
  };
}
