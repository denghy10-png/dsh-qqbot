import { parseAnswer } from "./answer-parser.js";
import { buildCommandKeyboard, buildKeyboard, CMD_TOKENS, formatQuestion } from "./question-renderer.js";
import { decodeButtonData } from "./button-utils.js";
import { appendQuestionDiag } from "./question-diag.js";
import { forgetCachedReplyId, getCachedReplyIds } from "../transport/msgid-cache.js";
// ── 错误语义（对齐 dsh-user-questions 的 UserQuestionError code 约定） ──
/** 问答中断错误码：上层（如 plan-mode）按 code 区分「用户未作答」与普通发送/网络错误 */
const ASK_ABORTED = 'ASK_ABORTED';
/**
 * 挂载重试参数：冷启动时插件装配顺序不保证，`userQuestions` 可能晚于本插件注册。
 *
 * 旧实现只 `ctx.get('userQuestions')` 取一次，取不到就打一条 warn 然后**永久禁用**整条
 * 通道——表现就是提问静默走桌面端弹卡、QQ 侧毫无反应（2026-11-29 实测：入站有新鲜
 * msg_id、qqbot 在线，卡片仍然只到桌面端）。所以这里改成等到服务出现再挂。
 */
const WIRE_INTERVAL_MS = 500;
const WIRE_ATTEMPTS = 120; // 约 60 秒
class QuestionChannelError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.code = code;
        this.name = 'QuestionChannelError';
    }
}
/**
 * 首题没发出去（网络/keyboard 被拒/主动推送无权限）。
 *
 * 与中止类错误（取消/超时/abort）严格区分：只有它才允许退回宿主默认 provider，
 * 因为此时 QQ 侧什么都没发生，退回桌面端不算「重复提问」。后续题发失败不能退回，
 * 那会把已经答了一半的答案丢掉。
 */
export class QuestionDeliveryError extends Error {
    constructor(message) {
        super(message);
        this.name = 'QuestionDeliveryError';
    }
}
export class QuestionChannel {
    /** 「这张卡已经答过了」提示的节流窗口：连点两下不该收到两条提示 */
    static STALE_NOTICE_INTERVAL_MS = 30_000;
    pending = new Map();
    /** sessionKey → pending 键（sessionId），供 cancelPending/evictor 用 */
    keyIndex = new Map();
    /** 「scope:peerId」→ 上次发「已答过」提示的时间戳 */
    staleNoticedAt = new Map();
    uq;
    origAsk;
    /** 等服务出现期间的重试定时器 */
    wireTimer;
    /** waterfall answerer 的注销函数（uninstall 时调用） */
    answererOff;
    manager;
    sender;
    config;
    logger;
    heartbeat;
    constructor(manager, sender, config, logger, heartbeat) {
        this.manager = manager;
        this.sender = sender;
        this.config = config;
        this.logger = logger;
        this.heartbeat = heartbeat;
    }
    /**
     * 挂载提问通道。两条路并行，互为兜底：
     *
     * 1. **waterfall answerer**（`user-questions/request` + prepend）：事件监听不依赖
     *    `userQuestions` 服务是否已注册，装配顺序无关，`prepend` 让本通道排在桌面端
     *    answerer 之前。与 `approval-channel` 用的是同一套机制。
     * 2. **包装 `userQuestions.ask`**：抢在所有 answerer 之前（连桌面端也不会看到
     *    QQ 会话的提问）。服务可能晚于本插件注册，所以取不到就重试而不是放弃。
     *
     * 两条路都拦到同一个请求时只有先命中的那条会执行（ask 包装在 dispatch 之前
     * 就把请求接管了），不会重复发卡片。
     */
    install(ctx) {
        this.installAnswerer(ctx);
        if (this.uq || this.wireTimer)
            return;
        if (this.tryWire(ctx))
            return;
        appendQuestionDiag('wire', { ok: false, reason: 'service-absent', retryMs: WIRE_INTERVAL_MS });
        let attempts = 0;
        this.wireTimer = setInterval(() => {
            attempts += 1;
            if (this.tryWire(ctx)) {
                this.clearWireTimer();
                return;
            }
            if (attempts >= WIRE_ATTEMPTS) {
                this.clearWireTimer();
                appendQuestionDiag('wire', { ok: false, reason: 'gave-up', attempts });
                this.logger.warn('[QUESTION] userQuestions 服务一直未出现，ask 包装未挂上（answerer 兜底仍在）');
            }
        }, WIRE_INTERVAL_MS);
        this.wireTimer.unref?.();
        this.logger.warn('[QUESTION] userQuestions 尚未就绪，已开始重试挂载（不再一次性禁用通道）');
    }
    /**
     * 注册 waterfall answerer：不依赖服务实例，服务缺席/装配顺序都可能救回来。
     * 非 QQ 会话一律 `next()` 交回桌面端 answerer。
     */
    installAnswerer(ctx) {
        if (this.answererOff || typeof ctx.on !== 'function') {
            if (typeof ctx.on !== 'function')
                appendQuestionDiag('wire', { ok: false, reason: 'ctx.on-missing' });
            return;
        }
        const self = this;
        const off = ctx.on('user-questions/request', (async (req, next) => {
            const request = req;
            const sessionId = request?.agent?.id;
            const entry = sessionId ? self.locate(sessionId) : undefined;
            appendQuestionDiag('route', {
                via: 'waterfall',
                sessionId,
                routed: entry !== undefined,
                questions: request?.questions?.length ?? 0,
            });
            if (!entry)
                return next();
            try {
                return await self.askViaQQ(entry, request);
            }
            catch (err) {
                // 首题没发出去（QQ 侧什么都没发生）→ 交回桌面端 answerer，别让这轮工作失败
                if (err instanceof QuestionDeliveryError) {
                    appendQuestionDiag('route', { via: 'waterfall', sessionId, deliverFailed: err.message.slice(0, 200) });
                    self.logger.warn(`[QUESTION] QQ 侧投递失败，本次提问退回宿主默认 provider: ${err.message}`);
                    return next();
                }
                throw err;
            }
        }), { global: true, prepend: true });
        this.answererOff = typeof off === 'function' ? off : undefined;
        appendQuestionDiag('wire', { answerer: true });
        this.logger.info('im-qqbot: QQ question answerer registered (user-questions/request)');
    }
    /** 取到服务就挂 patch；返回是否已挂上 */
    tryWire(ctx) {
        let uq;
        try {
            uq = ctx.get('userQuestions');
        }
        catch {
            uq = undefined;
        }
        // ctx.get 依赖服务在 fiber 链上已声明；直接读属性再试一次，两条路都拿不到才算没就绪
        if (!uq) {
            try {
                uq = ctx.userQuestions;
            }
            catch {
                uq = undefined;
            }
        }
        if (!uq)
            return false;
        if (uq.__qqQuestionPatched) {
            this.uq = uq; // 已被本进程挂过（多实例/重载）：直接复用
            return true;
        }
        if (typeof uq.ask !== 'function') {
            this.logger.warn('[QUESTION] userQuestions.ask 不是函数，等待下一轮重试');
            return false;
        }
        const self = this;
        this.origAsk = uq.ask.bind(uq);
        uq.ask = async function qqRoutedAsk(request) {
            const sessionId = request?.agent?.id;
            const entry = sessionId ? self.locate(sessionId) : undefined;
            appendQuestionDiag('route', {
                sessionId,
                routed: entry !== undefined,
                questions: request?.questions?.length ?? 0,
                scope: entry?.scope,
                peer: entry?.peerId ? entry.peerId.slice(0, 8) : undefined,
                hasMsgId: entry?.replyTarget?.msgId !== undefined || entry?.replyTarget?.eventId !== undefined,
            });
            if (entry) {
                try {
                    return await self.askViaQQ(entry, request);
                }
                catch (err) {
                    // 首题投递失败（QQ 侧没发生任何事）→ 退回宿主默认 provider：
                    // 桌面端弹卡至少不会让这一轮工作挂掉。用户取消/超时/abort 仍然原样抛出。
                    if (err instanceof QuestionDeliveryError) {
                        appendQuestionDiag('route', { sessionId, deliverFailed: err.message.slice(0, 200) });
                        self.logger.warn(`[QUESTION] QQ 侧投递失败，本次提问退回宿主默认 provider: ${err.message}`);
                        return self.origAsk(request);
                    }
                    throw err;
                }
            }
            self.logger.warn(`[QUESTION] 未路由到 QQ（sessionId=${sessionId ?? '空'}），本次提问退回宿主默认 provider`);
            return self.origAsk(request);
        };
        Object.defineProperty(uq, '__qqQuestionPatched', { value: true, configurable: true, enumerable: false });
        this.uq = uq;
        appendQuestionDiag('wire', { ok: true });
        this.logger.info('im-qqbot: QQ question channel installed');
        return true;
    }
    clearWireTimer() {
        if (this.wireTimer) {
            clearInterval(this.wireTimer);
            this.wireTimer = undefined;
        }
    }
    uninstall() {
        this.clearWireTimer();
        try {
            this.answererOff?.();
        }
        catch {
            /* 注销失败不影响卸载其余部分 */
        }
        this.answererOff = undefined;
        if (this.uq && this.origAsk) {
            this.uq.ask = this.origAsk;
            delete this.uq.__qqQuestionPatched;
            this.uq = undefined;
            this.origAsk = undefined;
        }
        for (const [, entry] of this.pending) {
            this.clearTimer(entry);
            this.removeAbort(entry);
            entry.reject(new QuestionChannelError('QQ question channel was unloaded before the user answered', ASK_ABORTED));
        }
        this.pending.clear();
        this.keyIndex.clear();
    }
    /** 会话被删除时清理其待答问题（闲置回收不调用：见 IdleEvictor 守卫） */
    cancelPending(sessionKey) {
        const id = this.keyIndex.get(sessionKey) ?? sessionKey;
        const entry = this.pending.get(id);
        if (!entry)
            return;
        this.drop(entry);
        entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
    }
    /** 该会话是否有待答问题（闲置回收据此跳过，避免把正在等答案的会话拆掉） */
    hasPending(sessionKey) {
        const id = this.keyIndex.get(sessionKey) ?? sessionKey;
        return this.pending.has(id);
    }
    /**
     * 挂载诊断：宿主没有可读的运行日志，`/bot-status` 靠这个暴露「通道到底挂上没有」。
     *
     * - `wired`：`userQuestions.ask` 是否已被包装（最强拦截，优先于所有 answerer）
     * - `answerer`：`user-questions/request` 兜底监听器是否注册成功
     * 两者都为 false 时，内部提问只会走桌面端弹卡，QQ 侧收不到卡片。
     */
    diagnostics() {
        return {
            wired: this.uq !== undefined,
            answerer: this.answererOff !== undefined,
            retrying: this.wireTimer !== undefined,
            pending: this.pending.size,
        };
    }
    /**
     * 入站文本作答：该会话若有待答问题且本条消息有文本，解析为答案并推进。
     *
     * @param senderId 本条消息的发送者。传入且与挂起时的 `askerId` 不符时不接管——
     *   返回 false 让这条消息走常规流程。不传则不做限制（旧调用点/测试替身）。
     */
    tryAnswer(scope, peerId, text, senderId) {
        const id = this.pendingKey(scope, peerId);
        if (!id)
            return false;
        const entry = this.pending.get(id);
        if (!entry)
            return false;
        // 只认这轮问题的发起者：同群其他人发文字不能替提问者答题或 /cancel。
        // 身份对不上就交还给常规流程（他的消息照常处理，不是被吞掉）。
        if (entry.askerId !== undefined && senderId !== undefined && entry.askerId !== senderId) {
            this.logger.warn('im-qqbot: 忽略非提问者的文字作答（不接管该消息）');
            return false;
        }
        if (!text)
            return false; // 纯图片/表情等：继续等待，消息走常规流程
        const current = entry.request.questions[entry.index];
        if (!current)
            return false;
        // 指令型按钮（action.type 2）点击后平台把 data 当用户消息发回来：
        // 动作令牌在这里翻译成对应动作，不能当成「自定义答案」。
        const token = text.trim();
        switch (token) {
            case CMD_TOKENS.skip:
                this.advance(entry, { id: current.id, selected: [] });
                return true;
            case CMD_TOKENS.cancel:
                this.cancelAsk(entry);
                return true;
            case CMD_TOKENS.custom:
                // 已不再发「自定义」按钮（直接回文字就是自定义答案），此分支只服务旧卡片
                void this.sendTo(entry, '✏️ 请直接回复你的答案（发文字即可）。').catch(() => { });
                return true;
            default:
                break;
        }
        // 文字作答一律按「自定义答案」解析：用户没点按钮，就是在给出自己的说法
        // （纯编号如 "1" 会被 parseAnswer 还原成选项，指令型选项按钮走的就是这条路）
        const answer = parseAnswer(current, text);
        this.advance(entry, answer);
        return true;
    }
    /** 按钮点击作答：解码 button_data，推进状态机或执行动作 */
    handleInteraction(event) {
        const peerId = event.group_openid ?? event.user_openid;
        if (!peerId)
            return false;
        const scope = event.group_openid ? 'group' : 'c2c';
        const rawData = event.data?.resolved?.button_data;
        const decoded = rawData ? decodeButtonData(rawData) : undefined;
        // 不是问答按钮的点击直接放行给其它通道（审批/接管）
        if (decoded === undefined || decoded.t !== 'question')
            return false;
        // 先按题目 id 精确定位：当前会话与「另一会话」可能各有一张待答卡片，
        // 点哪张答哪张，不能靠「当前绑定会话」去猜（2026-11-29）
        const key = this.pendingKey(scope, peerId);
        const entry = this.pendingByQuestionId(scope, peerId, decoded.q)
            ?? (key === undefined ? undefined : this.pending.get(key));
        if (!entry) {
            // 卡片已结算（答过了/超时/取消）后再点：以前静默返回 false，用户在 QQ 侧
            // 只看到「点了没反应」，分不清是没送达还是被忽略。这里给一条节流提示。
            this.noticeStaleClick(scope, peerId);
            appendQuestionDiag('interaction', { scope, peer: peerId.slice(0, 8), q: decoded.q, matched: false, reason: 'no-pending' });
            return false;
        }
        const button = decoded;
        const current = entry.request.questions[entry.index];
        if (!current)
            return false;
        // 校验按钮归属题：旧题按钮在新题推进后被点击（误点/延迟事件），
        // 其 q 不等于当前题 id，直接忽略，避免错位映射到当前题选项。
        if (button.q !== current.id) {
            this.noticeStaleClick(scope, peerId);
            appendQuestionDiag('interaction', { scope, peer: peerId.slice(0, 8), q: button.q, matched: false, reason: 'question-mismatch' });
            return false;
        }
        appendQuestionDiag('interaction', { scope, peer: peerId.slice(0, 8), q: button.q, matched: true });
        if (button.a) {
            switch (button.a) {
                case 'custom':
                    // 同 tryAnswer：旧卡片兼容分支，新卡片不再有「自定义」按钮
                    void this.sendTo(entry, '✏️ 请直接回复你的答案（发文字即可）。').catch(() => { });
                    return true;
                case 'skip':
                    // 同选项按钮：是否最后一题要在 advance 之前判定
                    if (this.isLastQuestion(entry)) {
                        this.advance(entry, { id: current.id, selected: [] });
                        void this.sendTo(entry, '✅ 已跳过本题（收到，继续处理…）');
                        return true;
                    }
                    this.advance(entry, { id: current.id, selected: [] });
                    return true;
                case 'cancel':
                    this.cancelAsk(entry);
                    return true;
                default:
                    return false;
            }
        }
        const idx = button.i;
        if (typeof idx !== 'number')
            return false;
        const opts = current.options ?? [];
        if (idx < 0 || idx >= opts.length)
            return false;
        // 最后一题答完就没人再发东西了，模型接着干活可能很久——必须马上给一条回执，
        // 否则用户看到的就是「点完按钮毫无反应」（2026-11-29 用户反馈的原话）。
        // 注意：判定必须在 advance 之前，advance 会把 index 推进一格。
        const last = this.isLastQuestion(entry);
        this.advance(entry, { id: current.id, selected: [opts[idx].label] });
        if (last)
            void this.sendTo(entry, `✅ 已选 ${idx + 1}（收到，继续处理…）`);
        return true;
    }
    /** 当前题是不是最后一题（答完就轮到模型继续说话，不会再有下一张卡片） */
    isLastQuestion(entry) {
        return entry.index >= entry.request.questions.length - 1;
    }
    // ── 绑定与投递 ──
    /**
     * sessionId → 可投递目标。
     *
     * 只有连 scope/peerId 都反查不到时才返回 undefined（那时确实无处可发，退回原 provider）。
     * 缺被动回复 id 不算「无处可发」：构造无 id 目标让发送层降级成主动推送。
     */
    locate(sessionId) {
        const live = this.manager.findBySessionId(sessionId);
        // 出口跟入口：只有「本轮由 QQ 发起」（`beginTurn` 在 turn/start 写下的归属）才把提问发到 QQ。
        // 记录被回收后仍可判——`turnEchoOf` 记着最近一回合的归属；都没有则当「不是 QQ」。
        //
        // 不能用 `echoToQQ === false` 判断：没有活记录时它是 undefined——`findBySessionId` 落空，
        // 但下面的 `resolveBinding` 仍能凭持久绑定反查出 scope/peer，于是桌面回合的提问被投到手机上
        // （2026-11-30 10:15 实测：本会话 `session-1a2b3c4d…` 的 ask_user_question 只出现在 QQ，
        // 桌面端一片空白，diag 里是 `turn mode=no-record` + `route routed:true`）。
        const echo = this.manager.turnEchoOf?.(sessionId) ?? live?.echoToQQ;
        if (echo !== true)
            return undefined;
        const binding = this.manager.resolveBinding?.(sessionId);
        const scope = live?.scope ?? binding?.scope;
        const peerId = binding?.peerId ?? this.peerOf(live ?? binding);
        const sessionKey = live?.sessionKey ?? binding?.sessionKey ?? '';
        if (!scope || !peerId)
            return undefined;
        const replyTarget = this.latestTarget(scope, peerId) ?? live?.replyTarget ?? binding?.replyTarget;
        if (!replyTarget) {
            // 冷启动后第一次提问必然走到这里：内存记录还没建、msgId 缓存也是空的
            // （最后一次 QQ 入站是很久以前）。此时仍按该会话发送 —— 发送适配器
            // 找不到被动回复 id 时会降级为主动推送；真发不出去由 QuestionDeliveryError
            // 让调用方退回桌面端，而不是在这里静默放弃。
            this.logger.warn(`[QUESTION] 会话 ${sessionId} 暂无被动回复目标（冷启动/超时），将以主动消息尝试投递`);
            return {
                sessionKey,
                scope,
                peerId,
                replyTarget: { scope, targetId: peerId },
                sessionId,
            };
        }
        if (!replyTarget.msgId && !replyTarget.eventId) {
            // 有目标但缺被动回复 id：仍按该目标发送（宁可主动消息失败留痕，也不要静默丢给桌面端）
            this.logger.warn(`[QUESTION] 会话 ${sessionId} 的回复目标缺 msg_id，将以该目标直接发送`);
        }
        return {
            sessionKey,
            scope,
            peerId,
            replyTarget,
            sessionId,
        };
    }
    /** 从 sessionKey（`qqbot:<appId>:<scope>:<peerId>`）里取 peerId */
    peerOf(source) {
        const parts = source?.sessionKey?.split(':');
        if (!parts || parts.length !== 4)
            return undefined;
        return parts[3];
    }
    /** 该 (scope, peerId) 对应的 pending 键 */
    pendingKey(scope, peerId) {
        const record = this.manager.getSessionRecord(scope, peerId);
        const direct = record?.sessionId ?? this.manager.sessionIdFor?.(scope, peerId);
        if (direct && this.pending.has(direct))
            return direct;
        const sessionKey = record?.sessionKey;
        if (sessionKey) {
            const mapped = this.keyIndex.get(sessionKey);
            if (mapped)
                return mapped;
            if (this.pending.has(sessionKey))
                return sessionKey;
        }
        // 当前绑定会话没有待答问题：可能是被 /attach 换下的另一会话在等用户作答
        // （2026-11-29：用户要求「在处理其他会话时也能顺手把原会话的选择题做了」）。
        // 同一 peer 有多条待答时取最新挂上的那条——屏幕上的卡片也是最新的那张。
        const latest = this.latestPendingForPeer(scope, peerId);
        if (latest !== undefined)
            return latest.id;
        return direct;
    }
    /** 该 peer 名下最新挂起的一条待答问题（跨会话） */
    latestPendingForPeer(scope, peerId) {
        let found;
        for (const entry of this.pending.values()) {
            if (entry.scope !== scope || entry.peerId !== peerId)
                continue;
            if (found === undefined || entry.since >= found.since)
                found = entry;
        }
        return found;
    }
    /**
     * 按题目 id 精确定位待答条目（跨会话）。
     *
     * 按钮里带的就是题目 id，比「猜哪条会话在等答」可靠得多：当前会话和一条被
     * `/attach` 换下的会话可能同时各有一张卡片，点哪张就该答哪张。
     */
    pendingByQuestionId(scope, peerId, questionId) {
        for (const entry of this.pending.values()) {
            if (entry.scope !== scope || entry.peerId !== peerId)
                continue;
            if (entry.request.questions[entry.index]?.id === questionId)
                return entry;
        }
        return undefined;
    }
    /** 最新的被动回复目标（按 msgId 缓存），用于被动回复而非主动推送 */
    latestTarget(scope, peerId) {
        const cached = getCachedReplyIds(scope, peerId)[0];
        if (!cached)
            return undefined;
        return cached.kind === 'msg'
            ? { scope, targetId: peerId, msgId: cached.id }
            : { scope, targetId: peerId, eventId: cached.id };
    }
    /** 走 QQ 通道：发送首题 + 挂起 Promise，等待逐题作答 */
    async askViaQQ(base, request) {
        // pending 键优先用 sessionId（会话回收后不变）；没有就退回 sessionKey
        const id = base.sessionId ?? base.sessionKey;
        const peerId = base.peerId ?? this.peerOf(base) ?? '';
        // 会话回收/取消可能在发送前发生：signal 已 abort 则直接失败，避免悬挂
        if (request.signal?.aborted) {
            throw new QuestionChannelError('ask_user_question was aborted before delivery', ASK_ABORTED);
        }
        // 同会话已有待答问题（理论上不会发生：回合阻塞在第一个问题上）→ 拒绝旧的
        const prev = this.pending.get(id);
        if (prev) {
            this.drop(prev);
            prev.reject(new QuestionChannelError('superseded by a new question', ASK_ABORTED));
        }
        const first = request.questions[0];
        if (!first)
            throw new Error('ask_user_question with empty questions');
        const entry = {
            id,
            sessionKey: base.sessionKey,
            scope: base.scope,
            peerId,
            replyTarget: base.replyTarget,
            request,
            // 真正的 resolve/reject 在 Promise 执行器里赋值；此处占位仅为类型完整
            resolve: () => { },
            reject: () => { },
            index: 0,
            collected: [],
            since: Date.now(),
            ...(base.senderId !== undefined ? { askerId: base.senderId } : {}),
        };
        // 首题没发出去 → 抛 QuestionDeliveryError，调用方据此退回宿主默认 provider。
        // 后续题发失败不走这里（见 advance）：那时答案已答了一半，不能退回。
        try {
            await this.sendQuestion(entry, first);
        }
        catch (err) {
            throw new QuestionDeliveryError(err instanceof Error ? err.message : String(err));
        }
        // 卡片已送达：球在用户手上，心跳停掉。
        // 否则会出现「一边等你作答、一边推『任务仍在处理（已 N 分钟）』」——既催人，
        // 也浪费本就不够用的被动回复额度。作答时 advance() 会把计时重新开起来。
        this.heartbeat?.stop?.(entry.id);
        return new Promise((resolve, reject) => {
            entry.resolve = resolve;
            entry.reject = reject;
            if (request.signal) {
                const onAbort = () => {
                    if (this.pending.get(id) !== entry)
                        return;
                    this.drop(entry, { keepSignal: true });
                    reject(new QuestionChannelError('ask_user_question was aborted before the user answered', ASK_ABORTED));
                };
                entry.onAbort = onAbort;
                request.signal.addEventListener('abort', onAbort, { once: true });
            }
            entry.timer = setTimeout(() => this.onTimeout(id), this.config.askTimeoutMs);
            this.pending.set(id, entry);
            if (entry.sessionKey)
                this.keyIndex.set(entry.sessionKey, id);
            this.logger.info(`im-qqbot: question sent to QQ, waiting for answer id=${id} key=${entry.sessionKey}`);
        });
    }
    /** 从 pending 中摘除一条并清理定时器/监听 */
    drop(entry, opts) {
        this.pending.delete(entry.id);
        if (entry.sessionKey && this.keyIndex.get(entry.sessionKey) === entry.id) {
            this.keyIndex.delete(entry.sessionKey);
        }
        this.clearTimer(entry);
        if (!opts?.keepSignal)
            this.removeAbort(entry);
    }
    /** 推进状态机：收集答案 → 有下一题则发送，否则 resolve 全部答案 */
    advance(entry, answer) {
        entry.collected.push(answer);
        entry.index += 1;
        // 按钮与文字两条作答路径都汇到这里：诊断只需记一处
        appendQuestionDiag('answer', {
            id: entry.id,
            answered: entry.index,
            total: entry.request.questions.length,
            selected: answer.selected.length,
            custom: answer.custom !== undefined,
        });
        if (entry.index < entry.request.questions.length) {
            const next = entry.request.questions[entry.index];
            this.resetTimer(entry);
            void this.sendQuestion(entry, next)
                .then(() => {
                // 下一张卡片也发出去了：同样是「等用户」的时段，心跳继续停着
                this.heartbeat?.stop?.(entry.id);
            })
                .catch((err) => {
                this.drop(entry);
                entry.reject(err instanceof Error ? err : new Error(String(err)));
            });
            return;
        }
        this.drop(entry);
        // 答案交回去了，模型恢复干活。若宿主的回合是「提问即结束、作答再开一轮」，
        // 提问那一刻的 turn/end 已经把这个会话的心跳关掉了——不在这里重启，接下来那段
        // 干活就重新变成无声等待（这正是用户「点了按钮之后既没反应也没心跳」的现场）。
        // 同会话重复 start 只重置计时、不叠加定时器，所以即使回合并未结束也不会重复推送。
        this.heartbeat?.start(entry.id, this.targetOf(entry));
        this.logger.info(`im-qqbot: question answered via QQ id=${entry.id}`);
        entry.resolve({ answers: entry.collected });
    }
    /** 「取消」：终止提问并停掉当前回合 */
    cancelAsk(entry) {
        this.drop(entry);
        appendQuestionDiag('answer', { id: entry.id, mode: 'cancel' });
        this.logger.info(`im-qqbot: question cancelled by user id=${entry.id}`);
        void this.sendTo(entry, '🛑 已取消本次提问，当前工作已停止。').catch(() => { });
        entry.reject(new QuestionChannelError('ask_user_question was cancelled by the user', ASK_ABORTED));
        try {
            this.manager.cancelAgent?.(entry.id);
        }
        catch (err) {
            this.logger.warn(`im-qqbot: cancelAgent failed id=${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    /**
     * 「另一会话」标注：被 `/attach` 换下的会话弹出的选择题，卡片上必须写清来源。
     *
     * 用户 2026-11-29 要求：在处理别的会话时也要能顺手把原会话的选择题做掉——
     * 但必须先让它一眼看出「这条不是我正在对话的会话」，否则答错会话的代价很大。
     * 按钮照旧保留（点选最快），只是正文前面多了来源标注与一句说明。
     */
    async decorate(entry, text) {
        if (!this.isOtherSession(entry))
            return text;
        let label = '未知项目';
        try {
            label = (await this.manager.projectLabel?.(entry.id)) ?? label;
        }
        catch {
            // 拿不到项目名不影响作答，退回「未知项目」
        }
        return `【另一会话 · ${label}】\n${text}\n\n> 💡 这条来自另一个会话（不是你当前对话的那个），点按钮作答即可。`;
    }
    /**
     * 这条待答问题是否来自「非当前绑定会话」。
     *
     * 判据是「和该 peer 当前绑定的 sessionId 不同」，**不是**「被 /attach 换下过」：
     * 2026-11-29 重启后实测，桌面端另开的会话（session-9f8e7d6c 等）从没绑定过本进程，
     * 不在 detached 表里，但它弹的卡片照样发到 QQ——按旧判据就不会加标注，用户会
     * 把它的选择题当成当前会话的题来答。
     */
    isOtherSession(entry) {
        const current = this.manager.sessionIdFor?.(entry.scope, entry.peerId);
        if (current !== undefined)
            return current !== entry.id;
        return this.manager.isDetached?.(entry.id) === true;
    }
    /**
     * 发送单个问题：多级投递。
     *
     * 每一级都先用被动回复目标、再用**纯主动推送**（不带 msg_id）重试一次：
     * 2026-11-29 实测发现，被动回复额度被本回合的流式输出吃掉后，平台会整条打回
     * 「回复消息失败，被动回复时间或者次数超过限制」——此时同样的 payload 换成
     * 主动推送是能发出去的（用户看到的就是「卡片没按钮、只剩正文」）。
     *
     * 顺序：
     *   1. 回调型键盘（`action.type: 1`，点了不产生可见消息，最干净）
     *   2. 指令型键盘（`action.type: 2`，与早期实现里跑通的 payload 一致）
     *   3. 纯文本（用户按编号回复）
     * 每一级内部：被动回复目标 → 主动推送目标。
     */
    async sendQuestion(entry, question) {
        const hint = entry.scope === 'group' && this.config.requireMention === true;
        const callbackKb = buildKeyboard(question);
        const commandKb = buildCommandKeyboard(question);
        const body = await this.decorate(entry, formatQuestion(question, hint, true));
        const options = question.options?.length ?? 0;
        // 被动回复目标每次重算（用户每条消息都会带来新 msg_id）；主动推送目标恒定。
        // 主动推送必须显式带 proactive：只把 msgId 置空的话，resolveReplyTarget 还会
        // 从缓存里挑回那条已经耗尽额度的 msg_id（2026-11-29 实测：连试三次全被平台打回）。
        const passive = () => this.targetOf(entry);
        const active = () => ({ scope: entry.scope, targetId: entry.peerId, proactive: true });
        const ladders = [];
        if (callbackKb) {
            ladders.push({ mode: 'keyboard', kb: callbackKb, target: passive });
            ladders.push({ mode: 'keyboard-active', kb: callbackKb, target: active });
        }
        if (commandKb) {
            ladders.push({ mode: 'command-keyboard', kb: commandKb, target: passive });
            ladders.push({ mode: 'command-keyboard-active', kb: commandKb, target: active });
        }
        if (ladders.length > 0) {
            for (const step of ladders) {
                const target = step.target();
                try {
                    await this.sender.sendMarkdown(target, body, { keyboard: step.kb });
                    appendQuestionDiag('send', {
                        id: entry.id, mode: step.mode, options, msgId: target.msgId, eventId: target.eventId,
                    });
                    return;
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.logger.warn(`im-qqbot: question ${step.mode} rejected, trying next: ${msg}`);
                    // 被动目标被平台判废（额度/窗口超限）：把它从候选缓存里剔除，
                    // 否则后面每次发送都会再挑中这条死 id、再失败一轮
                    if (target.msgId !== undefined)
                        forgetCachedReplyId(entry.scope, entry.peerId, target.msgId);
                    // 平台一次只报一个字段问题：把 payload 一并留档，便于与可用形状逐字段对齐
                    appendQuestionDiag('send', {
                        id: entry.id,
                        mode: `${step.mode}-failed`,
                        error: msg.slice(0, 300),
                        msgId: target.msgId,
                        eventId: target.eventId,
                        payload: JSON.stringify(step.kb).slice(0, 900),
                    });
                }
            }
        }
        try {
            const textBody = await this.decorate(entry, formatQuestion(question, hint, false));
            for (const target of [passive(), active()]) {
                try {
                    await this.sender.sendMarkdown(target, textBody);
                    appendQuestionDiag('send', {
                        id: entry.id,
                        mode: ladders.length > 0 ? 'text-after-keyboard-fail' : 'text',
                        options,
                        msgId: target.msgId,
                    });
                    return;
                }
                catch (err) {
                    this.logger.warn(`im-qqbot: question text send rejected (msgId=${target.msgId ?? 'none'}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            throw new Error('both passive and active push rejected');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            appendQuestionDiag('send', { id: entry.id, mode: 'failed', error: msg.slice(0, 300) });
            this.logger.error(`im-qqbot: question send failed id=${entry.id}: ${msg}`);
            throw new Error(`failed to deliver question to QQ: ${msg}`);
        }
    }
    /**
     * 纯通知消息（动作提示 / 作答回执）。
     *
     * 与提问卡片同一套降级顺序：被动回复 → 主动推送。被动 id 被平台判废时如果不兜底，
     * 用户看到的就是「点了按钮毫无反应」——2026-11-29 14:51 那张卡片正是被动额度耗尽，
     * 同一条 msg_id 再发什么都会被平台打回。
     */
    async sendTo(entry, text) {
        await this.pushText(entry.scope, entry.peerId, this.targetOf(entry), text);
    }
    /** 通知类消息的统一投递（被动 → 主动），失败留诊断行 */
    async pushText(scope, peerId, preferred, text) {
        try {
            await this.sender.sendMarkdown(preferred, text);
            appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'passive' });
            return;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (preferred.msgId !== undefined)
                forgetCachedReplyId(scope, peerId, preferred.msgId);
            appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'passive-failed', error: msg.slice(0, 200) });
        }
        try {
            await this.sender.sendMarkdown({ scope, targetId: peerId, proactive: true }, text);
            appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'active' });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'failed', error: msg.slice(0, 200) });
            this.logger.warn(`im-qqbot: notify send failed peer=${peerId.slice(0, 8)}: ${msg}`);
        }
    }
    /**
     * 已结算的卡片被再次点击时的提示（30 秒节流）。
     *
     * 为什么需要：选项按钮的 `click_limit` 是 1，且题目一结算 `pending` 就被清掉，
     * 于是第二次点击在 QQ 侧完全没有反馈——用户没法区分「按钮没传过去」和
     * 「已经答过了」。一条短提示把这个歧义消掉。
     */
    noticeStaleClick(scope, peerId) {
        const key = `${scope}:${peerId}`;
        const now = Date.now();
        if (now - (this.staleNoticedAt.get(key) ?? 0) < QuestionChannel.STALE_NOTICE_INTERVAL_MS)
            return;
        this.staleNoticedAt.set(key, now);
        const target = this.latestTarget(scope, peerId) ?? { scope, targetId: peerId };
        void this.pushText(scope, peerId, target, 'ℹ️ 这道题已经答过了（或已超时/取消），这个按钮不再生效。有新问题我会再发卡片。');
    }
    /** 每题投递前刷新被动回复目标：用户每次回复都会带来新的 msg_id */
    targetOf(entry) {
        return this.latestTarget(entry.scope, entry.peerId) ?? entry.replyTarget;
    }
    onTimeout(id) {
        const entry = this.pending.get(id);
        if (!entry)
            return;
        this.drop(entry);
        entry.timer = undefined;
        // 通知走被动 → 主动两级（超时那一刻被动额度往往已被本回合用掉）
        void this.pushText(entry.scope, entry.peerId, this.targetOf(entry), '⚠️ 提问已超时，未收到回答。');
        // 超时也让心跳恢复：模型收到 ASK_ABORTED 后通常还会继续收尾，那段干活同样需要进度提示
        this.heartbeat?.start(entry.id, this.targetOf(entry));
        entry.reject(new QuestionChannelError('ask_user_question timed out before the user answered', ASK_ABORTED));
    }
    resetTimer(entry) {
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.onTimeout(entry.id), this.config.askTimeoutMs);
    }
    clearTimer(entry) {
        if (entry.timer)
            clearTimeout(entry.timer);
        entry.timer = undefined;
    }
    removeAbort(entry) {
        if (entry.onAbort && entry.request.signal) {
            entry.request.signal.removeEventListener('abort', entry.onAbort);
        }
    }
}
//# sourceMappingURL=question-channel.js.map