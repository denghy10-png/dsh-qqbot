import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTACH_BUTTONS_PER_ROW,
  buildAttachKeyboard,
  buildAttachList,
  formatSize,
  formatStamp,
  renderAttachText,
  type AttachList,
} from './attach-picker.ts';
import { decodeButtonData } from './button-utils.ts';
import type { AttachSessionInfo } from '../session/session-manager.ts';

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), 'attach-picker-'));
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

/** 写一份宿主投影缓存（只写用到的两行） */
function writeProjCache(sessionId: string, meta: { title?: string; blank?: boolean; lastPromptAt?: number }): void {
  const body = {
    version: 7,
    record: {
      rows: {
        ...(meta.title !== undefined ? { title: { val: meta.title } } : {}),
        ...(meta.blank !== undefined || meta.lastPromptAt !== undefined
          ? { sessionListMetadata: { val: { blank: meta.blank, lastPromptAt: meta.lastPromptAt } } }
          : {}),
      },
    },
  };
  writeFileSync(join(cacheDir, `${sessionId}.json`), JSON.stringify(body), 'utf8');
}

function info(sessionId: string, cwd: string, overrides: Partial<AttachSessionInfo> = {}): AttachSessionInfo {
  return { sessionId, cwd, createdAt: 1000, sizeBytes: 2048, mtime: 2000, ...overrides };
}

describe('buildAttachList — 项目标签消歧', () => {
  it('不同父目录下的同名叶子目录升级成 父/子', () => {
    const list = buildAttachList(
      [info('session-a', 'D:/work/alpha/proj'), info('session-b', 'D:/work/beta/proj')],
      { cacheDir, now: 10_000 },
    );
    expect(list.candidates.map((c) => c.projectLabel)).toEqual(['alpha/proj', 'beta/proj']);
  });

  it('同一目录下的多条会话不触发消歧（避免早期版本的假阳性）', () => {
    const list = buildAttachList(
      [info('session-a', 'D:/work/alpha/proj'), info('session-b', 'D:/work/alpha/proj')],
      { cacheDir, now: 10_000 },
    );
    expect(list.candidates.every((c) => c.projectLabel === 'proj')).toBe(true);
  });
});

describe('buildAttachList — 空会话过滤', () => {
  it('跳过投影缓存标记为 blank 的会话', () => {
    writeProjCache('session-blank', { blank: true });
    writeProjCache('session-live', { title: '有内容的会话' });
    const list = buildAttachList(
      [info('session-blank', 'D:/p/a'), info('session-live', 'D:/p/a')],
      { cacheDir, now: 10_000 },
    );
    expect(list.candidates.map((c) => c.sessionId)).toEqual(['session-live']);
    expect(list.candidates[0]?.title).toBe('有内容的会话');
  });

  it('全是空会话时退回显示全部（「有列表」比「空白」更可解释）', () => {
    writeProjCache('session-blank', { blank: true });
    const list = buildAttachList([info('session-blank', 'D:/p/a')], { cacheDir, now: 10_000 });
    expect(list.candidates).toHaveLength(1);
  });
});

describe('buildAttachList — 截断与重名', () => {
  it('超过 limit 时截断并报告 total/truncated', () => {
    const infos = Array.from({ length: 15 }, (_, i) => info(`session-${i}`, 'D:/p/a', { mtime: i }));
    const list = buildAttachList(infos, { cacheDir, now: 10_000 });
    expect(list.candidates).toHaveLength(12);
    expect(list.total).toBe(15);
    expect(list.truncated).toBe(3);
    expect(list.candidates.map((c) => c.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('limit 向下取整到整行，避免最后一行按钮被拉宽（用户 2026-11-25 实测）', () => {
    const infos = Array.from({ length: 20 }, (_, i) => info(`session-${i}`, 'D:/p/a', { mtime: i }));
    // 9 → 8（2 行）、10 → 8、13 → 12（3 行）
    expect(buildAttachList(infos, { cacheDir, limit: 9, now: 10_000 }).candidates).toHaveLength(8);
    expect(buildAttachList(infos, { cacheDir, limit: 10, now: 10_000 }).candidates).toHaveLength(8);
    expect(buildAttachList(infos, { cacheDir, limit: 13, now: 10_000 }).candidates).toHaveLength(12);
  });

  it('同项目同标题的重名会话补时间戳以区分', () => {
    const now = new Date(2026, 0, 2, 12, 0, 0).getTime();
    writeProjCache('session-a', { title: '同名', lastPromptAt: new Date(2026, 0, 1, 8, 30).getTime() });
    writeProjCache('session-b', { title: '同名', lastPromptAt: new Date(2026, 0, 1, 9, 45).getTime() });
    const list = buildAttachList(
      [info('session-a', 'D:/p/a'), info('session-b', 'D:/p/a')],
      { cacheDir, now },
    );
    // 排序按最后提问时间倒序：09:45 的在前
    expect(list.candidates[0]?.title).toBe('同名（01-01 09:45）');
    expect(list.candidates[1]?.title).toBe('同名（01-01 08:30）');
  });

  it('读不到投影缓存时降级成「未命名 · 时间」，不抛错', () => {
    const list = buildAttachList([info('session-x', 'D:/p/a')], { cacheDir, now: 10_000 });
    expect(list.candidates[0]?.title).toContain('未命名');
  });
});

describe('buildAttachKeyboard — 纯序号按钮', () => {
  it('label 只显示序号，data 带完整 sessionId；行内按钮数按总数选（6 → 3+3）', () => {
    const infos = Array.from({ length: 6 }, (_, i) => info(`session-${i}`, 'D:/p/a'));
    const list = buildAttachList(infos, { cacheDir, now: 10_000 });
    const keyboard = buildAttachKeyboard(list);
    expect(keyboard).toBeDefined();
    const rows = keyboard?.content.rows ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.buttons).toHaveLength(3);
    expect(rows[1]?.buttons).toHaveLength(3);

    const first = rows[0]?.buttons[0];
    expect(first?.render_data.label).toBe('1');
    expect(first?.action.click_limit).toBe(1);
    const decoded = decodeButtonData(first?.action.data ?? '');
    expect(decoded).toEqual({ t: 'attach', s: 'session-0' });

    const last = rows[1]?.buttons[2];
    expect(last?.render_data.label).toBe('6');
    expect(decodeButtonData(last?.action.data ?? '')).toEqual({ t: 'attach', s: 'session-5' });
  });

  it('每行按钮数一致：9 → 3+3+3，10 → 5+5，12 → 4+4+4', () => {
    const shape = (n: number): number[] => {
      const infos = Array.from({ length: n }, (_, i) => info(`session-${i}`, 'D:/p/a'));
      const kb = buildAttachKeyboard(buildAttachList(infos, { cacheDir, now: 10_000 }));
      return (kb?.content.rows ?? []).map((r) => r.buttons.length);
    };
    expect(shape(9)).toEqual([3, 3, 3]);
    expect(shape(10)).toEqual([5, 5]);
    expect(shape(12)).toEqual([4, 4, 4]);
  });

  it('11 条（素数）收成 10 条，宁可少显示一条也不留残行', () => {
    const infos = Array.from({ length: 11 }, (_, i) => info(`session-${i}`, 'D:/p/a'));
    const list = buildAttachList(infos, { cacheDir, now: 10_000 });
    expect(list.candidates).toHaveLength(10);
    expect(list.truncated).toBe(1);
    const rows = buildAttachKeyboard(list)?.content.rows ?? [];
    expect(rows.map((r) => r.buttons.length)).toEqual([5, 5]);
  });

  it('候选为空时返回 undefined（调用方降级纯文本）', () => {
    const empty: AttachList = { candidates: [], total: 0, truncated: 0 };
    expect(buildAttachKeyboard(empty)).toBeUndefined();
  });
});

describe('renderAttachText', () => {
  it('正文按「序号 [项目] 标题」排列，当前会话打 ▶', () => {
    writeProjCache('session-a', { title: '修 bug' });
    const list = buildAttachList([info('session-a', 'D:/p/alpha')], {
      cacheDir,
      now: 10_000,
      currentSessionId: 'session-a',
    });
    const text = renderAttachText(list, { hint: '🔗 换一条会话接管：' });
    expect(text).toContain('🔗 换一条会话接管：');
    expect(text).toContain('▶ 1. [alpha] 修 bug');
    expect(text).toContain('/attach 3');
  });

  it('非当前会话不带 ▶', () => {
    writeProjCache('session-a', { title: '修 bug' });
    const list = buildAttachList([info('session-a', 'D:/p/alpha')], { cacheDir, now: 10_000 });
    expect(renderAttachText(list)).toContain('1. [alpha] 修 bug');
  });

  it('空列表给出可执行的下一步，而不是空白', () => {
    const text = renderAttachText({ candidates: [], total: 0, truncated: 0 }, { projectHint: '只列 D:/p 下的会话' });
    expect(text).toContain('没有找到可接管的会话');
    expect(text).toContain('只列 D:/p 下的会话');
  });

  it('截断时说明共多少条', () => {
    const infos = Array.from({ length: 15 }, (_, i) => info(`session-${i}`, 'D:/p/a'));
    const list = buildAttachList(infos, { cacheDir, now: 10_000 });
    expect(renderAttachText(list)).toContain('共 15 条，显示最近 12 条');
  });

  it('按最后提问时间倒序，与入参顺序无关（宿主 list() 顺序不作依赖）', () => {
    writeProjCache('session-old', { title: '旧', lastPromptAt: 1_000 });
    writeProjCache('session-new', { title: '新', lastPromptAt: 9_000 });
    const list = buildAttachList([info('session-old', 'D:/p/x'), info('session-new', 'D:/p/x')], {
      cacheDir,
      now: 10_000,
    });
    expect(list.candidates.map((c) => c.title)).toEqual(['新', '旧']);
    expect(list.candidates.map((c) => c.index)).toEqual([1, 2]);
  });
});

describe('formatStamp / formatSize', () => {
  it('当天只显示时分，跨天补月-日', () => {
    const now = new Date(2026, 0, 2, 15, 0).getTime();
    expect(formatStamp(new Date(2026, 0, 2, 9, 5).getTime(), now)).toBe('09:05');
    expect(formatStamp(new Date(2026, 0, 1, 9, 5).getTime(), now)).toBe('01-01 09:05');
    expect(formatStamp(0, now)).toBe('—');
  });

  it('体积自适应单位', () => {
    expect(formatSize(512)).toBe('512B');
    expect(formatSize(2048)).toBe('2KB');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0MB');
    expect(formatSize(0)).toBe('—');
  });
});

describe('decodeButtonData — attach 判别字段', () => {
  it('接受 attach 按钮', () => {
    expect(decodeButtonData(JSON.stringify({ t: 'attach', s: 'session-abc' }))).toEqual({
      t: 'attach',
      s: 'session-abc',
    });
  });

  it('缺少 sessionId 的 attach 按钮视为非法（防止点了没反应）', () => {
    expect(decodeButtonData(JSON.stringify({ t: 'attach' }))).toBeUndefined();
    expect(decodeButtonData(JSON.stringify({ t: 'attach', s: '' }))).toBeUndefined();
  });

  it('未知 t / 非 JSON 一律返回 undefined', () => {
    expect(decodeButtonData(JSON.stringify({ t: 'unknown' }))).toBeUndefined();
    expect(decodeButtonData('not-json')).toBeUndefined();
  });
});
