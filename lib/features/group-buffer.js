import { downloadMediaAttachments } from "../transport/attachment.js";
import { historyGroupKey } from "./history-store.js";
/** 单轮最多为该群历史下载的附件数 */
export const MAX_HISTORY_FILES = 6;
/** 每条历史消息参与渲染的正文长度上限 */
const SNIPPET_LIMIT = 60;
/** 群 key → 消息环形缓冲 */
const buffers = new Map();
/** 记录一条群消息（按 messageId 去重，超出 limit 丢最旧的） */
export function recordGroupMessage(appId, groupOpenid, entry, limit) {
    if (!groupOpenid || limit <= 0)
        return;
    const key = historyGroupKey(appId, groupOpenid);
    const buf = buffers.get(key) ?? [];
    if (buf.some((e) => e.messageId === entry.messageId))
        return;
    buf.push(entry);
    if (buf.length > limit)
        buf.splice(0, buf.length - limit);
    buffers.set(key, buf);
}
/** 取最近的群消息（oldest → newest，排除当前这条） */
export function recentGroupMessages(appId, groupOpenid, limit, excludeMessageId) {
    if (!groupOpenid || limit <= 0)
        return [];
    const buf = buffers.get(historyGroupKey(appId, groupOpenid)) ?? [];
    const filtered = excludeMessageId ? buf.filter((e) => e.messageId !== excludeMessageId) : buf;
    return filtered.slice(-limit);
}
/** 清空某群的消息缓冲（回复后与 clearGroupHistory 一起调用） */
export function clearGroupMessages(appId, groupOpenid) {
    buffers.delete(historyGroupKey(appId, groupOpenid));
}
/** 清空全部缓冲（测试用） */
export function resetGroupMessages() {
    buffers.clear();
}
/**
 * 把「被 @ 之前」的群消息整理成可注入模型的形式。
 *
 * 只返回**带附件**的消息：纯文本已经由 `historyBuffer` 注入，重复渲染只会浪费
 * 上下文、并让模型误以为同一句话说两遍。
 */
export async function hydrateGroupHistory(appId, groupOpenid, currentMessageId, limit, media, logger, maxFiles = MAX_HISTORY_FILES) {
    const entries = recentGroupMessages(appId, groupOpenid, limit, currentMessageId);
    const withFiles = entries.filter((e) => e.attachments.length > 0);
    if (withFiles.length === 0)
        return [];
    let budget = media.enabled ? maxFiles : 0;
    const out = [];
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
    logger.debug(`im-qqbot: 群历史附件 group=${groupOpenid} 消息 ${withFiles.length} 条 / 下载 ${out.reduce((n, i) => n + i.files.length, 0)} 个`);
    return out;
}
/** 正文摘要（压掉换行，超长截断） */
export function historySnippet(content) {
    const flat = (content ?? '').replace(/\s+/g, ' ').trim();
    if (flat.length <= SNIPPET_LIMIT)
        return flat;
    return `${flat.slice(0, SNIPPET_LIMIT)}…`;
}
/**
 * 录制中间件 —— 必须挂在 @门控**之前**。
 *
 * 未 @ 的群消息在这一层就被记下（附件 url 原样保存），@门控之后即使 `stop()`
 * 也不影响已记录的内容。
 */
export function groupHistoryRecorder(appId, resolveLimit, logger) {
    return async (ctx, next) => {
        const msg = ctx.message;
        if (msg.kind === 'group' && msg.groupOpenid && msg.messageId) {
            try {
                recordGroupMessage(appId, msg.groupOpenid, {
                    messageId: msg.messageId,
                    senderId: msg.senderId ?? '',
                    senderName: msg.senderName,
                    content: msg.content ?? '',
                    timestamp: Date.parse(msg.timestamp ?? '') || Date.now(),
                    attachments: msg.attachments ?? [],
                }, resolveLimit(ctx));
            }
            catch (err) {
                logger.warn(`im-qqbot: 群历史附件记录失败: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        await next();
    };
}
//# sourceMappingURL=group-buffer.js.map