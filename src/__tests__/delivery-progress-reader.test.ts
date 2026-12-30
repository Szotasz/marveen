import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDeliveryProgressFiles } from '../web/delivery-progress-reader.js';

const MiB = 1024 * 1024;
const SENT_AT = 1_700_000_000_000;
const WINDOW_START = SENT_AT - 5000;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dp-reader-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function put(name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content, 'utf8');
  return path;
}

const jsonl = (...rows: unknown[]): string =>
  rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';

const claudeAnchor = (id: number, ts: unknown) => ({
  type: 'user',
  timestamp: ts,
  message: { role: 'user', content: [{ type: 'text', text: `do it [msg_id:${id}]` }] },
});
const claudeUserText = (text: string, ts: unknown) => ({
  type: 'user',
  timestamp: ts,
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const claudeAssistant = (content: unknown, ts: unknown) => ({
  type: 'assistant',
  timestamp: ts,
  message: { role: 'assistant', content },
});
const claudeText = (text: string) => [{ type: 'text', text }];

const codexAnchor = (id: number, ts: unknown) => ({
  type: 'response_item',
  timestamp: ts,
  payload: {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `do it [msg_id:${id}]` }],
  },
});
const codexUser = (text: string, ts: unknown) => ({
  type: 'response_item',
  timestamp: ts,
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});
const codexAssistant = (text: string, ts: unknown) => ({
  type: 'response_item',
  timestamp: ts,
  payload: {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  },
});

describe('readDeliveryProgressFiles', () => {
  it('classifies Claude waiting, progress, and refusal', async () => {
    const waiting = await put('waiting.jsonl', jsonl(claudeAnchor(1, SENT_AT)));
    const progress = await put(
      'progress.jsonl',
      jsonl(claudeAnchor(1, SENT_AT), claudeAssistant(claudeText('done'), SENT_AT + 1000)),
    );
    const refusal = await put(
      'refusal.jsonl',
      jsonl(
        claudeAnchor(1, SENT_AT),
        claudeAssistant(claudeText("This content can't be shown"), SENT_AT + 1000),
      ),
    );

    expect(await readDeliveryProgressFiles([waiting], 'claude', 1, SENT_AT)).toEqual({
      progress: 'waiting',
      lastTurnActivityMs: null,
    });
    expect(await readDeliveryProgressFiles([progress], 'claude', 1, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 1000,
    });
    expect(await readDeliveryProgressFiles([refusal], 'claude', 1, SENT_AT)).toEqual({
      progress: 'model-refusal',
      lastTurnActivityMs: SENT_AT + 1000,
    });
  });

  it('classifies Codex waiting, progress, and refusal', async () => {
    const waiting = await put('waiting.jsonl', jsonl(codexAnchor(2, SENT_AT)));
    const progress = await put(
      'progress.jsonl',
      jsonl(codexAnchor(2, SENT_AT), codexAssistant('done', SENT_AT + 1000)),
    );
    const refusal = await put(
      'refusal.jsonl',
      jsonl(
        codexAnchor(2, SENT_AT),
        codexAssistant('This content cannot be shown', SENT_AT + 1000),
      ),
    );

    expect(await readDeliveryProgressFiles([waiting], 'codex', 2, SENT_AT)).toEqual({
      progress: 'waiting',
      lastTurnActivityMs: null,
    });
    expect(await readDeliveryProgressFiles([progress], 'codex', 2, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 1000,
    });
    expect(await readDeliveryProgressFiles([refusal], 'codex', 2, SENT_AT)).toEqual({
      progress: 'model-refusal',
      lastTurnActivityMs: SENT_AT + 1000,
    });
  });

  it('counts tool activity for the activity clock', async () => {
    const claudeTool = await put(
      'claude-tool.jsonl',
      jsonl(
        claudeAnchor(20, SENT_AT),
        claudeAssistant(
          [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }],
          SENT_AT + 10,
        ),
      ),
    );
    expect(await readDeliveryProgressFiles([claudeTool], 'claude', 20, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 10,
    });

    const claudeResult = await put(
      'claude-result.jsonl',
      jsonl(claudeAnchor(20, SENT_AT), {
        type: 'user',
        timestamp: SENT_AT + 20,
        message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
      }),
    );
    expect(await readDeliveryProgressFiles([claudeResult], 'claude', 20, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 20,
    });

    const codexTool = await put(
      'codex-tool.jsonl',
      jsonl(codexAnchor(20, SENT_AT), {
        type: 'response_item',
        timestamp: SENT_AT + 30,
        payload: { type: 'function_call', name: 'f', arguments: '{}', call_id: 'c' },
      }),
    );
    expect(await readDeliveryProgressFiles([codexTool], 'codex', 20, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 30,
    });

    const codexReasoning = await put(
      'codex-reasoning.jsonl',
      jsonl(codexAnchor(20, SENT_AT), {
        type: 'response_item',
        timestamp: SENT_AT + 40,
        payload: { type: 'reasoning', summary: [] },
      }),
    );
    expect(await readDeliveryProgressFiles([codexReasoning], 'codex', 20, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 40,
    });
  });

  it('returns unknown for missing, empty, non-regular, and symlinked files', async () => {
    const missing = join(dir, 'missing.jsonl');
    const empty = await put('empty.jsonl', '');
    const directory = join(dir, 'adir');
    await mkdir(directory);
    const target = await put('target.jsonl', jsonl(claudeAnchor(3, SENT_AT)));
    const link = join(dir, 'link.jsonl');
    await symlink(target, link);

    for (const path of [missing, empty, directory, link]) {
      expect(await readDeliveryProgressFiles([path], 'claude', 3, SENT_AT)).toEqual({
        progress: 'unknown',
        lastTurnActivityMs: null,
      });
    }
  });

  it('returns unknown for an unreadable file', async () => {
    if (process.getuid?.() === 0) return; // root bypasses mode bits
    const path = await put('secret.jsonl', jsonl(claudeAnchor(3, SENT_AT)));
    await chmod(path, 0);
    expect(await readDeliveryProgressFiles([path], 'claude', 3, SENT_AT)).toEqual({
      progress: 'unknown',
      lastTurnActivityMs: null,
    });
  });

  it('never combines an anchor from file A with activity from file B', async () => {
    const anchorOnly = await put('a.jsonl', jsonl(claudeAnchor(4, SENT_AT)));
    const assistantOnly = await put(
      'b.jsonl',
      jsonl(claudeAssistant(claudeText('orphan'), SENT_AT + 1000)),
    );

    for (const paths of [
      [anchorOnly, assistantOnly],
      [assistantOnly, anchorOnly],
    ]) {
      expect(await readDeliveryProgressFiles(paths, 'claude', 4, SENT_AT)).toEqual({
        progress: 'waiting',
        lastTurnActivityMs: null,
      });
    }
  });

  it('takes the activity clock from the selected file only', async () => {
    const selected = await put(
      'selected.jsonl',
      jsonl(
        claudeAssistant(claudeText('old'), 1000),
        claudeAnchor(5, SENT_AT),
        claudeUserText('later user text', SENT_AT + 4000),
      ),
    );
    const other = await put(
      'other.jsonl',
      jsonl(claudeAssistant(claudeText('newer'), SENT_AT + 9000)),
    );

    for (const paths of [
      [selected, other],
      [other, selected],
    ]) {
      expect(await readDeliveryProgressFiles(paths, 'claude', 5, SENT_AT)).toEqual({
        progress: 'waiting',
        lastTurnActivityMs: 1000,
      });
    }
  });

  it('ignores bookkeeping and user rows for the activity clock', async () => {
    const path = await put(
      'bookkeeping.jsonl',
      jsonl(
        claudeAssistant(claudeText('old'), 1000),
        claudeAnchor(6, SENT_AT),
        {
          type: 'attachment',
          timestamp: SENT_AT + 1000,
          attachment: { type: 'queued_command', prompt: 'unrelated' },
        },
        { type: 'summary', summary: 'summary', timestamp: SENT_AT + 2000 },
        { type: 'system', timestamp: SENT_AT + 3000 },
        claudeUserText('later', SENT_AT + 4000),
        claudeAssistant(claudeText('bad clock'), 'not-a-date'),
      ),
    );

    expect(await readDeliveryProgressFiles([path], 'claude', 6, SENT_AT)).toEqual({
      progress: 'waiting',
      lastTurnActivityMs: 1000,
    });

    const codexPath = await put(
      'codex-bookkeeping.jsonl',
      jsonl(
        codexAssistant('old', 1000),
        codexAnchor(6, SENT_AT),
        codexUser('later', SENT_AT + 1000),
        { type: 'session_meta', timestamp: SENT_AT + 2000 },
        { type: 'event_msg', timestamp: SENT_AT + 3000 },
      ),
    );
    expect(await readDeliveryProgressFiles([codexPath], 'codex', 6, SENT_AT)).toEqual({
      progress: 'waiting',
      lastTurnActivityMs: 1000,
    });
  });

  it('accepts ISO timestamps and does not gate future activity', async () => {
    const isoAnchor = new Date(SENT_AT).toISOString();
    const future = SENT_AT + 999_999_999;
    const path = await put(
      'iso.jsonl',
      jsonl(
        claudeAnchor(7, isoAnchor),
        claudeAssistant(claudeText('later'), new Date(future).toISOString()),
      ),
    );
    expect(await readDeliveryProgressFiles([path], 'claude', 7, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: future,
    });
  });

  it('deduplicates before applying the eight-file cap', async () => {
    const empty = await put('empty.jsonl', '');
    const progress = await put(
      'progress.jsonl',
      jsonl(claudeAnchor(8, SENT_AT), claudeAssistant(claudeText('done'), SENT_AT + 1)),
    );

    // Without dedup the first eight entries are all the empty file.
    const deduped = await readDeliveryProgressFiles(
      [empty, empty, empty, empty, empty, empty, empty, empty, progress],
      'claude',
      8,
      SENT_AT,
    );
    expect(deduped.progress).toBe('progress');

    const others = await Promise.all(
      Array.from({ length: 8 }, (_, i) => put(`empty-${i}.jsonl`, '')),
    );
    const capped = await readDeliveryProgressFiles(
      [...others, progress],
      'claude',
      8,
      SENT_AT,
    );
    expect(capped).toEqual({ progress: 'unknown', lastTurnActivityMs: null });
  });

  it('grows past 256KiB to cover the whole file', async () => {
    const path = await put(
      'large.jsonl',
      jsonl(
        claudeAnchor(9, SENT_AT),
        claudeAssistant(claudeText('done'), SENT_AT + 1000),
        'x'.repeat(300 * 1024),
      ).trimEnd(),
    );
    expect(await readDeliveryProgressFiles([path], 'claude', 9, SENT_AT)).toEqual({
      progress: 'progress',
      lastTurnActivityMs: SENT_AT + 1000,
    });
  });

  it('stops growing once an exact anchor is in the tail', async () => {
    const prefix = jsonl(
      claudeAnchor(10, SENT_AT - 4000),
      claudeAssistant(claudeText('early'), SENT_AT - 3000),
    );
    const lateAnchorLine = JSON.stringify(claudeAnchor(10, SENT_AT)) + '\n';
    // Align the later anchor exactly at the 256KiB tail boundary. It is a
    // complete line there, so it must be seen; the early activity must not be
    // pulled in by reading more of the file.
    const padding = 'x'.repeat(256 * 1024 - Buffer.byteLength(lateAnchorLine));
    const path = await put('stop.jsonl', prefix + lateAnchorLine + padding);
    expect(await readDeliveryProgressFiles([path], 'claude', 10, SENT_AT)).toEqual({
      progress: 'waiting',
      lastTurnActivityMs: null,
    });
  });

  it('does not treat a truncated first line as an anchor at the ceiling', async () => {
    const id = 11;
    const forged = JSON.stringify(claudeAnchor(id, SENT_AT));
    const assistant = JSON.stringify(
      claudeAssistant(claudeText('recent'), SENT_AT + 1000),
    );
    const suffixLen = 16 * MiB - Buffer.byteLength(forged) - Buffer.byteLength(assistant) - 3;
    const prefix = 'x'.repeat(1024);
    const content =
      prefix + forged + '\n' + 'y'.repeat(suffixLen) + '\n' + assistant + '\n';
    const path = await put('truncated.jsonl', content);

    expect(await readDeliveryProgressFiles([path], 'claude', id, SENT_AT)).toEqual({
      progress: 'unknown',
      lastTurnActivityMs: SENT_AT + 1000,
    });
  });

  it('trusts a capped tail that reaches back across the send window', async () => {
    const path = await put(
      'covered.jsonl',
      'x'.repeat(17 * MiB) +
        '\n' +
        jsonl(
          claudeAssistant(claudeText('old'), WINDOW_START),
          claudeAssistant(claudeText('recent'), SENT_AT + 1000),
        ),
    );
    expect(await readDeliveryProgressFiles([path], 'claude', 12, SENT_AT)).toEqual({
      progress: 'unseen',
      lastTurnActivityMs: SENT_AT + 1000,
    });
  });
});