/**
 * 入站事件日志（JSONL）：群里到底推了什么，在这里能原样看到。
 *
 * ## 为什么需要它
 *
 * 采集群成员 openid 的前提是「能看见平台推了什么」。本插件原来的日志只走
 * `logger.info(...)`（桌面端控制台），**不落盘、不带完整正文、openid 还是打码的**，
 * 事后排查只能去解 `session.v4.jsonl.zstd` —— 那是**加工过**的会话存档，
 * 原始 `mentions` / `author` 已经丢了。
 *
 * `seen-members.json`（名册）只留「谁说过话」的摘要（正文截断 60 字），
 * 回答不了「这条消息里 @ 了谁」「author 字段里还有什么」这类问题。
 *
 * 所以这里补一份**只追加、不加工**的原始事件流水：每条消息一行 JSON，
 * 正文不截断（上限 `MAX_TEXT`）、`mentions` 与 `author` 原样保留。
 *
 * ## 文件
 *
 * `~/.dsh-qqbot/inbound-YYYY-MM-DD.jsonl`（按本地日期滚动，一天一个文件）。
 *
 * ⚠️ 这里**存明文 openid 和完整正文**（名册也只记 openid，但正文是截断的）。
 * 它是排查与采集用的本机档案，和 `users.json` 同级信任；不要往外发。
 *
 * ## 挂在哪
 *
 * 挂在 `messageFilter` 之后、`accessPolicy` 之前（第 2.6 步）：
 * 被访问控制挡掉、被 @ 门控跳过、被策略丢弃的消息**都留痕** ——
 * 「日志层」与「处理层」本来就是两层（见 qqbot 指南 §1.2）。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PLUGIN_HOME } from "../shared/dirs.js";
import { normalizeMentions } from "../shared/mention-detect.js";
/** 正文保留长度（够排查与认人，又不会把长文灌进日志） */
export const MAX_TEXT = 4_000;
/** 单行 JSON 上限，超出就丢掉 `mentionsRaw` / `authorRaw` 再序列化 */
export const MAX_LINE = 16_000;
let _path;
function pad(n) {
    return String(n).padStart(2, '0');
}
/** 本地日期 `YYYY-MM-DD`（不要用 UTC：跨零点时会写到前一天的文件里） */
function localDay(now) {
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
/** 本地时间带偏移（`2026-11-26 10:19:28 +08:00`），排查时不用心算 */
function localStamp(now) {
    const off = -now.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return `${localDay(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} `
        + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
/** 日志文件路径（默认 `~/.dsh-qqbot/inbound-YYYY-MM-DD.jsonl`） */
export function inboundJournalPath(now = new Date()) {
    return _path ?? resolve(PLUGIN_HOME, `inbound-${localDay(now)}.jsonl`);
}
/** 覆盖文件路径（单测用；传 undefined 恢复默认） */
export function configureInboundJournal(filePath) {
    _path = filePath;
}
/** 恢复默认路径（单测隔离用） */
export function resetInboundJournal() {
    _path = undefined;
}
/** 消息 → 一行日志（纯函数，便于单测） */
export function toJournalEntry(appId, msg, now = new Date()) {
    const mentions = normalizeMentions(msg.mentions);
    const rawMentions = Array.isArray(msg.mentions) && msg.mentions.length > 0 ? msg.mentions : undefined;
    const authorRaw = msg.raw?.author;
    return {
        t: now.toISOString(),
        tLocal: localStamp(now),
        appId,
        kind: msg.kind ?? 'unknown',
        ev: msg.rawEventType ?? '',
        ...(msg.groupOpenid ? { group: msg.groupOpenid } : {}),
        sender: {
            openid: msg.senderId ?? '',
            ...(msg.senderName ? { name: msg.senderName } : {}),
            ...(msg.senderIsBot === undefined ? {} : { isBot: msg.senderIsBot }),
        },
        ...(msg.messageId ? { msgId: msg.messageId } : {}),
        ...(msg.timestamp ? { ts: msg.timestamp } : {}),
        text: (msg.content ?? '').slice(0, MAX_TEXT),
        mentions,
        ...(rawMentions ? { mentionsRaw: rawMentions } : {}),
        ...(authorRaw && typeof authorRaw === 'object' ? { authorRaw } : {}),
        attachments: Array.isArray(msg.attachments) ? msg.attachments.length : 0,
    };
}
/**
 * 追加一行。**永不抛异常**：日志写不进去不能影响消息流。
 *
 * @returns 是否写入成功
 */
export function appendInbound(entry) {
    const file = inboundJournalPath(new Date(entry.t));
    try {
        mkdirSync(dirname(file), { recursive: true });
        let line = `${JSON.stringify(entry)}\n`;
        if (line.length > MAX_LINE) {
            const { mentionsRaw, authorRaw, ...rest } = entry;
            void mentionsRaw;
            void authorRaw;
            line = `${JSON.stringify({ ...rest, truncated: true })}\n`;
        }
        appendFileSync(file, line, 'utf8');
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 中间件：每条入站消息写一行。
 *
 * 与处理结果无关（挡掉的、跳过的都记），所以挂在访问控制**之前**。
 */
export function inboundJournaler(appId, logger) {
    let warned = false;
    return async (ctx, next) => {
        try {
            const msg = ctx.message;
            if (msg && typeof msg === 'object') {
                const ok = appendInbound(toJournalEntry(appId, msg));
                if (!ok && !warned) {
                    warned = true;
                    logger.warn(`im-qqbot: 入站日志写入失败（后续不再提示）：${inboundJournalPath()}`);
                }
            }
        }
        catch {
            /* 记日志失败绝不影响消息处理 */
        }
        await next();
    };
}
//# sourceMappingURL=inbound-journal.js.map