// Classify how far one outbound message progressed within a single session's
// chronological JSONL transcript, using only in-band evidence.

import { classifyDeliveryPaneRefusal } from './delivery-refusal-banner.js'

export type DeliveryProgressClassification =
  | 'unknown'
  | 'unseen'
  | 'waiting'
  | 'progress'
  | 'model-refusal';

type Rec = Record<string, unknown>;

const CODEX_ACTIVITY_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'function_call_output',
  'custom_tool_call_output',
  'reasoning',
]);

// A first-person refusal only counts at the start of genuine unquoted prose.
// Quoted fixtures, blockquotes, fenced code and wrapper contents are evidence
// of successful processing, not a model refusal. The bounded gap stays on the
// refusal's own line so a later policy mention cannot be bridged to it.
const REFUSAL_POLICY_RE =
  /^[ \t]*(?:i\s+(?:can(?:not|'?t)|won'?t|will\s+not|(?:am|'m)\s+(?:unable|not\s+able)\s+to|must\s+(?:decline|refuse)|have\s+to\s+decline)|i\s+decline|i\s+refuse)\b[^\r\n]{0,200}?\b(?:safety|policies|policy|guidelines)\b/im;

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const WRAPPER_RE = /<\s*(\/?)\s*((?:untrusted|trusted[-_]peer|scheduled[-_]task)(?:[-_][a-z0-9-]+)*)/gi;
// Transcript only: quoted lines, plus Markdown bullet/diff example lines
// ('-', '+' or '*' followed by whitespace) are listed fixtures, not refusals.
const QUOTED_LINE_RE = /^\s*(?:[>"'`“”‘’»«]|```|[-+*]\s)/;

type WrapperTag = { name: string; closing: boolean; complete: boolean };

function wrapperTags(line: string): WrapperTag[] {
  const tags: WrapperTag[] = [];
  WRAPPER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WRAPPER_RE.exec(line)) !== null) {
    tags.push({
      name: match[2].toLowerCase(),
      closing: match[1] === '/',
      complete: /^[^<>]*>/.test(line.slice(WRAPPER_RE.lastIndex)),
    });
  }
  return tags;
}

function applyWrapperTags(wrappers: string[], tags: WrapperTag[]): void {
  for (const tag of tags) {
    if (!tag.closing) {
      wrappers.push(tag.name);
    } else if (tag.complete && tag.name === wrappers[wrappers.length - 1]) {
      wrappers.pop();
    }
  }
}

// Blank out fences, wrapper-tag regions and quoted/blockquote lines while
// preserving line starts, so the anchored policy rule and the known-banner
// helper only see real prose.
function unquotedProse(text: string): string {
  const out: string[] = [];
  let wrappers: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(ANSI_RE, '');
    if (wrappers.length > 0) {
      applyWrapperTags(wrappers, wrapperTags(line));
      out.push('');
      continue;
    }
    if (fence !== null) {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      out.push('');
      continue;
    }
    const tags = wrapperTags(line);
    if (tags.length > 0) {
      applyWrapperTags(wrappers, tags);
      out.push('');
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      out.push('');
      continue;
    }
    out.push(QUOTED_LINE_RE.test(line) ? '' : line);
  }
  return out.join('\n');
}

const isObj = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const blocks = (content: unknown): Rec[] =>
  Array.isArray(content) ? content.filter(isObj) : [];

const nonEmpty = (s: unknown): s is string =>
  typeof s === 'string' && s.trim().length > 0;

const hasBlock = (content: unknown, type: string): boolean =>
  blocks(content).some((b) => b.type === type);

const textPieces = (content: unknown, blockType: string): string[] => {
  if (typeof content === 'string') return [content];
  return blocks(content)
    .filter((b) => b.type === blockType && nonEmpty(b.text))
    .map((b) => b.text as string);
};

const rowTs = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
};

// Runtime queued-command rows are type='attachment' with
// attachment.type='queued_command'; no user wrapper is required. Only this
// attachment subtype may act as a relevant row/anchor.
const isClaudeQueuedCommandRow = (row: Rec): boolean =>
  row.type === 'attachment' &&
  isObj(row.attachment) &&
  row.attachment.type === 'queued_command';

// Anchor candidates from a Claude user row: prompt text (never tool_result
// content) plus any queued_command attachment prompt.
const claudeAnchorTexts = (row: Rec): string[] => {
  const msg = isObj(row.message) ? row.message : {};
  const out = hasBlock(msg.content, 'tool_result')
    ? []
    : textPieces(msg.content, 'text');
  const att = isObj(row.attachment) ? row.attachment : null;
  if (att && att.type === 'queued_command' && nonEmpty(att.prompt)) {
    out.push(att.prompt as string);
  }
  return out;
};

// Anchor candidate from a runtime queued-command attachment row. Only the
// queued_command subtype is a valid anchor; arbitrary attachments never are.
const claudeQueuedCommandAnchorTexts = (row: Rec): string[] => {
  const att = isObj(row.attachment) ? row.attachment : null;
  return att && att.type === 'queued_command' && nonEmpty(att.prompt)
    ? [att.prompt as string]
    : [];
};

const codexAnchorTexts = (payload: Rec): string[] =>
  payload.type === 'message' && payload.role === 'user'
    ? textPieces(payload.content, 'input_text')
    : [];

// Claude assistant row: any tool activity, plus visible text (if present).
const claudeAssistant = (row: Rec): { activity: boolean; text: string | null } => {
  const msg = isObj(row.message) ? row.message : {};
  const text: string[] = [];
  let activity = false;
  if (nonEmpty(msg.content)) {
    text.push(msg.content);
    activity = true;
  } else {
    for (const b of blocks(msg.content)) {
      if (b.type === 'text' && nonEmpty(b.text)) {
        text.push(b.text as string);
        activity = true;
      } else if (b.type === 'thinking' && nonEmpty(b.thinking)) activity = true;
      else if (b.type === 'tool_use') activity = true;
    }
  }
  return { activity, text: text.length > 0 ? text.join('\n') : null };
};

const codexAssistantText = (payload: Rec): string | null => {
  const out: string[] = [];
  if (nonEmpty(payload.content)) out.push(payload.content as string);
  else {
    for (const b of blocks(payload.content)) {
      if ((b.type === 'output_text' || b.type === 'text') && nonEmpty(b.text)) {
        out.push(b.text as string);
      }
    }
  }
  return out.length > 0 ? out.join('\n') : null;
};

// The same prose goes to both detectors: quoting is resolved over the whole
// text first, so a long fence cannot lose its opening line to the bounded
// pane parser's tail window.
const signalsRefusal = (text: string): boolean => {
  const prose = unquotedProse(text);
  return classifyDeliveryPaneRefusal(prose) || REFUSAL_POLICY_RE.test(prose);
};

export function classifyDeliveryProgress(
  lines: Iterable<string>,
  engine: 'claude' | 'codex',
  msgId: number,
  sentAtMs: number,
): DeliveryProgressClassification {
  if (!Number.isInteger(msgId) || msgId < 0 || !Number.isFinite(sentAtMs) || sentAtMs < 0) {
    return 'unknown';
  }
  const anchorRe = new RegExp(`msg_id:${msgId}(?=[\\],])`);
  const windowStart = sentAtMs - 5000;
  let relevant = false;
  let anchorTs: number | null = null;
  let activity = false;
  let refused = false;
  for (const line of lines) {
    if (typeof line !== 'string' || line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (!isObj(row)) continue;
    const ts = rowTs(row.timestamp);
    if (ts === null || ts < windowStart) continue;
    if (engine === 'claude') {
      const queuedCommand = isClaudeQueuedCommandRow(row);
      if (row.type !== 'user' && row.type !== 'assistant' && !queuedCommand) continue;
      relevant = true;
      if (anchorTs === null && (row.type === 'user' || queuedCommand)) {
        const anchorTexts =
          row.type === 'user' ? claudeAnchorTexts(row) : claudeQueuedCommandAnchorTexts(row);
        if (anchorTexts.some((t) => anchorRe.test(t))) anchorTs = ts;
      }
      if (anchorTs !== null && ts >= anchorTs) {
        if (row.type === 'assistant') {
          const r = claudeAssistant(row);
          if (r.activity) activity = true;
          // Latest genuine assistant text supersedes an earlier refusal.
          if (r.text !== null) refused = signalsRefusal(r.text);
        } else if (hasBlock((isObj(row.message) ? row.message : {}).content, 'tool_result')) {
          activity = true;
        }
      }
    } else {
      if (row.type !== 'response_item') continue;
      const payload = isObj(row.payload) ? row.payload : null;
      if (!payload || typeof payload.type !== 'string') continue;
      relevant = true;
      if (anchorTs === null && codexAnchorTexts(payload).some((t) => anchorRe.test(t))) {
        anchorTs = ts;
      }
      if (anchorTs !== null && ts >= anchorTs) {
        if (CODEX_ACTIVITY_TYPES.has(payload.type)) activity = true;
        else if (payload.type === 'message' && payload.role === 'assistant') {
          const text = codexAssistantText(payload);
          if (text !== null) {
            activity = true;
            refused = signalsRefusal(text);
          }
        }
      }
    }
  }
  if (!relevant) return 'unknown';
  if (anchorTs === null) return 'unseen';
  if (refused) return 'model-refusal';
  return activity ? 'progress' : 'waiting';
}
