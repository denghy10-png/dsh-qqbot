import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_LINE,
  MAX_TEXT,
  appendInbound,
  configureInboundJournal,
  inboundJournaler,
  inboundJournalPath,
  resetInboundJournal,
  toJournalEntry,
} from './inbound-journal.ts';

const APP = '1234567890';
const GID = 'BBBB0000000000000000000000000001';
const SENDER = 'AAAA0000000000000000000000000002';
const OTHER = 'AAAA0000000000000000000000000003';

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

let dir = '';
let file = '';

function readLines(): unknown[] {
  try {
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** 最小 ctx：只有 message 被用到 */
function makeCtx(message: Record<string, unknown>): { ctx: never; next: () => Promise<void>; called: boolean } {
  const holder = { called: false };
  const ctx = { message } as never;
  const next = async (): Promise<void> => {
    holder.called = true;
  };
  return { ctx, next, get called() { return holder.called; } };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'journal-'));
  file = join(dir, 'inbound.jsonl');
  configureInboundJournal(file);
});

afterEach(() => {
  resetInboundJournal();
});

describe('toJournalEntry', () => {
  it('群消息：原始字段全部留下，正文不截到 60 字', () => {
    const long = '字'.repeat(200);
    const entry = toJournalEntry(APP, {
      kind: 'group',
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      groupOpenid: GID,
      senderId: SENDER,
      senderName: '测试用户',
      senderIsBot: false,
      content: long,
      messageId: 'm1',
      timestamp: '2026-03-15T02:19:28Z',
      mentions: [{ member_openid: OTHER, member_name: '测试成员甲', is_you: false }],
      attachments: [{}, {}],
      raw: { author: { member_openid: SENDER, username: '测试用户' } },
    }, new Date('2026-03-15T02:19:28Z'));

    expect(entry.text).toHaveLength(200);
    expect(entry.mentions).toEqual([{ openid: OTHER, name: '测试成员甲', isYou: false }]);
    expect(entry.mentionsRaw).toHaveLength(1);
    expect(entry.authorRaw).toEqual({ member_openid: SENDER, username: '测试用户' });
    expect(entry.attachments).toBe(2);
    expect(entry).toMatchObject({
      appId: APP,
      kind: 'group',
      ev: 'GROUP_AT_MESSAGE_CREATE',
      group: GID,
      sender: { openid: SENDER, name: '测试用户', isBot: false },
      msgId: 'm1',
      ts: '2026-03-15T02:19:28Z',
      t: '2026-03-15T02:19:28.000Z',
    });
  });

  it('超长正文按 MAX_TEXT 截断', () => {
    const entry = toJournalEntry(APP, { kind: 'group', senderId: SENDER, content: 'x'.repeat(MAX_TEXT + 500) });
    expect(entry.text).toHaveLength(MAX_TEXT);
  });

  it('私聊消息没有 group / mentionsRaw 就不写这两个键', () => {
    const entry = toJournalEntry(APP, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', senderId: SENDER, content: 'hi' });
    expect(entry).not.toHaveProperty('group');
    expect(entry).not.toHaveProperty('mentionsRaw');
    expect(entry.mentions).toEqual([]);
  });
});

describe('appendInbound', () => {
  it('按行追加，不覆盖', () => {
    expect(appendInbound(toJournalEntry(APP, { kind: 'group', senderId: SENDER, content: 'a' }))).toBe(true);
    expect(appendInbound(toJournalEntry(APP, { kind: 'group', senderId: SENDER, content: 'b' }))).toBe(true);
    const lines = readLines() as Array<{ text: string }>;
    expect(lines.map((l) => l.text)).toEqual(['a', 'b']);
  });

  it('行太长时丢掉 mentionsRaw / authorRaw 并标 truncated', () => {
    const huge = { blob: 'z'.repeat(MAX_LINE + 100) };
    const entry = toJournalEntry(APP, {
      kind: 'group',
      senderId: SENDER,
      content: 'ok',
      mentions: [{ member_openid: OTHER }],
      raw: { author: huge },
    });
    expect(appendInbound(entry)).toBe(true);
    const [line] = readLines() as Array<Record<string, unknown>>;
    expect(line).toMatchObject({ text: 'ok', truncated: true });
    expect(line).not.toHaveProperty('authorRaw');
    expect(line).not.toHaveProperty('mentionsRaw');
  });

  it('写不进去时返回 false，不抛异常（日志不能影响消息流）', () => {
    // 路径指向一个已存在的**文件**下的子路径 → mkdirSync/write 必失败
    writeFileSync(join(dir, 'blocker'), 'x');
    configureInboundJournal(join(dir, 'blocker', 'inbound.jsonl'));
    expect(() => appendInbound(toJournalEntry(APP, { kind: 'group', senderId: SENDER, content: 'a' }))).not.toThrow();
    expect(appendInbound(toJournalEntry(APP, { kind: 'group', senderId: SENDER, content: 'a' }))).toBe(false);
  });
});

describe('inboundJournaler 中间件', () => {
  it('写一行后继续 next()', async () => {
    const mw = inboundJournaler(APP, silentLogger);
    const c = makeCtx({ kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', senderId: SENDER, content: '没 @' });
    await mw(c.ctx, c.next);

    expect(c.called).toBe(true);
    const lines = readLines() as Array<{ ev: string; text: string }>;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ ev: 'GROUP_MESSAGE_CREATE', text: '没 @' });
  });

  it('message 缺失也不影响消息流', async () => {
    const mw = inboundJournaler(APP, silentLogger);
    const c = makeCtx(undefined as unknown as Record<string, unknown>);
    await mw(c.ctx, c.next);
    expect(c.called).toBe(true);
    expect(readLines()).toEqual([]);
  });
});

describe('inboundJournalPath', () => {
  it('默认按本地日期滚动（未配置时）', () => {
    resetInboundJournal();
    const now = new Date(2026, 2, 15, 10, 19, 28); // 本地时间 2026-03-15
    expect(inboundJournalPath(now)).toMatch(/inbound-2026-03-15\.jsonl$/);
  });
});
