/**
 * 入站处理器 — 经 SDK 中间件链处理后的消息 → dsh Agent followup
 *
 * 内容组装逻辑：
 * - Layer 1: userContent（文本 + 语音转录）
 * - Layer 2: quotePart（引用消息块）
 * - Layer 3: userMessage（带发送者标签）
 * - Layer 4: dynamicCtx（媒体元数据）
 * - Layer 5: agentBody（history + base 拼合）
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { resolve } from 'node:path';
import type { SessionManager } from '../session/index.ts';
import { AttachRequiredError } from '../session/session-manager.ts';
import type { SessionRecord } from '../session/types.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger, QuotedAttachment, RawAttachment, ReplyTarget } from '../types.ts';
import {
  classifyContentType,
  isVoiceContentType,
  type DownloadedFile,
  type MediaKind,
} from './attachment.ts';
import { clearGroupHistory } from '../features/history-store.ts';
import {
  clearGroupMessages,
  historySnippet,
  hydrateGroupHistory,
  type GroupHistoryItem,
} from '../features/group-buffer.ts';
import { resolveGroupPolicy } from '../shared/group-policy.ts';
import { PLUGIN_ROOT } from '../shared/dirs.ts';
import { recordGroupSender } from '../features/group-mention.ts';
import { maskOpenid, type PairingSignal } from '../middleware/user-policy.ts';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';

// ── 类型定义 ──

interface ProcessedMessage {
  rawEventType: string;
  kind: 'c2c' | 'group';
  senderId: string;
  senderName?: string;
  content: string;
  messageId: string;
  timestamp: string;
  groupOpenid?: string;
  msgType?: number;
  attachments?: RawAttachment[];
  [key: string]: unknown;
}

interface ResolvedQuote {
  text?: string;
  entry?: { senderId?: string; content?: string };
  attachments?: QuotedAttachment[];
}

interface HistoryEntry {
  senderId: string;
  senderName?: string;
  content: string;
  timestamp: number;
  messageId: string;
}

interface MentionState {
  wasMentioned?: boolean;
}

interface MiddlewareState {
  quote?: ResolvedQuote;
  history?: HistoryEntry[];
  envelope?: string;
  mention?: MentionState;
  processedAttachments?: ProcessedAttachment[];
  downloadedFiles?: DownloadedFile[];
  downloadedQuoteFiles?: DownloadedFile[];
  /** 被 @ 之前那些群消息的附件（已按需下载） */
  groupHistory?: GroupHistoryItem[];
  [key: string]: unknown;
}

interface ProcessedAttachment {
  type: 'voice' | 'image' | 'video' | 'file' | 'unknown';
  filename?: string;
  url?: string;
  localPath?: string;
  voiceText?: string;
  voiceSource?: 'stt' | 'asr' | 'fallback';
  duration?: number;
  width?: number;
  height?: number;
  size?: number;
}

// ── 主处理函数 ──

/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 *
 * 心跳不在这里起：它跟回合走——`turn/start` 时由 outbound 判定这轮是不是 QQ
 * 发起的，是才 `heartbeat.start`，不是就 `forget`（见 outbound.ts 与
 * features/progress-heartbeat.ts）。放在入站处起的话，QQ 消息若是排在桌面回合
 * 后面排队，桌面那一轮也会被推心跳；而且桌面回合结束时 stop 会把排队中的
 * QQ 回合的心跳一起关掉，等它真开跑反而没有进度提示了。
 */
export async function handleInbound(
  ctx: MiddlewareContext,
  manager: SessionManager,
  config: ImQQBotConfig,
  logger: Logger,
): Promise<void> {
  const msg = ctx.message as unknown as ProcessedMessage;
  const mwState = ctx.state as MiddlewareState;
  const { bot } = ctx;

  const scope: ChatScope = msg.kind === 'group' ? 'group' : 'c2c';
  const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;

  const replyTarget: ReplyTarget = {
    scope,
    targetId: peerId,
    msgId: msg.messageId,
  };

  // 记下本群最近一次提问者：出站 markdown 会用它前置 `<qqbot-at-user>`（见 features/group-mention）
  if (scope === 'group') recordGroupSender(peerId, msg.senderId);

  // ── 回执：未登记号只登记/告知 openid 并回执 ──
  // 不建会话、不调模型、不给工具：陌生人既拿不到算力，也不会在会话列表里
  // 留下「未分类」的孤儿会话。下一条消息才会进入正常对话流程。
  // 群聊里由 `access.groups[群].memberGate` 决定谁算「未登记」，
  // 回执内容与私聊不同（群成员 openid 与私聊 openid 不是同一串）。
  const pairing = (msg as { qqbotPairing?: PairingSignal }).qqbotPairing;
  if (pairing) {
    const receipt = pairing.scope === 'group' ? groupReceipt(pairing) : c2cReceipt(pairing);
    try {
      await bot.sendMarkdown(replyTarget, receipt);
    } catch (err) {
      logger.error(`pairing receipt failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    logger.info(
      `pairing receipt sent: scope=${pairing.scope} openid=${maskOpenid(pairing.openid)} `
      + `role=${pairing.role} registered=${pairing.registered}`,
    );
    return;
  }

  // ── 被 @ 之前的历史附件（群聊专用）──
  // 文本历史由 SDK `historyBuffer` 注入；这里补的是「没 @bot 时带的图片/文件」——
  // 那种消息在 @门控之前就被丢弃了，模型默认只看到文字。条数用该群 historyLimit
  // （群主设定，默认 10），与文本历史条数同源。
  if (scope === 'group' && msg.groupOpenid) {
    const gp = resolveGroupPolicy(config, msg.groupOpenid);
    try {
      const items = await hydrateGroupHistory(
        config.appId,
        msg.groupOpenid,
        msg.messageId,
        gp.historyLimit,
        config.media,
        logger,
      );
      if (items.length > 0) mwState.groupHistory = items;
    } catch (err) {
      logger.warn(`im-qqbot: 群历史附件整理失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── 组装 agentBody（下载结果经 mwState.downloadedFiles 提供） ──
  // 群里额外带上「谁能 @、怎么 @」：模型不知道群成员 openid 就只能写字面 @名字（死文字）
  const mentionCandidates: MentionCandidate[] = scope === 'group'
    ? (manager.userPolicies?.listGroup(peerId) ?? []).map((p) => ({ openid: p.openid, label: p.label }))
    : [];
  const agentBody = assembleAgentBody(msg, mwState, scope, logger, mentionCandidates);

  if (!agentBody) return;

  logger.info(`Processing: scope=${scope} peerId=${peerId} body="${agentBody.slice(0, 200)}"`);

  // ── 获取或创建会话 ──
  let record;
  try {
    record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
  } catch (err) {
    // 首次私聊且从未绑定会话：不铸新会话（否则会在插件 workspace 里堆「未分类」），
    // 改为渲染 /attach 列表让用户挑一条已有会话接上来。
    if (err instanceof AttachRequiredError) {
      logger.info(`attach required: scope=${scope} peerId=${peerId}`);
      const rescued = await rescueUnboundPeer(manager, scope, peerId, msg.senderId, replyTarget, bot, logger);
      if (!rescued) return;
      record = rescued;
    } else {
      logger.error(`ERROR creating session: ${err instanceof Error ? err.message : String(err)}`);
      // 兜底回复：会话创建失败时告知用户，避免静默无响应
      try {
        await bot.sendMarkdown(replyTarget, '⚠️ 处理消息时出现异常，请稍后重试。');
      } catch (sendErr) {
        logger.error(`fallback reply failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
      }
      return;
    }
  }

  // ── 构建 UserMessage → followup ──
  const content: ContentBlock[] = [{ type: 'text' as const, text: agentBody }];

  const message = createUserMessage({
    content,
    source: { kind: 'user' as const },
  });

  // 先发票再 followup：出一张「这轮是 QQ 发起的」票，等 turn/start 时消费。
  // 桌面/终端发起的回合没有票，出站据此整轮静默（不再把答案推到手机上）。
  // 心跳也在 turn/start 处按票起停，这里只负责买票。
  manager.armQqTurn(record.sessionId);
  record.agent.followup(message);
  logger.info(`→ followup sent: key=${scope}:${peerId}`);

  // 群消息回复后清空历史缓存（避免下次 @ 时重复组包）
  if (scope === 'group') {
    const gid = msg.groupOpenid ?? msg.senderId;
    clearGroupHistory(config.appId, gid);
    clearGroupMessages(config.appId, gid);
  }

  // 阻塞等待本轮 turn 收敛，避免后续消息在 turn 运行期间被 followup 打断
  try {
    await record.agent.whenIdle();
  } catch (err) {
    logger.warn(`whenIdle rejected: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 兜底发送器最小契约（ctx.bot 满足） */
interface InboundSenderLike {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: unknown }): Promise<unknown>;
}

/**
 * 「首次私聊未绑定会话」的补救路径。
 *
 * 1. 列出该号可接管的已有会话，让用户点序号接管（默认路径，不铸新会话）；
 * 2. 如果一条可接管的都没有（全新环境 / 权限过滤后为空），此时「新建」不再是
 *    产生孤儿会话，而是唯一可行的路 —— 直接新建并继续处理本条消息。
 *
 * @returns 已就绪的会话记录；`null` 表示已回复用户、本条消息到此为止
 */
async function rescueUnboundPeer(
  manager: SessionManager,
  scope: ChatScope,
  peerId: string,
  senderId: string,
  replyTarget: ReplyTarget,
  bot: InboundSenderLike,
  logger: Logger,
): Promise<SessionRecord | null> {
  const service = manager.attachService;
  if (!service) {
    await bot.sendMarkdown(replyTarget, '还没绑定会话。发 `/attach` 选一条已有会话接上来。').catch(() => {});
    return null;
  }

  let list;
  try {
    list = await service.present({ scope, peerId, senderId, replyTarget });
  } catch (err) {
    logger.error(`attach list failed: ${err instanceof Error ? err.message : String(err)}`);
    await bot.sendMarkdown(replyTarget, '⚠️ 列出可接管的会话失败，请稍后重试。').catch(() => {});
    return null;
  }

  if (list.candidates.length > 0) return null;

  try {
    logger.info(`no attachable session, creating one for ${scope}:${peerId}`);
    return await manager.getOrCreate(scope, peerId, senderId, replyTarget, { allowCreate: true });
  } catch (err) {
    logger.error(`auto-create after empty attach list failed: ${err instanceof Error ? err.message : String(err)}`);
    await bot.sendMarkdown(replyTarget, '⚠️ 没有可接管的会话，新建也失败了，请稍后重试。').catch(() => {});
    return null;
  }
}

// ══════════════════════════════════════════════════════════════
// Body Assembly（5 层组装）
// ══════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════
// 回执文案
// ══════════════════════════════════════════════════════════════

/** 回执里给角色加中文说明（guest = 群友，只放自助命令） */
function roleLabel(role: string): string {
  if (role === 'admin') return '管理员（admin）';
  if (role === 'guest') return '群友（guest，只有 `/help` `/ping` `/version` `/bot-me`）';
  return '普通成员（member）';
}

/** 私聊配对回执（pairing 打开时，未登记号的第一条消息） */
function c2cReceipt(pairing: PairingSignal): string {
  return [
    `✅ 已登记这个 QQ 号，初始角色：**${roleLabel(pairing.role)}**（配对只负责登记，角色由管理员用 /grant 调整）`,
    `🆔 你的 OpenID：**${pairing.openid}**`,
    '',
    '· 把 OpenID 填进 profile 的 `access.users` 可精细调整权限（命令档位 / 项目范围 / preset）',
    '· 或由管理员发 `/grant <openid> admin|member|guest` 直接改角色',
    '· 本次登记不创建会话，你下一条消息才会开始对话',
  ].join('\n');
}

/**
 * 群内未登记成员的回执。
 *
 * 群成员 openid **只能在本群拿到**（同一个人在不同群是不同的一串），所以回执
 * 必须把它原样带出来，否则管理员无从配置。`unregistered: 'register'` 模式下
 * 这里会说明已登记，其余模式告诉使用者把这一串交给管理员。
 */
function groupReceipt(pairing: PairingSignal): string {
  const group = pairing.groupLabel ? `${pairing.groupLabel} ` : '';
  const head = pairing.registered
    ? `✅ 已把你登记为${group}本群的成员，初始角色：**${roleLabel(pairing.role)}**`
    : `🪪 你还不在${group}本群的成员名单里`;
  const lines = [
    head,
    `🆔 你在**本群**的 OpenID：**${pairing.openid}**`,
    '',
  ];
  if (pairing.registered) {
    lines.push('· 现在 @ 我就能正常对话了');
    lines.push('· 角色由管理员用 `/grant <openid> admin|member|guest` 调整（群友只能跑自助命令）');
  } else {
    lines.push('· 把上面这一串发给管理员，用 `/grant <这一串> guest` 收进本群（群友：只有 `/help` `/ping` `/version` `/bot-me`）');
    lines.push('· 群成员 OpenID 与私聊 OpenID **不是同一串**，配置本群请用这一串');
    lines.push('· 本次不创建会话、不调用模型');
  }
  return lines.join('\n');
}

/**
 * 组装 agentBody — AI 实际看到的完整上下文
 */
function assembleAgentBody(
  msg: ProcessedMessage,
  state: MiddlewareState,
  scope: ChatScope,
  logger: Logger,
  mentionCandidates: MentionCandidate[] = [],
): string | null {
  const isGroup = scope === 'group';
  const wasMentioned = state.mention?.wasMentioned ?? false;

  const userContent = buildUserContent(msg, state, logger);

  if (isEmptyMessage(userContent, msg.attachments, isGroup, wasMentioned)) return null;

  const quotePart = buildQuotePart(state.quote);
  const userMessage = buildUserMessage(userContent, quotePart, msg.senderId, msg.senderName, isGroup, wasMentioned);

  const mentionHint = isGroup
    ? buildGroupMentionHint(msg.senderId, mentionCandidates)
      + buildGroupConfigHint()
      + buildGroupWorkHint()
      + buildGroupSendHint(msg.groupOpenid)
    : '';
  const dynamicCtx = mentionHint + buildCrossSessionHint() + buildDynamicCtx(msg, state);

  const base = dynamicCtx ? `${dynamicCtx}${userMessage}` : userMessage;
  const agentBody = buildAgentBody(base, state.history, isGroup, wasMentioned);

  return agentBody;
}

/**
 * 判断消息是否为空：无文本/语音/附件，且非群聊 @。
 * 群聊被 @ 视为有效触发信号，即使内容为空也保留给 agent。
 */
function isEmptyMessage(
  userContent: string,
  attachments: RawAttachment[] | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): boolean {
  if (userContent) return false;
  if (attachments && attachments.length > 0) return false;
  if (isGroup && wasMentioned) return false;
  return true;
}

/**
 * Layer 1: 用户文本内容 + 语音转录 + 附件类型标签（媒体路径由 buildDynamicCtx 提供）
 */
function buildUserContent(msg: ProcessedMessage, state: MiddlewareState, logger: Logger): string {
  const parts: string[] = [];

  const text = (msg.content ?? '').trim();
  if (text) {
    parts.push(text);
  }

  const voiceTexts = extractVoiceTexts(msg.attachments, state.processedAttachments, logger);
  if (voiceTexts.length > 0) {
    for (const vt of voiceTexts) {
      const durationTag = vt.duration ? ` (${vt.duration}s)` : '';
      parts.push(`[Voice message${durationTag}] ${vt.text}`);
    }
  }

  // 附件类型标签（媒体路径由 buildDynamicCtx 提供，这里只提示「带了什么」）
  const attachmentTags = buildAttachmentTags(msg.attachments);
  if (attachmentTags) {
    parts.push(attachmentTags);
  }

  return parts.join('\n');
}

/**
 * Layer 2: 引用消息块
 */
function buildQuotePart(quote?: ResolvedQuote): string {
  if (!quote?.text && !quote?.entry?.content) return '';

  const quoteText = quote.text || quote.entry?.content || 'Original content unavailable';

  return `[Quoted message begins]\n${quoteText}\n[Quoted message ends]\n[Current message]\n`;
}

/**
 * Layer 3: 带发送者标签的用户消息
 */
function buildUserMessage(
  userContent: string,
  quotePart: string,
  senderId: string,
  senderName: string | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): string {
  if (!isGroup) {
    return `${quotePart}${userContent}`;
  }

  const mentionTag = wasMentioned ? ' (@you)' : '';
  const displayName = senderName ?? shortSenderId(senderId);
  const senderTag = `[${displayName} (${senderId})]`;
  return `${quotePart}${senderTag} ${userContent}${mentionTag}`;
}

/**
 * Layer 4: 媒体元数据上下文（图片/视频/文件本地路径 + 语音 ASR + 引用附件）
 */
function buildDynamicCtx(msg: ProcessedMessage, state: MiddlewareState): string {
  const lines: string[] = [];

  if (msg.attachments && msg.attachments.length > 0) {
    const downloadedByFilename = new Map((state.downloadedFiles ?? []).map(d => [d.filename, d]));
    const voices: RawAttachment[] = [];

    // 一次遍历归类 + 生成媒体行
    for (const att of msg.attachments) {
      const kind = classifyContentType(att.content_type);
      if (kind === 'voice') {
        voices.push(att);
        continue;
      }
      const d = downloadedByFilename.get(att.filename);
      lines.push(`- ${renderMediaLine(kind, att.filename, d?.localPath, att.url, att.size)}`);
    }

    // 语音：有 ASR 文本才带文本，否则只带链接（纯文本模型无法消费音频）
    if (voices.length > 0) {
      const asrTexts = voices.map(a => a.asr_refer_text).filter(Boolean);
      if (asrTexts.length > 0) {
        lines.push(`- ASR: ${asrTexts.join(' | ')}`);
      } else {
        const urls = voices.map(a => a.url).filter(Boolean);
        if (urls.length > 0) lines.push(`- Voice: ${urls.join(', ')}`);
      }
    }
  }

  // 引用消息的附件（独立于当前消息媒体，不受上一步为空影响）
  const quoteAttachments = state.quote?.attachments;
  if (quoteAttachments && quoteAttachments.length > 0) {
    const downloadedQuote = new Map((state.downloadedQuoteFiles ?? []).map(d => [d.filename, d]));
    lines.push('[Reference attachments]');
    for (const qa of quoteAttachments) {
      const kind = classifyContentType(qa.contentType);
      const d = downloadedQuote.get(qa.filename ?? '');
      if (kind === 'voice') {
        if (qa.asrText) lines.push(`  - Voice: ${qa.asrText}`);
        continue;
      }
      lines.push(`  - ${renderMediaLine(kind, qa.filename, d?.localPath, qa.url, undefined)}`);
    }
  }

  // 被 @ 之前那些群消息带的附件（未 @ 时机器人看不到，靠 group-buffer 记下来）
  const groupHistory = state.groupHistory;
  if (groupHistory && groupHistory.length > 0) {
    lines.push('[Earlier in this group — before the @]');
    for (const item of groupHistory) {
      const who = item.entry.senderName ?? shortSenderId(item.entry.senderId);
      const snippet = historySnippet(item.entry.content);
      lines.push(`  - [${who}] ${snippet || '(no text)'}`);
      const downloadedByFilename = new Map(item.files.map(d => [d.filename, d]));
      for (const att of item.entry.attachments) {
        const kind = classifyContentType(att.content_type);
        if (kind === 'voice') {
          lines.push(`      - ${att.asr_refer_text ? 'Voice (ASR)' : 'Voice'}: ${att.asr_refer_text || att.url}`);
          continue;
        }
        const d = downloadedByFilename.get(att.filename);
        lines.push(`      - ${renderMediaLine(kind, att.filename, d?.localPath, att.url, att.size)}`);
      }
      if (item.skipped > 0) {
        lines.push(`      - (${item.skipped} 个附件未取回：超出单轮上限或下载失败)`);
      }
    }
  }

  return lines.length > 0 ? lines.join('\n') + '\n\n' : '';
}

/** 群内可 @ 的成员（从群成员登记表取，最多带 20 个） */
export interface MentionCandidate {
  openid: string;
  label: string;
}

const MAX_MENTION_CANDIDATES = 20;

/**
 * 教模型怎么在群里 @ 人。
 *
 * 指南口径：群里 @ 到人**只能**用 `<qqbot-at-user id="群内 member_openid"/>`（markdown 消息），
 * 纯文本 `@名字` 是死文字；对方若是开着 requireMention 的机器人，不 @ 就根本收不到。
 * 我们发的是 markdown（msg_type=2），标签一定生效，所以只要把「语法 + 谁能 @ 」讲清楚即可。
 */
export function buildGroupMentionHint(senderId: string, members: MentionCandidate[]): string {
  const known = members
    .filter((m) => m.openid)
    .slice(0, MAX_MENTION_CANDIDATES)
    .map((m) => `${m.label || '未命名'}=${m.openid}`);

  const lines = [
    '[群内 @ 人]',
    '- 要 @ 群成员/别的机器人，只能在正文里写 `<qqbot-at-user id="对方群内 member_openid"/>`（我们发的是 markdown 消息，一定生效）；'
      + '纯文本「@名字」对方收不到提醒。',
    `- 提问者（本群 openid）：${senderId}——回复会自动 @ 他，正文里不必再写一遍。`,
  ];
  if (known.length > 0) {
    lines.push(`- 本群已登记成员：${known.join('，')}`);
  }
  lines.push('- 不知道某个人的 openid 就别猜：让对方在群里 @我 发 `/whoami`，或把你的 openid 让管理员登记。');
  return lines.join('\n') + '\n\n';
}

/**
 * 本机配置都在哪儿、叫什么。
 *
 * 来源：群里有人讨论别的 bot 的 `allowFrom` / `groupAllowFrom`，模型就直接去磁盘上
 * 全盘翻 `openclaw.json`（那是另一套系统的配置），30 秒超时、问题也没回答。
 * 本插件的键叫 `access.c2c` / `access.groups`，先把位置和键名讲清楚，比让它猜便宜。
 */
export function buildGroupConfigHint(): string {
  return [
    '[本机配置在哪]',
    '- 成员/策略（白名单、标签、projects）：`~/.dsh-qqbot/users.json`',
    '- 群成员名册（谁说过话 + 群内 openid + 名字 + 最近一句）：`~/.dsh-qqbot/seen-members.json`；'
      + '群里 `/users` 会列出「见过但未登记」的成员与整串 openid',
    '- 插件配置：`~/.dsh/profiles/desktop/cordis.patch.yml` 的 `im-qqbot` 段。**群聊里不要自己改它**：'
      + '运行中写这个文件会触发热重载，把正在跑的会话整条拆掉（2026-11-25 实测：写完 2 秒后本会话就断了）。'
      + '要改就在回复里说清改哪几行、为什么改，请用户退出 Desktop 后自己改。',
    '- 群策略是 `access.groups`（群 → `users` → 群内成员），私聊是 `access.c2c`；'
      + '`allowFrom` / `groupAllowFrom` 是别的机器人框架的说法，本插件没有这两个键，别去翻它们的配置文件。',
  ].join('\n') + '\n\n';
}

/**
 * 怎么在群里**主动**发一条消息（不是回复某个人）。
 *
 * 来源：2026-12-02 让它「去主群发一条问晨会转写稿」，它回「没有群通道」——
 * 其实它不知道本插件自带推送脚本 `tools/push.js`，而它的回复只能被动回给提问者。
 * 把命令写进上下文，比每次开新会话再口授一遍便宜。
 *
 * 路径用 `PLUGIN_ROOT` 现算（`link:` 安装时它已是仓库真实路径），
 * **不要写死某台机器的目录**——这个仓是公开的。
 */
export function buildGroupSendHint(groupId?: string): string {
  const target = groupId ? `group:${groupId}` : 'group:<群 openid>';
  const script = resolve(PLUGIN_ROOT, 'tools', 'push.js');
  return [
    '[群里主动发消息]',
    '- 只是回一句话不需要工具：你的回复本身就是群消息（被动回复，自动 @ 提问者）。',
    `- 要**主动**发（不等别人先问）：用 pwsh 跑本插件自带脚本 \`node "${script}" --target ${target} --text "正文"\`；`
      + '先加 `--dry` 看报文（不发送，退出码 2 属正常），确认无误再去掉。',
    '- `[push] 已发送` + 退出码 0 只说明 QQ 接口收下了，**不等于群里真出现了**；'
      + '要报「已送达」必须让用户确认看到。主动消息占平台配额，一次任务只发一条。',
    '- 主动推送里**不要**自己手拼 `<qqbot-at-user id="..."/>`：这条接口会直接拒'
      + '（`ApiError ... qqbot-at-user参数解析失败`，2026-12-02 实测；被动回复那条路径才认这个标签）。'
      + '要 @ 人就先说清限制，别拿别的写法硬凑。',
    '- 别用 `qqbot_send_file` 冒充发消息（它只能发已存在的本地文件）；'
      + '别碰其它网关项目里的 send 脚本——那条通道会把消息导去别的会话。',
  ].join('\n') + '\n\n';
}

/**
 * 跨会话交办的等待纪律。
 *
 * 来源：2026-12-02 实测翻车——把一个任务用 `session_send` 交给另一个会话，
 * 随后用 `wait_agent(240s)` 等回复。对面 7 秒就干完了，等待却一直挂到超时；
 * 它的回复是**这一轮结束后**作为普通消息进来的。
 * 根因是 `wait_agent` 的语义只覆盖「本会话 agent 树」的输入（子 agent 消息、
 * 完成通知、用户插话），压根不含跨会话回复——工具没坏，是用错了地方。
 * 无论 c2c 还是群，只要这个会话可能用 `session_send`，这条就得写进上下文。
 */
export function buildCrossSessionHint(): string {
  return [
    '[跨会话交办]',
    '- 用 `session_send` 把活交给别的会话后，本轮就结束，并说清还欠什么；'
      + '对方的回复会在**下一轮**作为普通消息进来，不需要也等不到。',
    '- **不要用 `wait_agent` 等跨会话回复**：它只等本会话 agent 树的输入'
      + '（子 agent 消息、完成通知、用户插话），拿它等 `session_send` 只会白等到超时'
      + '（2026-12-02 实测：对面 7 秒回完，等到 240 秒超时也没拿到）。'
      + '`wait_agent` 只用来等自己的子 agent。',
    '- 要确认对方回没回：读那个会话的 transcript（确定性），'
      + '或 `schedule_create` 起一次不阻塞的检查；不要阻塞本轮去等。',
  ].join('\n') + '\n\n';
}

/**
 * 群聊里的工具使用习惯。
 *
 * 来源是一次真实翻车：模型为了找 `openclaw.json` 直接 `glob` 了
 * `C:\Users\<用户名>`（递归全盘匹配），扫整个用户目录，30 秒限时到点报
 * `ToolTimeoutError: TOOL_TIMEOUT`。
 * 这类超时不是工具坏了，是搜索面太大——写进上下文比事后排查便宜。
 */
export function buildGroupWorkHint(): string {
  return [
    '[群聊工具习惯]',
    '- 找文件不要对 `C:\\`、`C:\\Users\\<用户>` 或磁盘根做全盘 glob/grep：单次工具调用有 30 秒上限，'
      + '扫整个用户目录必然超时。先从小目录开始，或直接问清路径。',
    '- 产物写在当前工作目录（本群专属目录），不要往 C 盘用户目录里堆文件。',
  ].join('\n') + '\n\n';
}

/**
 * 渲染单个媒体附件（image/video/file）的上下文行内容，不含列表前缀。
 * 当前消息与引用消息共用，保证附件格式统一。语音不在此处理（见 buildDynamicCtx）。
 */
function renderMediaLine(
  kind: Exclude<MediaKind, 'voice'>,
  filename: string | undefined,
  localPath: string | undefined,
  url: string | undefined,
  size: number | undefined,
): string {
  switch (kind) {
    case 'image':
      return localPath
        ? `Image: ${localPath}`
        : `Image: ${url ?? filename ?? 'image'}`;
    case 'video':
      return localPath
        ? `Video: ${localPath}`
        : `Video: ${filename ?? 'video'} (download failed)`;
    case 'file':
      return localPath
        ? `File: ${localPath}`
        : `File: ${filename ?? 'file'} (${formatFileSize(size ?? 0)})`;
  }
}

/**
 * Layer 5: 最终 agentBody 拼合
 */
function buildAgentBody(
  base: string,
  history: HistoryEntry[] | undefined,
  isGroup: boolean,
  wasMentioned: boolean,
): string {
  if (!isGroup || !wasMentioned || !history || history.length === 0) {
    return base;
  }

  const historyLines = history.map(h => {
    const name = h.senderName ?? shortSenderId(h.senderId);
    return `[${name} (${h.senderId})] ${h.content}`;
  });

  return [
    '[Chat history begins]',
    ...historyLines,
    '',
    '[Chat history ends]',
    '[Current message]',
    base,
  ].join('\n');
}

// ══════════════════════════════════════════════════════════════
// 辅助函数
// ══════════════════════════════════════════════════════════════

interface VoiceText {
  text: string;
  duration?: number;
  source: 'stt' | 'asr' | 'fallback';
}

function extractVoiceTexts(
  attachments?: RawAttachment[],
  processed?: ProcessedAttachment[],
  _logger?: Logger,
): VoiceText[] {
  const results: VoiceText[] = [];

  if (processed) {
    for (const pa of processed) {
      if (pa.type === 'voice' && pa.voiceText) {
        results.push({
          text: pa.voiceText,
          duration: pa.duration,
          source: pa.voiceSource ?? 'stt',
        });
      }
    }
  }

  if (results.length === 0 && attachments) {
    for (const att of attachments) {
      if (isVoiceContentType(att.content_type) && att.asr_refer_text) {
        results.push({
          text: att.asr_refer_text.trim(),
          source: 'asr',
        });
      }
    }
  }

  return results;
}

/**
 * 附件类型标签（Layer 1 用户消息主体里的轻量提示）。
 * 只标注「带了什么类型的附件」，去重；媒体本地路径在 buildDynamicCtx 提供。
 */
function buildAttachmentTags(attachments?: RawAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';

  const labels: Record<string, string> = {
    image: '[图片]',
    video: '[视频]',
    file: '[文件]',
  };

  const seen = new Set<string>();
  const tags: string[] = [];

  for (const att of attachments) {
    const kind = classifyContentType(att.content_type);
    if (kind === 'voice' || seen.has(kind)) continue;
    seen.add(kind);
    const label = labels[kind];
    if (label) tags.push(label);
  }

  return tags.join(' ');
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 发送者短标识长度（openid 前 N 位，无昵称时兜底） */
const SENDER_SHORT_ID_LEN = 8;

/** 无昵称时用 openid 前 N 位作为匿名标识 */
function shortSenderId(senderId: string): string {
  return senderId.slice(0, SENDER_SHORT_ID_LEN);
}
