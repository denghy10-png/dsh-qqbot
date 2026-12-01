import { randomUUID } from 'node:crypto';
import { decodeButtonData } from "./button-utils.js";
import { buildApprovalKeyboard, buildApprovalText } from "./approval-renderer.js";
const COMMAND_CLIP = 500;
/**
 * 从 session log 按 callId 找回被 gate 的命令（审批请求本身不重复携带 arguments）。
 * 对齐 TUI/web 的 `commandOf` 语义。
 */
function commandOf(req) {
    if (req.callId === undefined)
        return undefined;
    // 审批请求可能来自没有 live session 的上下文（例如跨进程/投影后的 Agent），
    // 此时只是拿不到命令原文，不能因此让整个审批失败。
    const events = req.agent.session?.snapshotEvents?.();
    if (!Array.isArray(events))
        return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (!event || event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (String(data?.callId) !== String(req.callId))
            continue;
        const raw = data?.arguments;
        if (typeof raw !== 'string')
            return undefined;
        try {
            const parsed = JSON.parse(raw);
            if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
                const command = parsed.command;
                if (typeof command === 'string')
                    return command;
            }
        }
        catch {
            // 非 JSON，回退到原始字符串
        }
        return raw.length <= COMMAND_CLIP ? raw : `${raw.slice(0, COMMAND_CLIP)}…`;
    }
    return undefined;
}
export class ApprovalChannel {
    pending = new Map();
    manager;
    sender;
    logger;
    config;
    constructor(manager, sender, config, logger) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
    }
    /**
     * 注册 approval/request waterfall answerer。
     *
     * 不再探测 approval 服务是否已挂载：它是 optional peer，挂载时机可能晚于
     * 本插件的 apply，一次性探测失败会让通道永久失效。监听事件本身不依赖服务
     * 存在——服务就绪后请求自然经过同一条瀑布，未挂载时不会有请求到达。
     *
     * `global` 是必需的：approval/request 按 agent 作用域派发，根作用域注册的
     * 监听器不带 global 会被作用域过滤掉。
     */
    install(ctx) {
        const self = this;
        ctx.on('approval/request', (req, next) => {
            const request = req;
            const nextFn = next;
            const record = self.manager.findBySessionId(request.agent.id);
            // 出口跟入口：只有「本轮由 QQ 发起」才把审批弹到 QQ；桌面/终端回合一律走 nextFn()。
            // 归属看 `turnEchoOf`（记录被回收后仍有效），缺失时退回 `record.echoToQQ`；
            // 必须要求 `=== true`——`!== false` 会把「没有记录/未标记」的桌面回合也弹到手机上
            // （2026-11-30 与提问通道同一处修）。
            const echo = self.manager.turnEchoOf?.(request.agent.id) ?? record?.echoToQQ;
            if (record !== undefined && echo === true)
                return self.park(record, request);
            return nextFn();
        }, { global: true, prepend: true });
        this.logger.info('im-qqbot: QQ approval channel installed');
    }
    /** 该会话是否有待批审批（闲置回收据此跳过） */
    hasPending(sessionKey) {
        return this.pending.has(sessionKey);
    }
    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */
    cancelPending(sessionKey) {
        const entry = this.pending.get(sessionKey);
        if (!entry)
            return;
        this.pending.delete(sessionKey);
        this.removeAbort(entry);
        entry.resolve('cancelled');
    }
    /** 按钮点击决策：解码 button_data，校验点击者授权，settle pending 审批 */
    handleInteraction(event) {
        const peerId = event.group_openid ?? event.user_openid;
        if (!peerId)
            return false;
        const scope = event.group_openid ? 'group' : 'c2c';
        const record = this.manager.getSessionRecord(scope, peerId);
        if (!record)
            return false;
        const entry = this.pending.get(record.sessionKey);
        if (!entry)
            return false;
        const data = event.data?.resolved?.button_data;
        if (!data)
            return false;
        const button = decodeButtonData(data);
        if (!button || button.t !== 'approval')
            return false;
        // nonce 必须匹配 pending：旧卡片/其它会话的卡片点击不 settle（#94-3）
        if (button.n !== entry.nonce) {
            this.logger.warn(`im-qqbot: approval button nonce mismatch: key=${record.sessionKey}`);
            return false;
        }
        // 点击者鉴权分两个命名空间，不能一把尺子量：
        // - 群内点击：`group_member_openid` 是「该群内的成员标识」。拿 `access.c2cAllow`
        //   比对是错的——那是 C2C 私聊名单，两套字符串永不相等，`c2cMode=allowlist` 下
        //   会把**所有**正确的群内审批点击拒掉，审批只能干等到 `askTimeoutMs`（默认 30 分钟）。
        //   群声明且开着成员门控（`memberGate !== false`）时，按该群的登记判定；没声明/未开门控
        //   沿用旧行为，交给 gateway 的 `authorizeInteraction(tier=admin)` 兜底。
        // - 私聊点击：继续按 C2C 名单收口（挡住把卡片转发给别人点）。
        // 两路都保留 fail-closed：身份取不到直接拒绝。
        const clicker = event.group_member_openid ?? event.user_openid;
        if (!clicker) {
            this.logger.warn(`im-qqbot: approval button rejected (missing clicker identity): key=${record.sessionKey}`);
            return false;
        }
        if (event.group_member_openid !== undefined) {
            const groupOpenid = event.group_openid;
            const decl = groupOpenid !== undefined ? this.config.access.groups?.[groupOpenid] : undefined;
            if (decl !== undefined && decl.memberGate !== false
                && decl.users?.[event.group_member_openid] === undefined) {
                this.logger.warn(`im-qqbot: approval button rejected (unregistered group member): key=${record.sessionKey} group=${groupOpenid}`);
                return false;
            }
        }
        else if (this.config.access.c2cMode === 'allowlist'
            && !this.config.access.c2cAllow.includes(clicker)) {
            this.logger.warn(`im-qqbot: approval button rejected (clicker not allowlisted): user=${clicker} key=${record.sessionKey}`);
            return false;
        }
        this.pending.delete(record.sessionKey);
        this.removeAbort(entry);
        entry.resolve(button.d === 'allow' ? 'allowed-once' : 'rejected');
        return true;
    }
    /** 走 QQ 通道：发审批消息 + 挂起 Promise，等待用户决策 */
    async park(record, request) {
        const key = record.sessionKey;
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败
        if (request.signal?.aborted)
            return 'cancelled';
        const command = commandOf(request);
        const nonce = randomUUID().slice(0, 8);
        try {
            await this.sender.sendMarkdown(record.replyTarget, buildApprovalText(request, command), { keyboard: buildApprovalKeyboard(nonce) });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.error(`im-qqbot: approval send failed key=${key}: ${msg}`);
            return 'unavailable'; // 无法呈现审批，fail-closed
        }
        return new Promise((resolve) => {
            const entry = { record, request, resolve, nonce };
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(key) !== entry)
                        return;
                    this.pending.delete(key);
                    resolve('cancelled');
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            this.pending.set(key, entry);
            this.logger.info(`im-qqbot: approval sent to QQ, waiting for decision key=${key}`);
        });
    }
    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
//# sourceMappingURL=approval-channel.js.map