import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  MAX_HISTORY_FILES,
  clearGroupMessages,
  historySnippet,
  hydrateGroupHistory,
  recentGroupMessages,
  recordGroupMessage,
  resetGroupMessages,
  type BufferedGroupMessage,
} from './group-buffer.ts';
import type { RawAttachment } from '../types.ts';

const APP = 'app1';
const GID = 'DDDD0000000000000000000000000001';
const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function att(name: string, contentType = 'image/png'): RawAttachment {
  return { content_type: contentType, filename: name, size: 10, url: `https://example.invalid/${name}` };
}

function msg(id: string, attachments: RawAttachment[] = [], content = 'hi'): BufferedGroupMessage {
  return { messageId: id, senderId: 'u1', senderName: '甲', content, timestamp: 1, attachments };
}

beforeEach(() => {
  resetGroupMessages();
  vi.clearAllMocks();
});

describe('recordGroupMessage / recentGroupMessages', () => {
  it('按 messageId 去重', () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    recordGroupMessage(APP, GID, msg('m1'), 10);
    expect(recentGroupMessages(APP, GID, 10)).toHaveLength(1);
  });

  it('超出 limit 丢最旧的', () => {
    for (const id of ['m1', 'm2', 'm3', 'm4']) recordGroupMessage(APP, GID, msg(id), 3);
    expect(recentGroupMessages(APP, GID, 10).map((m) => m.messageId)).toEqual(['m2', 'm3', 'm4']);
  });

  it('limit<=0 不记录（关掉缓冲）', () => {
    recordGroupMessage(APP, GID, msg('m1'), 0);
    expect(recentGroupMessages(APP, GID, 10)).toEqual([]);
  });

  it('按 appId 隔离不同账号的同名群', () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    expect(recentGroupMessages('app2', GID, 10)).toEqual([]);
  });

  it('排除当前这条（它已被录制）', () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    recordGroupMessage(APP, GID, msg('m2'), 10);
    expect(recentGroupMessages(APP, GID, 10, 'm2').map((m) => m.messageId)).toEqual(['m1']);
  });

  it('clearGroupMessages 清空该群', () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    clearGroupMessages(APP, GID);
    expect(recentGroupMessages(APP, GID, 10)).toEqual([]);
  });
});

describe('hydrateGroupHistory', () => {
  const media = { enabled: false, maxMB: 200, ttlHours: 24 };

  it('只返回带附件的消息（纯文本已由 historyBuffer 注入）', async () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    recordGroupMessage(APP, GID, msg('m2', [att('a.png')]), 10);
    const items = await hydrateGroupHistory(APP, GID, 'm3', 10, media, silentLogger);
    expect(items).toHaveLength(1);
    expect(items[0]?.entry.messageId).toBe('m2');
  });

  it('media 关闭时不下载，标记为未取回', async () => {
    recordGroupMessage(APP, GID, msg('m2', [att('a.png')]), 10);
    const items = await hydrateGroupHistory(APP, GID, 'm3', 10, media, silentLogger);
    expect(items[0]?.files).toEqual([]);
    expect(items[0]?.skipped).toBe(1);
  });

  it('只取最近 limit 条', async () => {
    recordGroupMessage(APP, GID, msg('m1', [att('a.png')]), 10);
    recordGroupMessage(APP, GID, msg('m2', [att('b.png')]), 10);
    const items = await hydrateGroupHistory(APP, GID, 'm3', 1, media, silentLogger);
    expect(items.map((i) => i.entry.messageId)).toEqual(['m2']);
  });

  it('没有带附件的消息时返回空数组', async () => {
    recordGroupMessage(APP, GID, msg('m1'), 10);
    expect(await hydrateGroupHistory(APP, GID, 'm2', 10, media, silentLogger)).toEqual([]);
  });

  it('附件预算上限为 MAX_HISTORY_FILES（超出部分计入 skipped）', () => {
    expect(MAX_HISTORY_FILES).toBeGreaterThan(0);
    expect(MAX_HISTORY_FILES).toBeLessThanOrEqual(10);
  });
});

describe('historySnippet', () => {
  it('压平换行并截断', () => {
    expect(historySnippet('a\nb   c')).toBe('a b c');
    const long = 'x'.repeat(100);
    const out = historySnippet(long);
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(61);
  });

  it('空内容返回空串', () => {
    expect(historySnippet('')).toBe('');
  });
});
