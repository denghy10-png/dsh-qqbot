/**
 * 群内 @ 人：自动 @ 提问者 + 标签剥离
 *
 * 背景（对照 `qqbot 2026.6.9` 群聊指南）：在群里 @ 到某个人/某个机器人**只能用
 * `<qqbot-at-user id="对方群内 member_openid"/>` 标签**，且必须是 markdown 消息
 * （msg_type=2）；纯文本 `@名字` 是死文字，收不到提醒。
 *
 * 本插件所有出站都走 `sendMarkdown`（SDK 固定 msg_type=2），所以「markdown 开关」
 * 这件事在我们这里恒为开——缺的只是：
 *   1. 每条群回复要带上 `<qqbot-at-user id="提问者"/>`，否则对方（尤其是开了
 *      requireMention 的机器人）收不到唤醒；
 *   2. C2C 里这个标签不生效，会变成一串字面文字，必须剥掉。
 *
 * 实现放在 SDK 实例的方法层（`installGroupMention`），因为出站有十几个调用点
 * （会话正文 / 命令回执 / 交付物 / 审批提问 / 附件提示），逐个改容易漏。
 *
 * 去重：长回复会被 `chunkMarkdownText` 切成多条，若每条都补 @ 会连发好几次提醒，
 * 所以同一群在 `MENTION_DEDUPE_WINDOW_MS` 内只补一次（模型自己写的标签不算，
 * 也不会被再次前置）。
 */
import type { Logger } from '../types.ts';
import { resolveGroupPolicy, type GroupPolicyConfigSource } from '../shared/group-policy.ts';

/**
 * 同一群两次自动 @ 的最小间隔（毫秒）。
 *
 * 用途只有一个：长回复被 `chunkMarkdownText` 切成多条时，不让第二条去消费队列里的
 * 下一位提问者（否则第二块会 @ 到别人的问题上）。切块是背靠背发送，3 秒足够宽松，
 * 又不会把「用户秒回二连问」的那次 @ 吃掉。
 */
export const MENTION_DEDUPE_WINDOW_MS = 3_000;
/** 每个群最多记住多少个「还没回复的提问者」（超出丢最旧的） */
export const MAX_PENDING_ASKERS = 8;
/** 未被回复的提问者过期时间（防止出错没回消息的人一直排在队首） */
export const PENDING_TTL_MS = 10 * 60 * 1000;

/** 群内 @ 标签（发送侧） */
export const AT_USER_TAG = /<qqbot-at-user\s+id="([^"]+)"\s*\/>/gi;

/** 只要出现这个前缀就当「正文里已经有 @ 了」，不再前置 */
const HAS_AT_TAG = /<qqbot-at-user[\s/>]/i;

interface PendingAsker {
  openid: string;
  at: number;
}

/**
 * 群 openid → 待回复的提问者队列。
 *
 * 用队列而不是「最后一个」：群里 A 问、B 也问，回复是排队生成的，用「最后一位」
 * 会把 A 的回复 @ 到 B 头上。取队首则一问答一问，单人也完全等价。
 */
const askers = new Map<string, PendingAsker[]>();
/** group openid → 上次自动 @ 的时间戳 */
const lastMentionAt = new Map<string, number>();

/** 记录提问者（群消息进来时调用；出站补 @ 时按先来后到消费） */
export function recordGroupSender(groupOpenid: string, senderOpenid: string): void {
  if (!groupOpenid || !senderOpenid) return;
  const now = Date.now();
  const queue = (askers.get(groupOpenid) ?? []).filter((e) => now - e.at < PENDING_TTL_MS);
  const tail = queue[queue.length - 1];
  if (tail && tail.openid === senderOpenid) {
    // 同一个人连着发：合并成一次，刷新时间
    tail.at = now;
  } else {
    queue.push({ openid: senderOpenid, at: now });
  }
  while (queue.length > MAX_PENDING_ASKERS) queue.shift();
  askers.set(groupOpenid, queue);
}

/** 下一个该 @ 的人（最早那位还没回复的提问者） */
export function resolveGroupSender(groupOpenid: string): string | undefined {
  return askers.get(groupOpenid)?.[0]?.openid;
}

/** 取走队首（回复发出去之后才消费） */
function consumeGroupSender(groupOpenid: string): string | undefined {
  const queue = askers.get(groupOpenid);
  if (!queue || queue.length === 0) return undefined;
  const next = queue.shift();
  if (queue.length === 0) askers.delete(groupOpenid);
  return next?.openid;
}

/** 清空运行态（测试用） */
export function resetGroupMentionState(): void {
  askers.clear();
  lastMentionAt.clear();
}

/** 构造前置标签 */
export function buildAtUserTag(openid: string): string {
  return `<qqbot-at-user id="${openid}"/>`;
}

export type ChatScopeLike = 'c2c' | 'group';

export interface MentionTransformOptions {
  /** 全局/群级开关（false = 完全不自动 @，C2C 仍会剥标签） */
  enabled?: boolean;
  /** 时间源（测试注入） */
  now?: () => number;
}

/**
 * 出站文本变换（纯函数，除去重状态外无副作用，便于单测）：
 * - C2C：剥掉 `<qqbot-at-user id="..."/>`（该标签只在群里生效）
 * - 群聊：正文里没有标签时，前置一个 @ 提问者的标签（带去重窗口）
 */
export function applyGroupMention(
  content: string,
  scope: ChatScopeLike,
  targetId: string,
  options: MentionTransformOptions = {},
): string {
  if (!content) return content;

  if (scope !== 'group') {
    // 群标签在私聊里不生效，会变成字面文字：剥掉（正则带 /g，只用于 replace）
    if (!content.includes('<qqbot-at-user')) return content;
    return content.replace(AT_USER_TAG, '').replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+/, '');
  }

  if (options.enabled === false) return content;
  if (HAS_AT_TAG.test(content)) return content;

  const now = options.now?.() ?? Date.now();
  const last = lastMentionAt.get(targetId);
  if (last !== undefined && now - last < MENTION_DEDUPE_WINDOW_MS) return content;

  const sender = consumeGroupSender(targetId);
  if (!sender) return content;

  lastMentionAt.set(targetId, now);
  return `${buildAtUserTag(sender)} ${content}`;
}

/** 供中间件链之外（如命令回执）判断某群是否开启自动 @ */
export function groupMentionEnabled(config: GroupPolicyConfigSource, groupOpenid: string): boolean {
  return resolveGroupPolicy(config, groupOpenid).mentionReplyInGroup;
}

/** 出站 markdown 请求体形状（只声明我们关心的字段） */
interface MarkdownSendRequest {
  msgType?: number;
  markdown?: { content?: string };
  target?: { scope?: string; targetId?: string };
}

/** 被包装的 SDK 实例最小面 */
export interface MentionableBot {
  sendMarkdown(target: { scope?: string; targetId?: string }, content: string, opts?: unknown): Promise<unknown>;
  send(request: MarkdownSendRequest): Promise<unknown>;
}

/** QQ 的 markdown 消息类型（与 SDK MsgType.MARKDOWN 一致） */
const MSG_TYPE_MARKDOWN = 2;

/**
 * 在 SDK 实例上装一层出站变换：`sendMarkdown` 与 `send({msgType:2})` 两条路径都覆盖。
 *
 * 文件/图片/语音走的是另外的方法，不经过这里，不受影响。
 */
export function installGroupMention(
  bot: MentionableBot,
  config: GroupPolicyConfigSource,
  logger?: Logger,
): void {
  const originalMarkdown = bot.sendMarkdown.bind(bot);
  const originalSend = bot.send.bind(bot);

  const transform = (target: { scope?: string; targetId?: string } | undefined, content: string): string => {
    try {
      const scope: ChatScopeLike = target?.scope === 'group' ? 'group' : 'c2c';
      const targetId = target?.targetId ?? '';
      const enabled = scope === 'group' ? groupMentionEnabled(config, targetId) : false;
      return applyGroupMention(content, scope, targetId, { enabled });
    } catch (err) {
      // 出站变换绝不能把消息本身弄丢
      logger?.warn(`im-qqbot: group mention transform failed: ${err instanceof Error ? err.message : String(err)}`);
      return content;
    }
  };

  bot.sendMarkdown = async (target, content, opts) => originalMarkdown(target, transform(target, content), opts);

  bot.send = async (request) => {
    if (request?.msgType === MSG_TYPE_MARKDOWN && typeof request.markdown?.content === 'string') {
      const content = transform(request.target, request.markdown.content);
      return originalSend({ ...request, markdown: { ...request.markdown, content } });
    }
    return originalSend(request);
  };
}
