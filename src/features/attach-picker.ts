/**
 * /attach 选择器 — 把宿主会话清单渲染成「项目消歧 + 编号正文 + 纯序号键盘」。
 *
 * 三层职责分离，便于单测：
 * - `readProjMeta`：尽力而为读宿主投影缓存（标题 / 空会话 / 最后活跃时间）。
 *   宿主内部格式（`version: 7`），读不到就降级成「cwd + 时间」，绝不因此报错。
 * - `buildAttachList`：消歧与截断。**绑定层面不存在歧义**（sessionId 全局唯一），
 *   歧义只发生在显示层，所以消歧只改标签、不改数据。
 * - `renderAttachText` / `buildAttachKeyboard`：纯字符串与纯 JSON，可直接断言。
 *
 * 按钮的 `button_data` 里放**完整 sessionId**，不放序号：列表随时会因新会话而
 * 漂移，序号只用于正文展示与文本兜底（`/attach 3`），按钮点击永远打到同一条会话。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { encodeButtonData } from './button-utils.ts';
import type { AttachSessionInfo } from '../session/session-manager.ts';

/** 宿主投影缓存目录（GUI 的会话列表也用这份，标题最完整的免费来源） */
export const PROJ_CACHE_DIR = resolve(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');

/** 每行几个序号按钮（单行多列，省屏幕；QQ 端行数上限不明确，少放几行更稳） */
export const ATTACH_BUTTONS_PER_ROW = 4;

/**
 * 默认最多列多少条（3 行按钮）。
 *
 * 必须是 `ATTACH_BUTTONS_PER_ROW` 的整数倍：QQ 的行内按钮是等分拉伸的，
 * 最后一行只有 1 个按钮时它会被拉成整行宽（实测：10 条 → 4+4+1，
 * 那个「9」宽得像整条气泡）。不留残行就不会出现宽度不齐。
 */
export const DEFAULT_ATTACH_LIMIT = 12;

export interface AttachCandidate extends AttachSessionInfo {
  /** 1-based 序号，仅用于正文与文本兜底 */
  index: number;
  /** 消歧后的项目标签 */
  projectLabel: string;
  /** 会话标题（读不到时为空串） */
  title: string;
  /** 是否就是当前已绑定的那条 */
  isCurrent: boolean;
}

export interface AttachList {
  candidates: AttachCandidate[];
  /** 过滤后、截断前的总条数 */
  total: number;
  /** 被截掉的条数 */
  truncated: number;
}

interface ProjMeta {
  title?: string;
  blank?: boolean;
  lastPromptAt?: number;
}

/** 读宿主投影缓存里的标题元数据；任何异常都降级为 undefined */
export function readProjMeta(sessionId: string, cacheDir: string = PROJ_CACHE_DIR): ProjMeta | undefined {
  try {
    const raw = readFileSync(resolve(cacheDir, `${sessionId}.json`), 'utf8');
    const doc = JSON.parse(raw) as { record?: { rows?: Record<string, { val?: unknown }> } };
    const rows = doc.record?.rows;
    if (!rows) return undefined;
    const titleRow = rows.title?.val;
    const metaRow = rows.sessionListMetadata?.val;
    const meta = (metaRow ?? {}) as { blank?: unknown; lastPromptAt?: unknown };
    return {
      title: typeof titleRow === 'string' && titleRow.trim() ? titleRow.trim() : undefined,
      blank: meta.blank === true,
      lastPromptAt: typeof meta.lastPromptAt === 'number' ? meta.lastPromptAt : undefined,
    };
  } catch {
    return undefined;
  }
}

function leafOf(cwd: string): string {
  const abs = resolve(cwd);
  return basename(abs) || abs;
}

/**
 * 项目标签消歧：只有当**不同 cwd** 共用同一个叶子目录名时才升级成 `父/子`。
 * 同一目录下的多条会话不算冲突（这是早期版本踩过的假阳性）。
 */
function buildProjectLabels(infos: readonly AttachSessionInfo[]): Map<string, string> {
  const leafToCwds = new Map<string, Set<string>>();
  for (const info of infos) {
    const leaf = leafOf(info.cwd);
    const key = leaf.toLowerCase();
    const set = leafToCwds.get(key) ?? new Set<string>();
    set.add(resolve(info.cwd).toLowerCase());
    leafToCwds.set(key, set);
  }

  const labels = new Map<string, string>();
  for (const info of infos) {
    const abs = resolve(info.cwd);
    const leaf = leafOf(abs);
    const collides = (leafToCwds.get(leaf.toLowerCase())?.size ?? 0) > 1;
    labels.set(info.sessionId, collides ? `${basename(dirname(abs))}/${leaf}` : leaf);
  }
  return labels;
}

/** 会话标题（投影缓存优先），与项目标签一起参与重名判定 */
function resolveTitle(info: AttachSessionInfo, meta: ProjMeta | undefined, now: number): string {
  if (meta?.title) return meta.title;
  const stamp = meta?.lastPromptAt ?? (info.mtime || info.createdAt || now);
  return `未命名 · ${formatStamp(stamp)}`;
}

/** 时间戳渲染：今天只显示 HH:MM，跨天补月-日 */
export function formatStamp(ms: number, now: number = Date.now()): string {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number): string => String(n).padStart(2, '0');
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameDay ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/** 体积渲染（1 位小数，单位自适应） */
export function formatSize(bytes: number): string {
  if (!bytes || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 行内按钮数的候选宽度，按优先级尝试（4 = 默认，一行 4 个最省屏） */
const GRID_WIDTHS = [4, 5, 3] as const;

/** `count` 能否铺成全是等宽整行（QQ 端行内按钮等分拉伸，残行会被拉宽） */
function isGridFriendly(count: number): boolean {
  if (count < 3) return true; // 一行也铺不下整行，只能接受
  return GRID_WIDTHS.some((w) => count % w === 0);
}

/**
 * 把可见条数收到最近的「能铺满整行」的值（最多少 2 条）。
 *
 * 起因（实测）：12 条里显示 9 条时，键盘是 4+4+1 三行，
 * 最后那个「9」被拉成整条气泡宽，和上面 4 个按钮宽度不一致。
 */
export function fitGridCount(desired: number): number {
  let n = Math.max(1, Math.floor(desired));
  while (n > 1 && !isGridFriendly(n)) n--;
  return n;
}

/** 每一行放几个按钮：取能整除总数的宽度（优先 4），保证行行等宽 */
export function perRowFor(count: number): number {
  for (const w of GRID_WIDTHS) {
    if (count >= w && count % w === 0) return w;
  }
  return Math.max(1, count);
}

export interface BuildAttachListOptions {
  /** 当前已绑定的会话 id（用于打「当前」标记） */
  currentSessionId?: string;
  limit?: number;
  /** 注入时间源，便于单测 */
  now?: number;
  /** 注入投影缓存目录，便于单测 */
  cacheDir?: string;
}

/**
 * 组装候选列表。
 *
 * 空会话（投影缓存 `blank: true`）默认跳过：那是点开就关的空壳，接管无意义；
 * 但如果跳过之后一条都不剩，就退回显示全部 —— 「有列表但全是空壳」比「空白」
 * 更可解释。
 */
export function buildAttachList(
  infos: readonly AttachSessionInfo[],
  options: BuildAttachListOptions = {},
): AttachList {
  const now = options.now ?? Date.now();
  // 按钮按行等分宽度：可见条数取行数的整数倍，避免最后一行只剩 1-3 个按钮被拉宽
  const requested = options.limit ?? DEFAULT_ATTACH_LIMIT;
  const limit =
    requested >= ATTACH_BUTTONS_PER_ROW
      ? requested - (requested % ATTACH_BUTTONS_PER_ROW)
      : Math.max(1, requested);
  const labels = buildProjectLabels(infos);

  const withMeta = infos.map((info) => ({ info, meta: readProjMeta(info.sessionId, options.cacheDir) }));
  const nonBlank = withMeta.filter(({ meta }) => meta?.blank !== true);
  const pool = nonBlank.length > 0 ? nonBlank : withMeta;

  // 按最后提问时间倒序（投影缓存优先，其次文件 mtime）：不依赖宿主 list() 的返回顺序
  const recencyOf = (e: { info: AttachSessionInfo; meta: ProjMeta | undefined }): number =>
    e.meta?.lastPromptAt ?? (e.info.mtime || e.info.createdAt || 0);
  const ordered = [...pool].sort((a, b) => recencyOf(b) - recencyOf(a));

  const total = ordered.length;
  const picked = ordered.slice(0, Math.max(1, fitGridCount(Math.min(limit, total))));

  // 同项目内标题重名时补时间戳，避免正文里出现两行一模一样
  const seen = new Map<string, number>();
  for (const { info, meta } of picked) {
    const key = `${labels.get(info.sessionId) ?? ''}|${resolveTitle(info, meta, now)}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }

  const candidates: AttachCandidate[] = picked.map(({ info, meta }, i) => {
    const projectLabel = labels.get(info.sessionId) ?? leafOf(info.cwd);
    const baseTitle = resolveTitle(info, meta, now);
    const key = `${projectLabel}|${baseTitle}`;
    const duplicated = (seen.get(key) ?? 0) > 1;
    const stamp = meta?.lastPromptAt ?? (info.mtime || info.createdAt || 0);
    return {
      ...info,
      index: i + 1,
      projectLabel,
      title: duplicated ? `${baseTitle}（${formatStamp(stamp, now)}）` : baseTitle,
      isCurrent: options.currentSessionId === info.sessionId,
    };
  });

  return { candidates, total, truncated: Math.max(0, total - candidates.length) };
}

export interface RenderAttachOptions {
  /** 触发列表时的上下文提示（例如「还没接管任何会话」） */
  hint?: string;
  /** 该号的项目范围说明 */
  projectHint?: string;
}

/** 渲染正文（序号 + [项目] + 标题 + 活跃时间；按钮只显示序号） */
export function renderAttachText(list: AttachList, options: RenderAttachOptions = {}): string {
  const lines: string[] = [];
  if (options.hint) lines.push(options.hint, '');

  if (list.candidates.length === 0) {
    lines.push('没有找到可接管的会话。');
    if (options.projectHint) lines.push('', `> ${options.projectHint}`);
    return lines.join('\n');
  }

  for (const c of list.candidates) {
    // 项目名在前（用户 2026-11-25：「按项目名-会话名的次序」）；当前已绑定的那条打 ▶
    const mark = c.isCurrent ? '▶ ' : '';
    const stamp = formatStamp(c.mtime || c.createdAt);
    lines.push(`${mark}${c.index}. [${c.projectLabel}] ${c.title} · ${stamp} · ${formatSize(c.sizeBytes)}`);
  }

  lines.push('');
  const summary =
    list.truncated > 0
      ? `共 ${list.total} 条，显示最近 ${list.candidates.length} 条。`
      : `共 ${list.total} 条。`;
  lines.push(summary);
  if (options.projectHint) lines.push(`> ${options.projectHint}`);
  lines.push('> 👇 点下方序号按钮直接接管；也可以回复 `/attach 3`');
  return lines.join('\n');
}

interface KeyboardButton {
  id: string;
  render_data: { label: string; visited_label: string; style: number };
  action: {
    type: number;
    permission: { type: number };
    click_limit: number;
    data: string;
  };
}

/** 构建纯序号键盘；候选为空时返回 undefined（调用方降级纯文本） */
export function buildAttachKeyboard(list: AttachList): { content: { rows: Array<{ buttons: KeyboardButton[] }> } } | undefined {
  if (list.candidates.length === 0) return undefined;

  // 行内按钮数按总数选（能整除才不留残行，残行末按钮会被 QQ 拉成整行宽）
  const perRow = perRowFor(list.candidates.length);
  const rows: Array<{ buttons: KeyboardButton[] }> = [];
  for (let i = 0; i < list.candidates.length; i += perRow) {
    const slice = list.candidates.slice(i, i + perRow);
    rows.push({
      buttons: slice.map((c) => ({
        id: `attach-${c.index}`,
        render_data: {
          label: String(c.index),
          visited_label: '已接管',
          style: 1,
        },
        action: {
          type: 1,
          permission: { type: 2 },
          // 一次性：接管动作重复点击没有意义，也避免连点触发多次 resume
          click_limit: 1,
          data: encodeButtonData({ t: 'attach', s: c.sessionId }),
        },
      })),
    });
  }
  return { content: { rows } };
}

/** 按序号在列表里找候选（文本兜底 `/attach 3`） */
export function findCandidate(list: AttachList, index: number): AttachCandidate | undefined {
  return list.candidates.find((c) => c.index === index);
}
