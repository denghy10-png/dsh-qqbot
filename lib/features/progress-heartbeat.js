import { appendQuestionDiag } from "./question-diag.js";
import { forgetCachedReplyId } from "../transport/msgid-cache.js";
/** 被 /attach 换下的会话，心跳降为 10 分钟一次（用户 2026-11-29 指定） */
const DEFAULT_QUIET_INTERVAL_MS = 10 * 60_000;
/**
 * 单条心跳的硬上限（2026-11-30）。
 *
 * 正常回合远到不了这个数（2 分钟一条要一小时）。它只负责「没人收尾的回合」：
 * 当天 session-9f8e7d6c 的记录被闲置回收后心跳失去 stop 通路，推到第 17 条才被
 * 用户发现。有上限后，任何漏网的计时器最多推这么多条就自己收场，不会无限发。
 */
const DEFAULT_MAX_FIRES = 30;
/**
 * 单次发送超时(ms)。
 *
 * 2026-11-29 事故：心跳 `start` 之后一次都没 fire（诊断日志里 19:39:54 有 start、
 * 再没有任何一条），用户 4 分钟收不到任何进度提示。`fire()` 里 `await sendMarkdown`
 * 一旦挂死不 resolve，既写不出诊断行，也不会排下一次心跳——整条链就此断掉，且表面
 * 看不出任何异常。加超时保证 deliver 一定会 settle，链条必然续上。
 */
const SEND_TIMEOUT_MS = 20_000;
/** 给发送 Promise 加超时，避免 QQ 接口挂死把心跳链拖停 */
function withSendTimeout(task, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`send timeout after ${ms}ms`));
        }, ms);
        task.then((value) => { clearTimeout(timer); resolve(value); }, (err) => { clearTimeout(timer); reject(err); });
    });
}
/** 单条心跳的文案（纯函数，便于单测） */
export function formatHeartbeat(elapsedMs, activity, project, fromOtherSession) {
    const mins = Math.max(1, Math.round(elapsedMs / 60_000));
    const lines = [`⏳ 任务仍在处理（已 ${mins} 分钟）`];
    // 多会话并行时，用户必须一眼看出这条提醒来自哪个项目（2026-11-29 用户要求）
    if (project)
        lines.push(`项目：${project}`);
    if (activity)
        lines.push(`当前：${activity}`);
    if (fromOtherSession) {
        // 被 /attach 切走的会话：文案必须说清「这不是你现在对话的那个」，否则用户
        // 会以为当前会话卡住了（2026-11-29 用户要求）
        lines.push('（这是另一个会话，不是你当前对话的那个；它还在跑，提醒已降为每 10 分钟一次）');
    }
    lines.push('还没结束，不是卡住了；要中断这次工作可以发 `/stop`。');
    return lines.join('\n');
}
/** 拿不到项目名时的兜底：用短会话号，至少能分辨是哪一个 */
export function shortSessionLabel(sessionId) {
    const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
    return `会话 ${bare.slice(0, 8)}`;
}
export class ProgressHeartbeat {
    entries = new Map();
    /** 会话最近一次的回复目标：定时器丢了（含实例重建）时用它补挂 */
    targets = new Map();
    /** 会话 → 项目标签（cwd 目录名），心跳文案里用来说明「这条来自哪个项目」 */
    labels = new Map();
    /**
     * 已降频的会话集合（被 `/attach` 换下、仍在跑）。
     *
     * 单独存一份而不是只看 entry：回合之间 entry 会被 stop 掉，但会话是否还被绑在
     * QQ 上这件事不随回合结束而改变，重新开回合时必须记得它仍是「另一个会话」。
     */
    quiet = new Set();
    resolveLabel;
    sender;
    logger;
    intervalMs;
    quietIntervalMs;
    isBound;
    maxFires;
    now;
    setTimer;
    clearTimer;
    constructor(options) {
        this.sender = options.sender;
        this.logger = options.logger;
        this.intervalMs = options.intervalMs;
        this.quietIntervalMs = options.quietIntervalMs ?? DEFAULT_QUIET_INTERVAL_MS;
        this.now = options.now ?? (() => Date.now());
        this.setTimer = options.setTimer
            ?? ((fn, ms) => setTimeout(fn, ms));
        this.clearTimer = options.clearTimer
            ?? ((handle) => { clearTimeout(handle); });
        this.resolveLabel = options.resolveLabel;
        this.isBound = options.isBound ?? (() => true);
        this.maxFires = options.maxFires ?? DEFAULT_MAX_FIRES;
    }
    /** 手动设定某会话的项目标签（解析失败时的兜底也走这里） */
    setLabel(sessionId, label) {
        this.labels.set(sessionId, label);
    }
    /** 心跳文案里显示的来源：优先项目名，拿不到就用短会话号 */
    labelOf(sessionId) {
        return this.labels.get(sessionId) ?? shortSessionLabel(sessionId);
    }
    /** 异步解析一次项目标签并缓存（不阻塞 start，第一次心跳前基本已就绪） */
    ensureLabel(sessionId) {
        if (this.resolveLabel === undefined || this.labels.has(sessionId))
            return;
        void this.resolveLabel(sessionId)
            .then((label) => {
            if (label)
                this.setLabel(sessionId, label);
        })
            .catch(() => {
            // 拿不到就不标项目，退回短会话号，不影响心跳本身
        });
    }
    /** 当前在跑的回合数 */
    get activeCount() {
        return this.entries.size;
    }
    snapshot() {
        const counts = {};
        for (const [id, entry] of this.entries)
            counts[id] = entry.count;
        return { active: this.entries.size, counts };
    }
    /**
     * 开始（或重置）某会话的心跳计时。
     *
     * 在入站消息 `record.agent.followup(message)` 之后调用：那一刻起宿主管线
     * 才真正开始跑这一回合，`turn/end` 才是它的终点。
     */
    start(sessionId, replyTarget) {
        if (this.intervalMs <= 0)
            return;
        this.targets.set(sessionId, replyTarget);
        this.ensureLabel(sessionId);
        const existing = this.entries.get(sessionId);
        if (existing !== undefined) {
            // 同会话又来了一个 followup：重置计时与动作，但保留已推条数（用于观测）
            this.clearTimer(existing.timer);
            existing.replyTarget = replyTarget;
            existing.began = this.now();
            existing.activity = undefined;
            existing.quiet = this.quiet.has(sessionId);
            this.schedule(sessionId, existing);
            appendQuestionDiag('heartbeat', { id: sessionId, mode: 'reset', intervalMs: this.intervalFor(existing), quiet: existing.quiet });
            return;
        }
        const entry = {
            replyTarget,
            began: this.now(),
            timer: undefined,
            count: 0,
            quiet: this.quiet.has(sessionId),
        };
        this.entries.set(sessionId, entry);
        this.schedule(sessionId, entry);
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'start', intervalMs: this.intervalFor(entry), quiet: entry.quiet });
    }
    /** 上报当前动作，下一条心跳带上（tool/call、生成回复等） */
    noteActivity(sessionId, activity) {
        const entry = this.entries.get(sessionId);
        if (entry !== undefined) {
            entry.activity = activity;
            // 自愈：定时器不在、也不在投递中，说明链条断过（发送挂死 / 实例重建后状态丢失）。
            // 借这一次动作上报把计时补上，否则用户会一直收不到进度提示。
            if (entry.timer === undefined && entry.firing !== true) {
                this.schedule(sessionId, entry);
                appendQuestionDiag('heartbeat', { id: sessionId, mode: 'rearm', n: entry.count });
            }
            return;
        }
        // 连 entry 都没有：只有它仍是 QQ 当前绑定/未回收的会话时，才允许重建一条
        //（回合内必然有动作上报）。
        //
        // 2026-11-30 事故：原来只看 targets 就重建，而 stop() 故意保留 targets，于是
        // session-9f8e7d6c 的记录被闲置回收后，软件端一有动作上报就把心跳复活成
        // 2 分钟一条，从 00:04 一直推到 00:38（n=17）。用户口径：会话转回软件端发送
        // 后这条心跳就该停，不该被软件端的动作重新点燃。
        const target = this.targets.get(sessionId);
        if (!this.isBound(sessionId)) {
            // 顺手清掉回复目标：既避免复活路径再点火，也不让 targets 无限增长
            if (target !== undefined)
                this.targets.delete(sessionId);
            appendQuestionDiag('heartbeat', { id: sessionId, mode: 'skip-revive' });
            return;
        }
        if (target === undefined)
            return;
        const revived = {
            replyTarget: target,
            began: this.now(),
            timer: undefined,
            count: 0,
            activity,
            quiet: this.quiet.has(sessionId),
        };
        this.entries.set(sessionId, revived);
        this.schedule(sessionId, revived);
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'rearm', n: 0, revived: true, quiet: revived.quiet });
    }
    /**
     * 会话被 `/attach` 换下（仍在跑）：心跳**不停**，降为每 10 分钟一次。
     *
     * 用户口径（2026-11-29）：QQ 只是通道，切走不等于杀掉旧会话。旧会话的提醒保留，
     * 但频率必须让位给当前会话，否则两条会话的心跳会一起抢屏。
     */
    degrade(sessionId) {
        this.quiet.add(sessionId);
        const entry = this.entries.get(sessionId);
        if (entry === undefined) {
            appendQuestionDiag('heartbeat', { id: sessionId, mode: 'degrade', intervalMs: this.quietIntervalMs, live: false });
            return;
        }
        entry.quiet = true;
        if (entry.timer !== undefined) {
            // 已排的计时按旧间隔，重排一次才真的降频
            this.clearTimer(entry.timer);
            this.schedule(sessionId, entry);
        }
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'degrade', intervalMs: this.intervalFor(entry), live: true });
    }
    /** 会话重新被绑定（又 `/attach` 回来）：心跳恢复常规间隔 */
    restore(sessionId) {
        this.quiet.delete(sessionId);
        const entry = this.entries.get(sessionId);
        if (entry === undefined)
            return;
        entry.quiet = false;
        if (entry.timer !== undefined) {
            this.clearTimer(entry.timer);
            this.schedule(sessionId, entry);
        }
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'restore', intervalMs: this.intervalFor(entry) });
    }
    /** 回合结束：取消计时 */
    stop(sessionId) {
        // 注意：targets 故意保留。turn/end 与本轮新开的心跳存在竞态——「作答即结束旧回合」
        // 时，旧回合的 turn/end 可能晚于 advance() 里的 start 到达，把刚开的心跳一并关掉
        // （2026-11-29 现场：19:39:54 start 之后再无一次 fire）。保留回复目标后，本回合后续
        // 任一动作上报都会把计时补挂回去，代价最多是回合结束后多一条心跳。
        const entry = this.entries.get(sessionId);
        if (entry === undefined) {
            // 有 stop 调用、却没有对应 entry：暴露「stop 用错 key」这类静默失败
            appendQuestionDiag('heartbeat', { id: sessionId, mode: 'stop-miss' });
            return;
        }
        this.clearTimer(entry.timer);
        this.entries.delete(sessionId);
        // 记一行：排查「等待作答期间到底有没有真的停」只能靠它
        // （start/reset 有行、stop 没行时，日志里看不出计时是被停掉还是被下一次 start 覆盖了）
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'stop', n: entry.count });
    }
    /**
     * 彻底忘掉一个会话的心跳（连回复目标一起清）。
     *
     * 与 `stop` 的区别：`stop` 故意保留 targets，好让同一回合后续的动作把计时补挂回去
     *（turn/end 与新回合 start 有竞态）；`forget` 用于「管理器已经不认识这条会话」的
     * 场景——turn/end 拿不到 record、闲置回收、达到条数上限。此时补挂没有意义，
     * 留着回复目标只会给复活路径留火种（2026-11-30 事故）。
     */
    forget(sessionId) {
        const entry = this.entries.get(sessionId);
        const hadTarget = this.targets.delete(sessionId);
        if (entry === undefined) {
            // 完全不认识这条会话（桌面端会话的 turn/end 会走到这里）：静默返回，
            // 不写诊断行，否则每个软件端回合结束都往日志里刷一条噪声
            if (!hadTarget)
                return;
            appendQuestionDiag('heartbeat', { id: sessionId, mode: 'forget', n: 0 });
            return;
        }
        this.clearTimer(entry.timer);
        this.entries.delete(sessionId);
        appendQuestionDiag('heartbeat', { id: sessionId, mode: 'forget', n: entry.count });
    }
    /** 插件卸载 / 全量取消：清掉所有定时器 */
    stopAll() {
        const active = this.entries.size;
        const counts = {};
        for (const [id, entry] of this.entries)
            counts[id] = entry.count;
        for (const [, entry] of this.entries)
            this.clearTimer(entry.timer);
        this.entries.clear();
        this.targets.clear();
        this.quiet.clear();
        // 这条以前不写日志，导致「心跳凭空消失」无法定位（2026-11-29：stop 一行都没有，
        // 但下一次 start 是全新的而不是 reset，说明状态是被 stopAll 抹掉的）
        appendQuestionDiag('heartbeat', { mode: 'stop-all', active, counts: JSON.stringify(counts).slice(0, 200) });
    }
    intervalFor(entry) {
        if (entry.quiet === true && this.quietIntervalMs > 0)
            return this.quietIntervalMs;
        return this.intervalMs;
    }
    schedule(sessionId, entry) {
        entry.timer = this.setTimer(() => {
            void this.fire(sessionId);
        }, this.intervalFor(entry));
    }
    async fire(sessionId) {
        const entry = this.entries.get(sessionId);
        if (entry === undefined)
            return;
        // 硬上限兜底：没有任何收尾通路的计时器最多推 maxFires 条就自己收场
        if (entry.count >= this.maxFires) {
            this.forget(sessionId);
            return;
        }
        // 先置空再发：fire 期间被 stop 也不会留下悬挂句柄
        entry.timer = undefined;
        entry.firing = true;
        entry.count += 1;
        const text = formatHeartbeat(this.now() - entry.began, entry.activity, this.labelOf(sessionId), entry.quiet === true);
        try {
            await this.deliver(sessionId, entry, text);
        }
        finally {
            entry.firing = false;
        }
        // await 期间回合可能已结束（stop 删了 entry），此时不再排下一次
        if (this.entries.get(sessionId) !== entry)
            return;
        this.schedule(sessionId, entry);
    }
    /**
     * 投递一条心跳：先被动回复，失败再**主动推送**。
     *
     * 为什么必须有主动推送兜底：心跳用的 `replyTarget` 是**回合开始那条消息的 msg_id**，
     * 而这个 msg_id 的被动回复额度很容易被本回合的卡片/流式输出吃掉（平台报
     * 「回复消息失败，被动回复时间或者次数超过限制」——14:51:50 的卡片就是这么失败的）。
     *
     * 以前这里失败只 `logger.warn`，而宿主没有可读日志，结果就是：心跳照常「在跑」，
     * 用户却一条也收不到，还以为功能没装上。现在失败会写 `heartbeat` 诊断行、并补一次主动推送。
     */
    async deliver(sessionId, entry, text) {
        const target = entry.replyTarget;
        try {
            await withSendTimeout(this.sender.sendMarkdown(target, text), SEND_TIMEOUT_MS);
            appendQuestionDiag('heartbeat', { id: sessionId, n: entry.count, mode: 'passive' });
            this.logger.debug(`im-qqbot: heartbeat #${entry.count} sessionId=${sessionId}`);
            return;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // 这条被动 id 平台已判废：从缓存剔除，后面的发送别再挑中它
            if (target.msgId !== undefined)
                forgetCachedReplyId(target.scope, target.targetId, target.msgId);
            appendQuestionDiag('heartbeat', {
                id: sessionId,
                n: entry.count,
                mode: 'passive-failed',
                error: msg.slice(0, 200),
            });
        }
        const active = { scope: target.scope, targetId: target.targetId, proactive: true };
        try {
            await withSendTimeout(this.sender.sendMarkdown(active, text), SEND_TIMEOUT_MS);
            appendQuestionDiag('heartbeat', { id: sessionId, n: entry.count, mode: 'active' });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            appendQuestionDiag('heartbeat', { id: sessionId, n: entry.count, mode: 'failed', error: msg.slice(0, 200) });
            this.logger.warn(`im-qqbot: heartbeat send failed sessionId=${sessionId}: ${msg}`);
        }
    }
}
//# sourceMappingURL=progress-heartbeat.js.map