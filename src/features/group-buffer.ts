/**
 * 群内「被 @ 之前」的消息缓冲（文本 + 附件元数据）
 *
 * ## 为什么需要
 *
 * SDK 的 `historyBuffer` 会把未被 @ 的群消息记进环形缓冲，但它只存纯文本
 * （`{senderId, senderName, content, timestamp, messageId}`），**不存附件**。
 * 于是「有人先发了一张图 / 一个文件，再 @bot 问这是什么」这种最常见的用法，
 * 模型只看得到文本，看不到那张图 —— 附件信息在到达 `attachmentProcessor`
 * 之前就已经丢了（它在 @门控之后才跑，未 @ 的消息根本走不到那里）。
 *
 * 这一层在 @门控**之前**把每条群消息（含附件原始 url）记下来，等真的被 @ 时
 * 再按需下载最近 N 条（N = 该群 `historyLimit`，默认 10）里的附件，交给
 * `buildDynamicCtx` 渲染成模型能读的本地路径。
 *
 * ## 设计取舍
 *
 * - **只存元数据、不存字节**：缓冲期不下载，避免每张图都落盘；被 @ 时才下载。
 * - **条数 = 该群 historyLimit**：与文本缓冲同源，保证「模型看到的文本条数」
 *   与「能取回的附件条数」一致，不会出现文本有 10 条、附件只覆盖 3 条。
 * - **附件数上限**：一次最多下载 `MAX_FILES` 个附件（默认 6），防止有人连发
 *   几十张图把一轮变成几十次下载；超出的只保留文字描述。
 * - **回复后清空**：与 `clearGroupHistory` 同步清理，避免下一轮 @ 重复组包。
 */
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { downloadMediaAttachments, type DownloadedFile } from '../transport/attachment.ts';
import { historyGroupKey } from './history-store.ts';
import type { MediaConfig } from '../config.ts';
import type { Logger, RawAttachment } from '../types.ts';

/** 缓冲里的一条群消息（附件保留原始 url，等被 @ 时才下载） */
export interface BufferedGroupMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  content: string;
  timestamp: number;
  attachments: RawAttachment[];
}

/** 单轮最多为该群历史下载的附件数 */
export const MAX_HISTORY_FILES = 6;

/** 每条历史消息参与渲染的正文长度上限 */
const SNIPPET_LIMIT = 60;

/** 群 key → 消息环形缓冲 */
const buffers = new Map<string, BufferedGroupMessage[]>();

/** 记录一条群消息（按 messageId 去重，超出 limit 丢最旧的） */
export function recordGroupMessage(
  appId: string,
  groupOpenid: string,
  entry: BufferedGroupMessage,
  limit: number,
): void {
  if (!groupOpenid || limit <= 0) return;
  const key = historyGroupKey(appId, groupOpenid);
  const buf = buffers.get(key) ?? [];
  if (buf.some((e) => e.messageId === entry.messageId)) return;
  buf.push(entry);
  if (buf.length > limit) buf.splice(0, buf.length - limit);
  buffers.set(key, buf);
}

/** 取最近的群消息（oldest → newest，排除当前这条） */
export function recentGroupMessages(
  appId: string,
  groupOpenid: string,
  limit: number,
  excludeMessageId?: string,
): BufferedGroupMessage[] {
  if (!groupOpenid || limit <= 0) return [];
  const buf = buffers.get(historyGroupKey(appId, groupOpenid)) ?? [];
  const filtered = excludeMessageId ? buf.filter((e) => e.messageId !== excludeMessageId) : buf;
  return filtered.slice(-limit);
}

/** 清空某群的消息缓冲（回复后与 clearGroupHistory 一起调用） */
export function clearGroupMessages(appId: string, groupOpenid: string): void {
  buffers.delete(historyGroupKey(appId, groupOpenid));
}

/** 清空全部缓冲（测试用） */
export function resetGroupMessages(): void {
  buffers.clear();
}

/** 单条历史消息的渲染结果（已下载的附件 + 正文摘要） */
export interface GroupHistoryItem {
  entry: BufferedGroupMessage;
  files: DownloadedFile[];
  /** 有附件但因超出预算/下载失败没拿到本地文件 */
  skipped: number;
}

/**
 * 把「被 @ 之前」的群消息整理成可注入模型的形式。
 *
 * 只返回**带附件**的消息：纯文本已经由 `historyBuffer` 注入，重复渲染只会浪费
 * 上下文、并让模型误以为同一句话说两遍。
 */
export async function hydrateGroupHistory(
  appId: string,
  groupOpenid: string,
  currentMessageId: string,
  limit: number,
  media: MediaConfig,
  logger: Logger,
  maxFiles: number = MAX_HISTORY_FILES,
): Promise<GroupHistoryItem[]> {
  const entries = recentGroupMessages(appId, groupOpenid, limit, currentMessageId);
  const withFiles = entries.filter((e) => e.attachments.length > 0);
  if (withFiles.length === 0) return [];

  let budget = media.enabled ? maxFiles : 0;
  const out: GroupHistoryItem[] = [];

  for (const entry of withFiles) {
    if (budget <= 0) {
      out.push({ entry, files: [], skipped: entry.attachments.length });
      continue;
    }
    const slice = entry.attachments.slice(0, budget);
    const files = await downloadMediaAttachments(slice, media, logger);
    budget -= slice.length;
    out.push({
      entry,
      files,
      skipped: entry.attachments.length - slice.length + (slice.length - files.length),
    });
  }

  logger.debug(
    `im-qqbot: 群历史附件 group=${groupOpenid} 消息 ${withFiles.length} 条 / 下载 ${out.reduce((n, i) => n + i.files.length, 0)} 个`,
  );
  return out;
}

/** 正文摘要（压掉换行，超长截断） */
export function historySnippet(content: string): string {
  const flat = (content ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= SNIPPET_LIMIT) return flat;
  return `${flat.slice(0, SNIPPET_LIMIT)}…`;
}

/**
 * 录制中间件 —— 必须挂在 @门控**之前**。
 *
 * 未 @ 的群消息在这一层就被记下（附件 url 原样保存），@门控之后即使 `stop()`
 * 也不影响已记录的内容。
 */
export function groupHistoryRecorder(
  appId: string,
  resolveLimit: (ctx: MiddlewareContext) => number,
  logger: Logger,
) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    const msg = ctx.message as unknown as {
      kind?: string;
      groupOpenid?: string;
      senderId?: string;
      senderName?: string;
      content?: string;
      messageId?: string;
      timestamp?: string;
      attachments?: RawAttachment[];
    };

    if (msg.kind === 'group' && msg.groupOpenid && msg.messageId) {
      try {
        recordGroupMessage(
          appId,
          msg.groupOpenid,
          {
            messageId: msg.messageId,
            senderId: msg.senderId ?? '',
            senderName: msg.senderName,
            content: msg.content ?? '',
            timestamp: Date.parse(msg.timestamp ?? '') || Date.now(),
            attachments: msg.attachments ?? [],
          },
          resolveLimit(ctx),
        );
      } catch (err) {
        logger.warn(`im-qqbot: 群历史附件记录失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    await next();
  };
}
