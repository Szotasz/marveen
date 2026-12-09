// Bounded per-session reader: regular files only (no final symlink), never
// throws, and each transcript is classified independently.
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { classifyDeliveryProgress, type DeliveryProgressClassification } from './delivery-progress-evidence.js';

type Rec = Record<string, unknown>;
type Engine = 'claude' | 'codex';
type Outcome = { progress: DeliveryProgressClassification; lastTurnActivityMs: number | null };

const READ_STEPS = [256 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024] as const;
const MAX_FILES = 8;
const WINDOW_SLACK_MS = 5000;
const UNKNOWN: Outcome = { progress: 'unknown', lastTurnActivityMs: null };
const RANK: Record<DeliveryProgressClassification, number> = {
  unknown: 0, unseen: 1, waiting: 2, 'model-refusal': 3, progress: 4,
};
const CODEX_ACTIVITY_TYPES = new Set([
  'function_call', 'custom_tool_call', 'function_call_output',
  'custom_tool_call_output', 'reasoning',
]);
const isObj = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;
const blocks = (content: unknown): Rec[] =>
  Array.isArray(content) ? content.filter(isObj) : [];
const rowTs = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

// Timestamp of genuine model/tool activity in one row, else null.
function activityTs(row: Rec, engine: Engine): number | null {
  const ts = rowTs(row.timestamp);
  if (ts === null) return null;
  if (engine === 'claude') {
    if (row.type === 'assistant') {
      const msg = isObj(row.message) ? row.message : {};
      if (nonEmpty(msg.content)) return ts;
      for (const b of blocks(msg.content)) {
        if (b.type === 'tool_use') return ts;
        if (b.type === 'text' && nonEmpty(b.text)) return ts;
        if (b.type === 'thinking' && nonEmpty(b.thinking)) return ts;
      }
      return null;
    }
    if (row.type === 'user') {
      const msg = isObj(row.message) ? row.message : {};
      return blocks(msg.content).some((b) => b.type === 'tool_result') ? ts : null;
    }
    return null;
  }
  if (row.type !== 'response_item') return null;
  const p = isObj(row.payload) ? row.payload : null;
  if (!p || typeof p.type !== 'string') return null;
  if (CODEX_ACTIVITY_TYPES.has(p.type)) return ts;
  if (p.type === 'message' && p.role === 'assistant') {
    if (nonEmpty(p.content)) return ts;
    return blocks(p.content).some(
      (b) => (b.type === 'output_text' || b.type === 'text') && nonEmpty(b.text),
    ) ? ts : null;
  }
  return null;
}

function parseRows(lines: string[]): Rec[] {
  const rows: Rec[] = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isObj(row)) rows.push(row);
    } catch {
      // The evidence parser skips malformed lines too.
    }
  }
  return rows;
}

async function readTail(h: FileHandle, start: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await h.read(buf, off, length - off, start + off);
    if (bytesRead <= 0) break;
    off += bytesRead;
  }
  return buf.subarray(0, off);
}

// buf starts one byte before the logical tail when start > 0, so a complete
// first line (tail just after '\n') is distinguishable from a partial one.
function tailLines(buf: Buffer, start: number): string[] {
  if (start === 0) return buf.toString('utf8').split('\n');
  let from: number;
  if (buf[0] === 0x0a) from = 1;
  else {
    const nl = buf.indexOf(0x0a, 1);
    if (nl < 0) return [];
    from = nl + 1;
  }
  return buf.toString('utf8', from).split('\n');
}

async function readFile(
  path: string,
  engine: Engine,
  msgId: number,
  sentAtMs: number,
): Promise<Outcome> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return UNKNOWN;
    const size = stat.size;
    const windowStart = sentAtMs - WINDOW_SLACK_MS;
    let lines: string[] = [];
    let progress: DeliveryProgressClassification = 'unknown';
    let whole = false;
    let anchorFound = false;
    for (const limit of READ_STEPS) {
      const start = Math.max(0, size - limit);
      const readStart = start > 0 ? start - 1 : 0;
      lines = tailLines(await readTail(handle, readStart, size - readStart), start);
      whole = start === 0;
      progress = classifyDeliveryProgress(lines, engine, msgId, sentAtMs);
      // Only these verdicts require the exact anchor to have been seen.
      anchorFound =
        progress === 'waiting' || progress === 'progress' || progress === 'model-refusal';
      if (anchorFound || whole) break;
    }
    const rows = parseRows(lines);
    let lastTurnActivityMs: number | null = null;
    for (const row of rows) {
      const ts = activityTs(row, engine);
      if (ts !== null && (lastTurnActivityMs === null || ts > lastTurnActivityMs)) {
        lastTurnActivityMs = ts;
      }
    }
    if (!anchorFound && !whole) {
      // The ceiling may hide the anchor; trust a negative verdict only when
      // the tail reaches back across the parser's send window.
      const covered = rows.some((row) => {
        const ts = rowTs(row.timestamp);
        return ts !== null && ts <= windowStart;
      });
      if (!covered) return { progress: 'unknown', lastTurnActivityMs };
    }
    return { progress, lastTurnActivityMs };
  } catch {
    return UNKNOWN;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function readDeliveryProgressFiles(
  paths: readonly string[],
  engine: Engine,
  msgId: number,
  sentAtMs: number,
): Promise<Outcome> {
  if (!Number.isInteger(msgId) || msgId < 0 || !Number.isFinite(sentAtMs) || sentAtMs < 0) {
    return UNKNOWN;
  }
  const unique = [...new Set(paths)].slice(0, MAX_FILES);
  let best: Outcome | null = null;
  for (const path of unique) {
    const outcome = await readFile(path, engine, msgId, sentAtMs);
    if (best === null || RANK[outcome.progress] > RANK[best.progress]) best = outcome;
  }
  return best ?? UNKNOWN;
}