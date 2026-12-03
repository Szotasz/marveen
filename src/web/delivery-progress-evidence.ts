// Classify how far one outbound message progressed within a single session's
// chronological JSONL transcript, using only in-band evidence.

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

// Exact phrases the respective models emit when they withhold output.
const REFUSAL_PHRASES: readonly string[] = [
  "This content can't be shown",
  'This content cannot be shown',
  'extra care with some cybersecurity requests',
];

// "explicit refusal to comply due to safety policy": a first-person refusal
// shortly followed by a policy/safety justification.
const REFUSAL_POLICY_RE =
  /\b(?:i\s+(?:can(?:not|'?t)|won'?t|will\s+not|(?:am|'m)\s+(?:unable|not\s+able)\s+to|must\s+(?:decline|refuse)|have\s+to\s+decline)|i\s+decline|i\s+refuse)\b[\s\S]{0,200}\b(?:safety|policies|policy|guidelines)\b/i;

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

const REFUSAL_PHRASES_LOWER = REFUSAL_PHRASES.map((p) => p.toLowerCase());

const signalsRefusal = (text: string): boolean => {
  const lower = text.toLowerCase();
  return (
    REFUSAL_PHRASES_LOWER.some((p) => lower.includes(p)) || REFUSAL_POLICY_RE.test(text)
  );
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
