/**
 * 接管后的「上次停在哪」摘要 —— 上次问 + 上次答的开头。
 *
 * 为什么要它：`/attach` 接管一条几条消息之前的会话后，用户往往要重新读半天才知道
 * 上次聊到哪。claude 网关的做法（`qqgw/gateway.py:1484 _progress`）就是在接管回执里
 * 附上「上次问：…（40 字）／上次答：…（60 字）」，照做即可让接续顺滑。
 *
 * 数据来源：宿主投影缓存的 `rows.turnOutline.val.turns[]`，每项形如
 * `{ turn, seq, prompt, response }`。宿主已经把 prompt 截到 50 字、response 截到 120 字，
 * 正好够做预览，不需要去解会话日志（那是多帧 zstd，自己解析既慢又易随版本失效）。
 *
 * 读不到就返回 undefined —— 摘要只是锦上添花，不能因为它让接管失败。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROJ_CACHE_DIR } from './attach-picker.ts';

export interface LastExchange {
  question: string;
  answer: string;
}

interface CachedTurn {
  prompt?: unknown;
  response?: unknown;
}

/** 摘要里的默认截断长度（对齐 claude 网关的 40/60，答稍微多给一点） */
export const RECAP_QUESTION_LIMIT = 40;
export const RECAP_ANSWER_LIMIT = 80;

/** 清掉 Markdown 噪音并压掉换行，让预览是「一句话」而不是半张表 */
export function cleanPreview(input: unknown): string {
  if (typeof input !== 'string') return '';
  let s = input;
  s = s.replace(/```[\s\S]*?```/g, ' '); // 代码块整块丢掉
  s = s.replace(/[`*~]/g, ''); // 行内 code / 粗斜体标记
  s = s.replace(/\|/g, ' '); // 表格竖线
  s = s.replace(/^\s*[>#-]+\s*/gm, ''); // 引用、标题、列表前缀
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接只留文字
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 截断预览：超长补省略号，按字符（不是字节）截，中文不会被切坏 */
export function cutPreview(text: string, limit: number): string {
  const s = text.trim();
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}…`;
}

/**
 * 最近一次**完整**问答（有问有答）。
 *
 * - 最后一轮只有提问（正在跑 / 中途停）：优先往前找最近一次完整问答；
 *   找不到完整问答时只回提问，答案留空。
 * - 缓存缺失、格式变化、文件读不到：返回 undefined，由调用方降级。
 */
export function readLastExchange(sessionId: string, cacheDir: string = PROJ_CACHE_DIR): LastExchange | undefined {
  let turns: CachedTurn[];
  try {
    const raw = readFileSync(resolve(cacheDir, `${sessionId}.json`), 'utf8');
    const doc = JSON.parse(raw) as { record?: { rows?: Record<string, { val?: unknown }> } };
    const outline = doc.record?.rows?.turnOutline?.val as { turns?: unknown } | undefined;
    if (!outline || !Array.isArray(outline.turns)) return undefined;
    turns = outline.turns as CachedTurn[];
  } catch {
    return undefined;
  }
  if (turns.length === 0) return undefined;

  const at = (i: number): LastExchange => ({
    question: cleanPreview(turns[i]?.prompt),
    answer: cleanPreview(turns[i]?.response),
  });

  const last = at(turns.length - 1);
  if (last.question && last.answer) return last;
  for (let i = turns.length - 2; i >= 0; i--) {
    const ex = at(i);
    if (ex.question && ex.answer) return ex;
  }
  if (last.question || last.answer) return last;
  return undefined;
}

export interface RenderRecapOptions {
  questionLimit?: number;
  answerLimit?: number;
}

/** 渲染摘要正文；没有可说的返回空串（调用方据此决定不插这一块） */
export function renderRecap(exchange: LastExchange | undefined, options: RenderRecapOptions = {}): string {
  if (!exchange) return '';
  const q = cutPreview(exchange.question, options.questionLimit ?? RECAP_QUESTION_LIMIT);
  const a = cutPreview(exchange.answer, options.answerLimit ?? RECAP_ANSWER_LIMIT);
  if (q && a) return `上次问：${q}\n上次答：${a}`;
  if (q) return `上次问：${q}\n（这一轮还没有回答）`;
  if (a) return `上次答：${a}`;
  return '';
}
