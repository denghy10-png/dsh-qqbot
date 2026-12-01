/**
 * 按钮渲染与 button_data 编码的共享工具（QuestionChannel / ApprovalChannel 共用）。
 *
 * 统一 button_data 编码：所有回调按钮的 data 都带顶层 `t` 判别字段，
 * 供 `dispatchInteraction` 分发器统一路由到对应 channel，避免多通道
 * 各自 try 导致误判。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';

/**
 * 选项按钮的显示文案：**只有序号**，全文在卡片正文。
 *
 * 演进史（两轮用户口径）：
 *   - 2026-11-24「不能截断！选项要全文，不然我不知道你在说什么」→ 删掉了早先的
 *     10 字截断（SDK 类型无长度约束，截断没有依据）。
 *   - 2026-11-29 实测：**label 收全了也会被 QQ 客户端按宽度省略显示**（31 字与
 *     51 字的长选项在手机上都是省略号）→ 用户改口径：「卡片里写原文，按钮只保留序号」。
 *
 * 所以按钮只放 "1"/"2"/…，选项全文（label + description）由
 * `formatQuestion()` 的编号列表承载；点序号按钮等价于发来对应的编号。
 */
export function optionButtonLabel(index: number): string {
  return String(index + 1);
}

/**
 * 选项按钮一行放几个：**一行放满**（默认 5）。
 *
 * 用户口径（2026-11-29）：「选项按钮尽量放在一行」——按钮上只剩序号，两个数字
 * 各占一行太浪费空间，短选项能一行排开就一行排开。
 */
export const BUTTONS_PER_ROW = 5;

/** QQ 键盘行数上限（平台限制，早期实现的 build_keyboard 里也是 5） */
export const MAX_KEYBOARD_ROWS = 5;

/** 键盘里最多能放几个选项按钮：留一行给「跳过本题 / 取消」 */
export const MAX_KEYBOARD_OPTIONS = BUTTONS_PER_ROW * (MAX_KEYBOARD_ROWS - 1);

// ── button_data 统一编码 ──

/** 问答动作按钮的语义 */
export type QuestionAction = 'custom' | 'skip' | 'cancel';

/**
 * 问答按钮：q=问题 id；选项按钮带 i=选项下标；动作按钮带 a。
 *
 * - `custom`：请用户直接发文字作答（点它只回一条提示，不推进状态机）
 * - `skip`：跳过本题（`selected: []`），还有下一题就继续问
 * - `cancel`：取消整个提问并停止当前回合（等价桌面端「取消」）
 */
export interface QuestionButtonData {
  t: 'question';
  q: string;
  /** 选项下标 */
  i?: number;
  /** 动作语义 */
  a?: QuestionAction;
}

/** 审批按钮：d=决策，n=本审批的 nonce（与 pending 匹配，防旧卡片混淆 #94-3） */
export interface ApprovalButtonData {
  t: 'approval';
  d: 'allow' | 'deny';
  n?: string;
}

/**
 * 接管按钮：s=目标会话 sessionId（**完整 id**，不是序号）。
 *
 * 序号会随新会话漂移，按钮若只带序号，用户点到的可能已经是另一条会话了。
 */
export interface AttachButtonData {
  t: 'attach';
  s: string;
}

export type ButtonData = QuestionButtonData | ApprovalButtonData | AttachButtonData;

/** 编码 button_data（JSON 字符串） */
export function encodeButtonData(data: ButtonData): string {
  return JSON.stringify(data);
}

function isQuestionAction(value: unknown): value is QuestionAction {
  return value === 'custom' || value === 'skip' || value === 'cancel';
}

/** 解码 button_data；非法 JSON 或缺少合法 `t` 时返回 undefined */
export function decodeButtonData(raw: string): ButtonData | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<ButtonData>;
    if (parsed === null || typeof parsed !== 'object') return undefined;
    if (parsed.t === 'question') {
      const q = (parsed as Partial<QuestionButtonData>).q;
      if (typeof q !== 'string' || q.length === 0) return undefined;
      const a = (parsed as Partial<QuestionButtonData>).a;
      if (isQuestionAction(a)) return { t: 'question', q, a };
      const i = (parsed as Partial<QuestionButtonData>).i;
      if (typeof i === 'number' && Number.isInteger(i) && i >= 0) return { t: 'question', q, i };
      return undefined;
    }
    if (parsed.t === 'approval') return parsed as ButtonData;
    if (parsed.t === 'attach') {
      const s = (parsed as Partial<AttachButtonData>).s;
      return typeof s === 'string' && s.length > 0 ? { t: 'attach', s } : undefined;
    }
  } catch {
    // fall through
  }
  return undefined;
}

/** 构建内联键盘的行数组（供 buildKeyboard/buildApprovalKeyboard 复用类型） */
export type KeyboardRows = InlineKeyboard['content']['rows'];
