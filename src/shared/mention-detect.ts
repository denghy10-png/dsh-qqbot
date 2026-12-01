/**
 * 「这条消息是不是冲着本 bot 说的」+ 群消息里 `mentions` 的归一化。
 *
 * ## 为什么单独抽出来
 *
 * SDK 的 `mentionGate` 是第 5 步中间件，`ctx.state.mention` 在它之后才有；
 * 而 `userPolicyMiddleware`（第 3.5 步）要在**它之前**决定「未登记的人要不要发回执」。
 * 开了「接收群内全部消息」权限之后，群里每条消息都会进来，如果回执照发，
 * 群里每有人说话我们都插一句回执 —— 所以这一层必须自己判一次。
 *
 * 判定口径与 `mentionGate` 一致（对照 `qqbot-nodejs/dist/middleware/mention-gate.js`）：
 *
 * 1. `rawEventType === 'GROUP_AT_MESSAGE_CREATE'` —— 平台只在**真的 @ 了本 bot**
 *    时才投这个事件类型，这是最权威的信号；
 * 2. `mentions[]` 里有一项 `is_you === true` —— 部分载荷带服务端结构化 @ 列表；
 * 3. `content` 里出现 `<@!{appId}>` / `<@{appId}>` —— 开了全量权限后，别人 @ 本 bot
 *    的那条消息可能是 `GROUP_MESSAGE_CREATE`，只能靠正文兜底。
 *
 * ⚠️ 与 `mentionGate` 的差别只在于「不求精确、只求不误发」：
 * 三条件任一成立就当作被 @（宁可多回一条回执，不要把人静默丢掉）。
 */

/** 被 @ 到的一项（QQ 原始载荷字段名不统一，这里统一成几个字段） */
export interface NormalizedMention {
  /** 被 @ 者的 openid；拿不到就是空串 */
  openid: string;
  /** 昵称（载荷里有才有） */
  name?: string;
  /** 这一项 @ 的是不是本 bot 自己（平台标记 `is_you`） */
  isYou: boolean;
  /**
   * 被 @ 的是不是一个机器人账号（平台标记 `bot`）。
   *
   * ⚠️ **`bot` 不是 `is_you`**：2026-11-26 11:08 的群里一条消息 @ 了 5 个对象，
   * 4 个 `bot: true`、1 个人类。早先把它当成 `is_you` 读，结果是「只要 @ 了任何
   * 机器人就等于 @ 了本 bot」，未登记回执会对着别人的 @ 也发出去。
   */
  isBot?: boolean;
}

/** 判定所需的最小消息形状 */
export interface MentionProbeMessage {
  kind?: string;
  rawEventType?: string;
  content?: string;
  mentions?: unknown;
}

function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * 把平台给的 `mentions` 归一化成 `NormalizedMention[]`。
 *
 * QQ 各端/各事件类型的 @ 列表字段名不一致（`member_openid` / `openid` / `id`），
 * 这里全部试一遍；无法识别的项直接丢掉，不做猜测。
 */
export function normalizeMentions(raw: unknown): NormalizedMention[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedMention[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    // 有的载荷把 @ 对象再包一层：{ member: { member_openid } } / { user: {...} }
    const nested = (obj.member ?? obj.user) as Record<string, unknown> | undefined;
    const source = nested && typeof nested === 'object' ? { ...nested, ...obj } : obj;
    const openid = pickString(source, ['member_openid', 'openid', 'user_openid', 'id', 'union_openid']);
    const name = pickString(source, ['member_name', 'username', 'nickname', 'name', 'user_name']);
    // `is_you` 才是「@ 的是本 bot」；`bot` 只说明被 @ 的是机器人（见 isBot 注释）
    const isYou = truthy(source.is_you) || truthy(source.isYou);
    const isBot = truthy(source.bot) || truthy(source.is_bot) || undefined;
    if (!openid && !name && !isYou && !isBot) continue;
    out.push({
      openid,
      ...(name ? { name } : {}),
      isYou,
      ...(isBot ? { isBot: true } : {}),
    });
  }
  return out;
}

/** 正文里是否出现「@ 本 bot」的标记（`<@!appId>` / `<@appId>`） */
export function detectMentionInContent(content: string | undefined, appId: string | undefined): boolean {
  if (!content || !appId) return false;
  const escaped = appId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`<@!?${escaped}>`).test(content);
}

/**
 * 这条群消息是不是冲着本 bot 说的（见文件头的三条口径）。
 *
 * 非群聊消息一律返回 `true`（私聊没有 @ 的概念）。
 */
export function isAddressedToBot(msg: MentionProbeMessage | undefined, appId: string | undefined): boolean {
  if (!msg) return false;
  if (msg.kind !== 'group') return true;
  if (msg.rawEventType === 'GROUP_AT_MESSAGE_CREATE') return true;
  if (normalizeMentions(msg.mentions).some((m) => m.isYou)) return true;
  return detectMentionInContent(msg.content, appId);
}
