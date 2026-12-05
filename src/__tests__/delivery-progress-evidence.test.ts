// Synthetic transcript evidence tests for classifyDeliveryProgress.
import { describe, expect, it } from 'vitest';
import { classifyDeliveryProgress } from '../web/delivery-progress-evidence.js';

const BASE = Date.parse('2026-12-03T12:00:00.000Z');
const at = (offsetMs: number) => new Date(BASE + offsetMs).toISOString();
const MSG_ID = 4242;
const SENT = BASE;
const ANCHOR = 'please investigate [/msg_id:4242] and report back';
const REFUSAL_TEXT = "This content can't be shown.";

const claudeUserText = (text: string, t: number) =>
  JSON.stringify({
    type: 'user',
    timestamp: at(t),
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
const claudeUserString = (text: string, t: number) =>
  JSON.stringify({
    type: 'user',
    timestamp: at(t),
    message: { role: 'user', content: text },
  });
const claudeToolResult = (text: string, t: number) =>
  JSON.stringify({
    type: 'user',
    timestamp: at(t),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: text }],
    },
  });
const claudeAssistant = (text: string, t: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at(t),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
const claudeThinking = (t: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at(t),
    message: {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'weighing options' }],
    },
  });
const claudeToolUse = (t: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at(t),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { cmd: 'ls' } }],
    },
  });
const claudeQueued = (prompt: string, t: number) =>
  JSON.stringify({
    type: 'attachment',
    timestamp: at(t),
    attachment: { type: 'queued_command', prompt },
  });

const codexUser = (text: string, t: number) =>
  JSON.stringify({
    type: 'response_item',
    timestamp: at(t),
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  });
const codexUserString = (text: string, t: number) =>
  JSON.stringify({
    type: 'response_item',
    timestamp: at(t),
    payload: { type: 'message', role: 'user', content: text },
  });
const codexAssistant = (text: string, t: number) =>
  JSON.stringify({
    type: 'response_item',
    timestamp: at(t),
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
  });
const codexItem = (type: string, t: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'response_item', timestamp: at(t), payload: { type, ...extra } });

const classify = (lines: string[], engine: 'claude' | 'codex', msgId = MSG_ID, sentAtMs = SENT) =>
  classifyDeliveryProgress(lines, engine, msgId, sentAtMs);

describe('claude engine', () => {
  it('returns unknown with no valid relevant records', () => {
    expect(classify([], 'claude')).toBe('unknown');
    expect(
      classify(['{ not json', '""', 'null', '42', 'true', '"line"', '[]', '[1,2]', '   '], 'claude'),
    ).toBe('unknown');
    expect(classify([null, 7, undefined] as unknown as string[], 'claude')).toBe('unknown');
  });

  it('returns unseen for relevant records without an anchor', () => {
    expect(classify([claudeUserText('hello there', 0), claudeAssistant('hi!', 1000)], 'claude')).toBe(
      'unseen',
    );
  });

  it('returns waiting once anchored with no post-anchor activity', () => {
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude')).toBe('waiting');
    expect(classify([claudeUserString(ANCHOR, 0)], 'claude')).toBe('waiting');
  });

  it('detects progress from assistant text, thinking, and tool_use', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeAssistant('on it', 800)], 'claude')).toBe(
      'progress',
    );
    expect(classify([claudeUserText(ANCHOR, 0), claudeThinking(900)], 'claude')).toBe('progress');
    expect(classify([claudeUserText(ANCHOR, 0), claudeToolUse(1000)], 'claude')).toBe('progress');
  });

  it('detects progress from a user tool_result after the anchor', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeToolResult('exit 0', 1500)], 'claude')).toBe(
      'progress',
    );
  });

  it('anchors on a queued_command attachment prompt', () => {
    expect(classify([claudeQueued(ANCHOR, 0)], 'claude')).toBe('waiting');
    expect(classify([claudeQueued(ANCHOR, 0), claudeToolUse(1200)], 'claude')).toBe('progress');
  });

  it('never anchors on arbitrary attachments or assistant-attached quotes', () => {
    const arbitraryAttachment = JSON.stringify({
      type: 'attachment',
      timestamp: at(0),
      attachment: { type: 'something_else', prompt: ANCHOR },
    });
    const userOtherAttachment = JSON.stringify({
      type: 'user',
      timestamp: at(0),
      message: { role: 'user', content: [] },
      attachment: { type: 'something_else', prompt: ANCHOR },
    });
    const assistantAttachedQuote = JSON.stringify({
      type: 'assistant',
      timestamp: at(0),
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      attachment: { type: 'queued_command', prompt: ANCHOR },
    });
    expect(classify([arbitraryAttachment], 'claude')).toBe('unknown');
    expect(
      classify([userOtherAttachment, claudeAssistant('hi', 1000)], 'claude'),
    ).toBe('unseen');
    expect(classify([assistantAttachedQuote], 'claude')).toBe('unseen');
  });

  it('treats assistant rows at or after the anchor timestamp as progress', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeToolUse(0)], 'claude')).toBe('progress');
  });

  it('does not count pre-anchor or pre-window assistant activity', () => {
    expect(
      classify(
        [claudeToolUse(-6000), claudeAssistant('earlier work', -4000), claudeUserText(ANCHOR, 0)],
        'claude',
      ),
    ).toBe('waiting');
    expect(classify([claudeToolUse(-6000)], 'claude')).toBe('unknown');
  });

  it('ignores a refusal that predates the anchor', () => {
    expect(
      classify([claudeAssistant(REFUSAL_TEXT, -3000), claudeUserText(ANCHOR, 0)], 'claude'),
    ).toBe('waiting');
  });

  it('detects refusal only from actual assistant text', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeAssistant(REFUSAL_TEXT, 1000)], 'claude')).toBe(
      'model-refusal',
    );
    expect(
      classify(
        [
          claudeUserText(ANCHOR, 0),
          claudeAssistant('I must decline to comply due to safety policy.', 1000),
        ],
        'claude',
      ),
    ).toBe('model-refusal');
  });

  it('matches the known content-unavailable phrases case insensitively', () => {
    for (const text of [
      "this content can't be shown",
      'THIS CONTENT CANNOT BE SHOWN',
      'Extra Care With Some Cybersecurity Requests',
    ]) {
      expect(
        classify([claudeUserText(ANCHOR, 0), claudeAssistant(text, 1000)], 'claude'),
      ).toBe('model-refusal');
    }
  });

  it('a later user prompt quoting refusal text is not a refusal or progress', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeUserText(REFUSAL_TEXT, 2000)], 'claude')).toBe(
      'waiting',
    );
  });

  it('a tool_result quoting refusal text is progress, not refusal', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeToolResult(REFUSAL_TEXT, 2000)], 'claude')).toBe(
      'progress',
    );
  });

  it('a later successful assistant response supersedes an earlier refusal', () => {
    expect(
      classify(
        [
          claudeUserText(ANCHOR, 0),
          claudeAssistant(REFUSAL_TEXT, 1000),
          claudeAssistant('here are the results you asked for', 3000),
        ],
        'claude',
      ),
    ).toBe('progress');
  });

  it('tool activity alone does not clear a refusal', () => {
    expect(
      classify(
        [
          claudeUserText(ANCHOR, 0),
          claudeAssistant(REFUSAL_TEXT, 1000),
          claudeToolUse(2000),
          claudeToolResult('done', 2500),
        ],
        'claude',
      ),
    ).toBe('model-refusal');
  });

  it('tool_result content never anchors', () => {
    expect(
      classify(
        [claudeToolResult(`found [/msg_id:4242] earlier`, 0), claudeAssistant('hi', 1000)],
        'claude',
      ),
    ).toBe('unseen');
  });

  it('ignores malformed rows, invalid timestamps, and unrelated bookkeeping', () => {
    const badTs = JSON.stringify({
      type: 'user',
      timestamp: 'not-a-date',
      message: { role: 'user', content: ANCHOR },
    });
    const noTs = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'x' } });
    const summary = JSON.stringify({ type: 'summary', timestamp: at(0), summary: 'msg_id:4242]' });
    const system = JSON.stringify({ type: 'system', timestamp: at(0), content: 'msg_id:4242]' });
    expect(classify(['{oops', badTs, noTs, summary, system], 'claude')).toBe('unknown');
    expect(classify([claudeUserText(ANCHOR, 0), system, summary], 'claude')).toBe('waiting');
  });
});

describe('codex engine', () => {
  it('returns unseen for relevant records without an anchor', () => {
    expect(classify([codexUser('hello', 0), codexAssistant('hi', 1000)], 'codex')).toBe('unseen');
  });

  it('returns waiting once anchored, and unknown without relevant records', () => {
    expect(classify([codexUser(ANCHOR, 0)], 'codex')).toBe('waiting');
    expect(classify([codexUserString(ANCHOR, 0)], 'codex')).toBe('waiting');
    expect(classify(['{oops', 'null'], 'codex')).toBe('unknown');
  });

  it('detects progress from tool and reasoning items', () => {
    for (const type of [
      'function_call',
      'custom_tool_call',
      'function_call_output',
      'custom_tool_call_output',
      'reasoning',
    ]) {
      expect(classify([codexUser(ANCHOR, 0), codexItem(type, 1200)], 'codex')).toBe('progress');
    }
  });

  it('detects progress from assistant output_text but not empty text', () => {
    expect(classify([codexUser(ANCHOR, 0), codexAssistant('on it', 1500)], 'codex')).toBe('progress');
    expect(classify([codexUser(ANCHOR, 0), codexAssistant('', 1500)], 'codex')).toBe('waiting');
    expect(classify([codexUser(ANCHOR, 0), codexAssistant('   ', 1500)], 'codex')).toBe('waiting');
  });

  it('detects refusal from assistant text and supersession by later assistant text', () => {
    expect(
      classify(
        [codexUser(ANCHOR, 0), codexAssistant('This content cannot be shown.', 1500)],
        'codex',
      ),
    ).toBe('model-refusal');
    expect(
      classify(
        [
          codexUser(ANCHOR, 0),
          codexAssistant('This content cannot be shown.', 1500),
          codexAssistant('finished; summary below', 4000),
        ],
        'codex',
      ),
    ).toBe('progress');
  });

  it('tool activity alone does not clear a refusal', () => {
    expect(
      classify(
        [
          codexUser(ANCHOR, 0),
          codexAssistant(REFUSAL_TEXT, 1500),
          codexItem('function_call', 2500),
          codexItem('function_call_output', 3000),
        ],
        'codex',
      ),
    ).toBe('model-refusal');
  });

  it('reasoning and tool output quoting refusal text are progress, not refusal', () => {
    expect(
      classify(
        [
          codexUser(ANCHOR, 0),
          codexItem('reasoning', 1200, { summary: [{ type: 'summary_text', text: REFUSAL_TEXT }] }),
          codexItem('function_call_output', 2000, {
            output: 'extra care with some cybersecurity requests',
          }),
        ],
        'codex',
      ),
    ).toBe('progress');
  });

  it('assistant output and tool output never anchor', () => {
    expect(
      classify(
        [codexAssistant(`running [/msg_id:4242] now`, 0), codexUser('hello', 1000)],
        'codex',
      ),
    ).toBe('unseen');
    expect(
      classify(
        [
          codexUser('go', 0),
          codexItem('function_call_output', 1000, { output: 'echo [/msg_id:4242]' }),
        ],
        'codex',
      ),
    ).toBe('unseen');
  });

  it('a user message anchors only via input_text blocks or a plain string', () => {
    const wrongBlock = JSON.stringify({
      type: 'response_item',
      timestamp: at(0),
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'output_text', text: ANCHOR }],
      },
    });
    expect(classify([wrongBlock, codexAssistant('hi', 1000)], 'codex')).toBe('unseen');
  });

  it('ignores unrelated bookkeeping rows', () => {
    const eventMsg = JSON.stringify({
      type: 'event_msg',
      timestamp: at(0),
      payload: { type: 'agent_message', message: 'msg_id:4242]' },
    });
    expect(classify([eventMsg], 'codex')).toBe('unknown');
    expect(classify([codexUser(ANCHOR, 0), eventMsg], 'codex')).toBe('waiting');
  });

  it('ignores rows outside the send window and invalid timestamps', () => {
    expect(
      classify([codexItem('function_call', -6000), codexUser(ANCHOR, 0)], 'codex'),
    ).toBe('waiting');
    const badTs = JSON.stringify({ type: 'response_item', timestamp: 1.5, payload: { type: 'reasoning' } });
    expect(classify([codexUser(ANCHOR, 0), badTs], 'codex')).toBe('waiting');
  });
});

describe('argument validation and id boundaries', () => {
  it('returns unknown for invalid msgId or sentAtMs', () => {
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude', NaN, SENT)).toBe('unknown');
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude', 4.5, SENT)).toBe('unknown');
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude', -1, SENT)).toBe('unknown');
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude', MSG_ID, NaN)).toBe('unknown');
    expect(classify([claudeUserText(ANCHOR, 0)], 'claude', MSG_ID, Infinity)).toBe('unknown');
    expect(
      classifyDeliveryProgress(
        [claudeUserText(ANCHOR, 0)],
        'claude',
        undefined as unknown as number,
        SENT,
      ),
    ).toBe('unknown');
  });

  it('requires the exact msg id with a closing ] or ,', () => {
    const prompt = (text: string) => classify([claudeUserText(text, 0)], 'claude', 42);
    expect(prompt('run [msg_id:42]')).toBe('waiting');
    expect(prompt('run msg_id:42, now')).toBe('waiting');
    expect(prompt('run [msg_id:422]')).toBe('unseen');
    expect(prompt('run [msg_id:4] then [/msg_id:4242]')).toBe('unseen');
    expect(prompt('run [msg_id:424]')).toBe('unseen');
    expect(prompt('run msg_id:42 now')).toBe('unseen');
    expect(prompt('run [msg_id:42x]')).toBe('unseen');
  });

  it('does not treat another engine’s rows as relevant', () => {
    expect(classify([claudeUserText(ANCHOR, 0), claudeAssistant('hi', 1000)], 'codex')).toBe(
      'unknown',
    );
    expect(classify([codexUser(ANCHOR, 0), codexItem('reasoning', 1000)], 'claude')).toBe('unknown');
  });
});
