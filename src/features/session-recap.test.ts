import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanPreview,
  cutPreview,
  readLastExchange,
  renderRecap,
  RECAP_ANSWER_LIMIT,
  RECAP_QUESTION_LIMIT,
} from './session-recap.ts';

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), 'session-recap-'));
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

interface Turn {
  turn?: number;
  seq?: number;
  prompt?: unknown;
  response?: unknown;
}

function writeTurns(sessionId: string, turns: Turn[]): void {
  const body = { version: 7, record: { rows: { turnOutline: { val: { turns, draft: null } } } } };
  writeFileSync(join(cacheDir, `${sessionId}.json`), JSON.stringify(body), 'utf8');
}

describe('readLastExchange', () => {
  it('取最后一轮的问答', () => {
    writeTurns('session-a', [
      { prompt: '第一问', response: '第一答' },
      { prompt: '第二问', response: '第二答' },
    ]);
    expect(readLastExchange('session-a', cacheDir)).toEqual({ question: '第二问', answer: '第二答' });
  });

  it('最后一轮还没回答时，回退到最近一次完整问答', () => {
    writeTurns('session-a', [
      { prompt: '第一问', response: '第一答' },
      { prompt: '第二问', response: '' },
    ]);
    expect(readLastExchange('session-a', cacheDir)).toEqual({ question: '第一问', answer: '第一答' });
  });

  it('从头到尾都没答过时，只回提问', () => {
    writeTurns('session-a', [{ prompt: '唯一的问', response: '' }]);
    const ex = readLastExchange('session-a', cacheDir);
    expect(ex).toEqual({ question: '唯一的问', answer: '' });
    expect(renderRecap(ex)).toContain('（这一轮还没有回答）');
  });

  it('没有任何 turn / 文件不存在 / JSON 坏掉 → undefined（摘要只是加分项，不能因此报错）', () => {
    writeTurns('session-empty', []);
    expect(readLastExchange('session-empty', cacheDir)).toBeUndefined();
    expect(readLastExchange('session-absent', cacheDir)).toBeUndefined();
    writeFileSync(join(cacheDir, 'session-broken.json'), '{not json', 'utf8');
    expect(readLastExchange('session-broken', cacheDir)).toBeUndefined();
  });
});

describe('cleanPreview', () => {
  it('去掉 Markdown 噪音，压成一句话', () => {
    const raw = '## 标题\n\n- **要点**：见 `config.ts`\n\n| a | b |\n|---|---|\n\n[链接](http://x) 完';
    const out = cleanPreview(raw);
    expect(out).not.toContain('#');
    expect(out).not.toContain('*');
    expect(out).not.toContain('|');
    expect(out).not.toContain('\n');
    expect(out).toContain('链接');
    expect(out).toContain('config.ts');
  });

  it('代码块整块丢掉，避免预览变成一片代码', () => {
    expect(cleanPreview('看这里 ```js\nconst a = 1\n``` 就够了')).toBe('看这里 就够了');
  });

  it('非字符串输入返回空串', () => {
    expect(cleanPreview(undefined)).toBe('');
    expect(cleanPreview(42)).toBe('');
  });
});

describe('cutPreview', () => {
  it('按字符截断并补省略号（中文不会被切坏）', () => {
    expect(cutPreview('一二三四五六', 3)).toBe('一二三…');
    expect(cutPreview('一二三', 3)).toBe('一二三');
  });
});

describe('renderRecap', () => {
  it('问 40 字、答 80 字封顶', () => {
    const q = '问'.repeat(60);
    const a = '答'.repeat(200);
    const text = renderRecap({ question: q, answer: a });
    const [lineQ, lineA] = text.split('\n');
    expect(lineQ).toBe(`上次问：${'问'.repeat(RECAP_QUESTION_LIMIT)}…`);
    expect(lineA).toBe(`上次答：${'答'.repeat(RECAP_ANSWER_LIMIT)}…`);
  });

  it('没有内容时返回空串（调用方据此不插这一块）', () => {
    expect(renderRecap(undefined)).toBe('');
    expect(renderRecap({ question: '', answer: '' })).toBe('');
  });

  it('只有答案时只说答案', () => {
    expect(renderRecap({ question: '', answer: '只答' })).toBe('上次答：只答');
  });
});
