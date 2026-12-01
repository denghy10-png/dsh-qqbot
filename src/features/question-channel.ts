/**
 * QuestionChannel — 把 dsh 的 ask_user_question 桥接到 QQ 通道。
 *
 * 接入方式：包装 `userQuestions.ask`（而非 registerProvider），按 `request.agent.id`
 * 路由到 QQ 会话；非 QQ 会话委托宿主默认 provider（如 Web 弹出框），多通道共存。
 *
 * 每会话一个显式状态机，三态语义：
 *   - 待答（pending 中）：等待当前题的回答
 *   - 逐题推进：多问题时一次问一题，答完一题再问下一题
 *   - 完成 / 中断（abort / 取消 / 超时 / 会话删除）：reject(ASK_ABORTED)
 *
 * 两个关键决议（2026-11-24，修「进入提问模式后回复全部没进上下文」）：
 *
 * 1. **pending 按 sessionId 记账，不按 sessionKey**。会话被 IdleEvictor 回收后
 *    内存记录消失，若按 sessionKey 记账，后到的文字既找不到 pending 也找不到记录，
 *    问题与回复同时丢失。
 * 2. **路由不要求会话在线**：内存里没有记录时反查 prefs 里的持久绑定，凭 msgId
 *    缓存的最近一条消息走被动回复把问题发出去。否则会话一闲置，问题就静默退回
 *    桌面端弹框，QQ 侧永远收不到。
 *
 * 作答语义：
 *   - 点选项按钮（序号按钮）= 选中该选项
 *   - 直接发文字 = 不同意选项，按自定义答案作答（**这就是「自定义」，不再单独设按钮**）
 *   - 「跳过本题」= `selected: []`，还有下一题就继续
 *   - 「取消」= reject(ASK_ABORTED) + 取消当前回合（真正停下这次工作）
 *   - 旧卡片上的「自定义」按钮仍认（只回一条提示、等用户发文字），保留兼容
 */
import type { InlineKeyboard, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { parseAnswer } from './answer-parser.ts';
import { buildCommandKeyboard, buildKeyboard, CMD_TOKENS, formatQuestion } from './question-renderer.ts';
import { decodeButtonData } from './button-utils.ts';
import { appendQuestionDiag } from './question-diag.ts';
import { forgetCachedReplyId, getCachedReplyIds } from '../transport/msgid-cache.ts';

// ── 最小契约（对齐 dsh-user-questions，避免硬依赖） ──

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  id: string;
  header?: string;
  question: string;
  options?: UserQuestionOption[];
  multiSelect?: boolean;
}

export interface UserQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface UserQuestionRequest {
  questions: UserQuestion[];
  agent?: { id?: string };
  signal?: AbortSignal;
}

export interface UserQuestionResult {
  answers: UserQuestionAnswer[];
}

export interface UserQuestionsServiceLike {
  ask: (request: UserQuestionRequest) => Promise<UserQuestionResult>;
  __qqQuestionPatched?: boolean;
}

// ── 依赖接口（结构化，便于单测） ──

export interface QuestionSessionRecordLike {
  sessionKey: string;
  scope: ChatScope;
  replyTarget: ReplyTarget;
  /** 真记录都带；测试替身可省略（省略时退回 sessionKey 做 pending 键） */
  sessionId?: string;
  /** 本轮发起者；真记录都带，测试替身可省略（省略时不对作答者做限制） */
  senderId?: string;
  /**
   * 当前回合是否该推 QQ（`turn/start` 时由 SessionManager.beginTurn 定）。
   * `false` = 本轮由桌面/终端发起，问题卡片留在桌面，不发到 QQ。
   */
  echoToQQ?: boolean;
}

/** sessionId → QQ 会话绑定（内存记录缺失时由 prefs 反查得到） */
export interface QuestionBindingLike {
  sessionKey: string;
  sessionId?: string;
  scope: ChatScope;
  peerId: string;
  replyTarget?: ReplyTarget;
}

export interface QuestionChannelManagerLike {
  findBySessionId(sessionId: string): QuestionSessionRecordLike | undefined;
  getSessionRecord(scope: ChatScope, peerId: string): QuestionSessionRecordLike | undefined;
  /**
   * 这一回合的出口归属（true=QQ 发起）。记录被回收后仍能判归属；
   * 缺失时退回 `record.echoToQQ`（旧 manager 桩）。
   */
  turnEchoOf?(sessionId: string): boolean | undefined;
  /** 反查绑定（会话可能已被回收） */
  resolveBinding?(sessionId: string): QuestionBindingLike | undefined;
  /** (scope, peerId) → 绑定的 sessionId，不要求会话在线 */
  sessionIdFor?(scope: ChatScope, peerId: string): string | undefined;
  /** 取消指定会话当前回合（「取消」按钮用） */
  cancelAgent?(sessionId: string): void;
  /**
   * 该会话是否已被 `/attach` 换下（「另一会话」）。
   *
   * 2026-11-29 用户口径：换下的会话仍在跑，它弹的选择题也要能答——卡片上必须
   * 标明「这是另一个会话」，否则用户不知道自己答的是哪条会话的题。
   */
  isDetached?(sessionId: string): boolean;
  /** 会话项目名（另一会话的卡片标注用） */
  projectLabel?(sessionId: string): Promise<string>;
}

export interface QuestionChannelSenderLike {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

/**
 * 心跳（只用到两个动作）。
 *
 * 用途见 `advance()`：用户答完题、模型恢复干活的那一刻重启计时——如果宿主的回合
 * 是「提问即结束、作答再开一轮」，`turn/end` 早就把心跳关掉了，那段干活会重新变成无声等待。
 */
export interface QuestionChannelHeartbeatLike {
  start(sessionId: string, replyTarget: ReplyTarget): void;
  stop?(sessionId: string): void;
}

/** `user-questions/request` waterfall 监听器选项（与 approval-channel 同构） */
export interface QuestionChannelEventOptions {
  global?: boolean;
  prepend?: boolean;
}

/**
 * 插件 ctx 里本通道需要的那部分能力。
 *
 * `on` 是可选：单测只给 `get`；宿主 ctx 两者都有。
 */
export interface QuestionChannelContext {
  get(name: string): unknown;
  on?(
    event: string,
    handler: (...args: unknown[]) => unknown,
    options?: QuestionChannelEventOptions,
  ): (() => boolean) | void;
}

export interface QuestionChannelConfigLike {
  requireMention: boolean;
  askTimeoutMs: number;
}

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
  public readonly code: string;

  public constructor(message: string, code: string) {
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
  public constructor(message: string) {
    super(message);
    this.name = 'QuestionDeliveryError';
  }
}

// ── 每会话状态机 ──

/**
 * 一次提问的投递目标。
 *
 * `sessionId`/`peerId` 可省：会话记录本来就带（sessionKey 内含 peerId），
 * 由 askViaQQ 统一补全，测试替身只给 sessionKey 也能跑。
 */
export interface AskTargetLike {
  sessionKey: string;
  scope: ChatScope;
  replyTarget: ReplyTarget;
  sessionId?: string;
  peerId?: string;
  /** 本轮发起者（群里是 member_openid）：只认这个人作答，见 tryAnswer */
  senderId?: string;
}

interface PendingEntry {
  /** pending 的键：sessionId（会话被回收也不变） */
  id: string;
  sessionKey: string;
  scope: ChatScope;
  peerId: string;
  /** 首题投递用的被动回复目标；后续每题按 msgId 缓存刷新 */
  replyTarget: ReplyTarget;
  request: UserQuestionRequest;
  resolve: (result: UserQuestionResult) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** 当前正在问的问题在 request.questions 的下标 */
  index: number;
  /** 已收集的答案 */
  collected: UserQuestionAnswer[];
  /** 挂起时刻(ms)：同一 peer 有多条待答时，按它挑最新那张（另一会话场景） */
  since: number;
  /**
   * 这轮问题的发起者（群里是 `member_openid`，私聊是 user openid）。
   *
   * 待答问题原本只按「会话键」挂钩，于是同群任何人都能发文字替提问者答题或
   * `/cancel`——模型会把它当成提问者的权威输入。记下发起者，`tryAnswer` 据此收口。
   * 取不到时保持 undefined：此时不做限制（旧桩/测试替身），由卡片按钮那侧的
   * 统一鉴权兜底。
   */
  askerId?: string;
}

export class QuestionChannel {
  /** 「这张卡已经答过了」提示的节流窗口：连点两下不该收到两条提示 */
  private static readonly STALE_NOTICE_INTERVAL_MS = 30_000;

  private readonly pending = new Map<string, PendingEntry>();
  /** sessionKey → pending 键（sessionId），供 cancelPending/evictor 用 */
  private readonly keyIndex = new Map<string, string>();
  /** 「scope:peerId」→ 上次发「已答过」提示的时间戳 */
  private readonly staleNoticedAt = new Map<string, number>();
  private uq?: UserQuestionsServiceLike;
  private origAsk?: UserQuestionsServiceLike['ask'];
  /** 等服务出现期间的重试定时器 */
  private wireTimer?: ReturnType<typeof setInterval>;
  /** waterfall answerer 的注销函数（uninstall 时调用） */
  private answererOff?: () => boolean;
  private readonly manager: QuestionChannelManagerLike;
  private readonly sender: QuestionChannelSenderLike;
  private readonly config: QuestionChannelConfigLike;
  private readonly logger: Logger;
  private readonly heartbeat: QuestionChannelHeartbeatLike | undefined;

  public constructor(
    manager: QuestionChannelManagerLike,
    sender: QuestionChannelSenderLike,
    config: QuestionChannelConfigLike,
    logger: Logger,
    heartbeat?: QuestionChannelHeartbeatLike,
  ) {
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
  public install(ctx: QuestionChannelContext): void {
    this.installAnswerer(ctx);
    if (this.uq || this.wireTimer) return;
    if (this.tryWire(ctx)) return;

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
    (this.wireTimer as unknown as { unref?: () => void }).unref?.();
    this.logger.warn('[QUESTION] userQuestions 尚未就绪，已开始重试挂载（不再一次性禁用通道）');
  }

  /**
   * 注册 waterfall answerer：不依赖服务实例，服务缺席/装配顺序都可能救回来。
   * 非 QQ 会话一律 `next()` 交回桌面端 answerer。
   */
  private installAnswerer(ctx: QuestionChannelContext): void {
    if (this.answererOff || typeof ctx.on !== 'function') {
      if (typeof ctx.on !== 'function') appendQuestionDiag('wire', { ok: false, reason: 'ctx.on-missing' });
      return;
    }
    const self = this;
    const off = ctx.on('user-questions/request', (
      async (req: unknown, next: unknown): Promise<UserQuestionResult> => {
        const request = req as UserQuestionRequest;
        const sessionId = request?.agent?.id;
        const entry = sessionId ? self.locate(sessionId) : undefined;
        appendQuestionDiag('route', {
          via: 'waterfall',
          sessionId,
          routed: entry !== undefined,
          questions: request?.questions?.length ?? 0,
        });
        if (!entry) return (next as () => Promise<UserQuestionResult>)();
        try {
          return await self.askViaQQ(entry, request);
        } catch (err) {
          // 首题没发出去（QQ 侧什么都没发生）→ 交回桌面端 answerer，别让这轮工作失败
          if (err instanceof QuestionDeliveryError) {
            appendQuestionDiag('route', { via: 'waterfall', sessionId, deliverFailed: err.message.slice(0, 200) });
            self.logger.warn(`[QUESTION] QQ 侧投递失败，本次提问退回宿主默认 provider: ${err.message}`);
            return (next as () => Promise<UserQuestionResult>)();
          }
          throw err;
        }
      }
    ) as (...args: unknown[]) => unknown, { global: true, prepend: true });
    this.answererOff = typeof off === 'function' ? off : undefined;
    appendQuestionDiag('wire', { answerer: true });
    this.logger.info('im-qqbot: QQ question answerer registered (user-questions/request)');
  }

  /** 取到服务就挂 patch；返回是否已挂上 */
  private tryWire(ctx: { get(name: string): unknown }): boolean {
    let uq: UserQuestionsServiceLike | undefined;
    try {
      uq = ctx.get('userQuestions') as UserQuestionsServiceLike | undefined;
    } catch {
      uq = undefined;
    }
    // ctx.get 依赖服务在 fiber 链上已声明；直接读属性再试一次，两条路都拿不到才算没就绪
    if (!uq) {
      try {
        uq = (ctx as unknown as { userQuestions?: UserQuestionsServiceLike }).userQuestions;
      } catch {
        uq = undefined;
      }
    }
    if (!uq) return false;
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
    uq.ask = async function qqRoutedAsk(request: UserQuestionRequest): Promise<UserQuestionResult> {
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
        } catch (err) {
          // 首题投递失败（QQ 侧没发生任何事）→ 退回宿主默认 provider：
          // 桌面端弹卡至少不会让这一轮工作挂掉。用户取消/超时/abort 仍然原样抛出。
          if (err instanceof QuestionDeliveryError) {
            appendQuestionDiag('route', { sessionId, deliverFailed: err.message.slice(0, 200) });
            self.logger.warn(`[QUESTION] QQ 侧投递失败，本次提问退回宿主默认 provider: ${err.message}`);
            return self.origAsk!(request);
          }
          throw err;
        }
      }
      self.logger.warn(`[QUESTION] 未路由到 QQ（sessionId=${sessionId ?? '空'}），本次提问退回宿主默认 provider`);
      return self.origAsk!(request);
    };
    Object.defineProperty(uq, '__qqQuestionPatched', { value: true, configurable: true, enumerable: false });
    this.uq = uq;
    appendQuestionDiag('wire', { ok: true });
    this.logger.info('im-qqbot: QQ question channel installed');
    return true;
  }

  private clearWireTimer(): void {
    if (this.wireTimer) {
      clearInterval(this.wireTimer);
      this.wireTimer = undefined;
    }
  }

  public uninstall(): void {
    this.clearWireTimer();
    try {
      this.answererOff?.();
    } catch {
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
  public cancelPending(sessionKey: string): void {
    const id = this.keyIndex.get(sessionKey) ?? sessionKey;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.drop(entry);
    entry.reject(new QuestionChannelError('ask_user_question was cancelled before the user answered', ASK_ABORTED));
  }

  /** 该会话是否有待答问题（闲置回收据此跳过，避免把正在等答案的会话拆掉） */
  public hasPending(sessionKey: string): boolean {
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
  public diagnostics(): { wired: boolean; answerer: boolean; retrying: boolean; pending: number } {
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
  public tryAnswer(scope: ChatScope, peerId: string, text: string, senderId?: string): boolean {
    const id = this.pendingKey(scope, peerId);
    if (!id) return false;
    const entry = this.pending.get(id);
    if (!entry) return false;

    // 只认这轮问题的发起者：同群其他人发文字不能替提问者答题或 /cancel。
    // 身份对不上就交还给常规流程（他的消息照常处理，不是被吞掉）。
    if (entry.askerId !== undefined && senderId !== undefined && entry.askerId !== senderId) {
      this.logger.warn('im-qqbot: 忽略非提问者的文字作答（不接管该消息）');
      return false;
    }
    if (!text) return false; // 纯图片/表情等：继续等待，消息走常规流程

    const current = entry.request.questions[entry.index];
    if (!current) return false;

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
        void this.sendTo(entry, '✏️ 请直接回复你的答案（发文字即可）。').catch(() => {});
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
  public handleInteraction(event: InteractionEvent): boolean {
    const peerId = event.group_openid ?? event.user_openid;
    if (!peerId) return false;
    const scope: ChatScope = event.group_openid ? 'group' : 'c2c';
    const rawData = event.data?.resolved?.button_data;
    const decoded = rawData ? decodeButtonData(rawData) : undefined;
    // 不是问答按钮的点击直接放行给其它通道（审批/接管）
    if (decoded === undefined || decoded.t !== 'question') return false;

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
    if (!current) return false;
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
          void this.sendTo(entry, '✏️ 请直接回复你的答案（发文字即可）。').catch(() => {});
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
    if (typeof idx !== 'number') return false;
    const opts = current.options ?? [];
    if (idx < 0 || idx >= opts.length) return false;

    // 最后一题答完就没人再发东西了，模型接着干活可能很久——必须马上给一条回执，
    // 否则用户看到的就是「点完按钮毫无反应」（2026-11-29 用户反馈的原话）。
    // 注意：判定必须在 advance 之前，advance 会把 index 推进一格。
    const last = this.isLastQuestion(entry);
    this.advance(entry, { id: current.id, selected: [opts[idx]!.label] });
    if (last) void this.sendTo(entry, `✅ 已选 ${idx + 1}（收到，继续处理…）`);
    return true;
  }

  /** 当前题是不是最后一题（答完就轮到模型继续说话，不会再有下一张卡片） */
  private isLastQuestion(entry: PendingEntry): boolean {
    return entry.index >= entry.request.questions.length - 1;
  }

  // ── 绑定与投递 ──

  /**
   * sessionId → 可投递目标。
   *
   * 只有连 scope/peerId 都反查不到时才返回 undefined（那时确实无处可发，退回原 provider）。
   * 缺被动回复 id 不算「无处可发」：构造无 id 目标让发送层降级成主动推送。
   */
  private locate(sessionId: string): AskTargetLike | undefined {
    const live = this.manager.findBySessionId(sessionId);
    // 出口跟入口：只有「本轮由 QQ 发起」（`beginTurn` 在 turn/start 写下的归属）才把提问发到 QQ。
    // 记录被回收后仍可判——`turnEchoOf` 记着最近一回合的归属；都没有则当「不是 QQ」。
    //
    // 不能用 `echoToQQ === false` 判断：没有活记录时它是 undefined——`findBySessionId` 落空，
    // 但下面的 `resolveBinding` 仍能凭持久绑定反查出 scope/peer，于是桌面回合的提问被投到手机上
    // （2026-11-30 10:15 实测：本会话 `session-1a2b3c4d…` 的 ask_user_question 只出现在 QQ，
    // 桌面端一片空白，diag 里是 `turn mode=no-record` + `route routed:true`）。
    const echo = this.manager.turnEchoOf?.(sessionId) ?? live?.echoToQQ;
    if (echo !== true) return undefined;
    const binding = this.manager.resolveBinding?.(sessionId);
    const scope = live?.scope ?? binding?.scope;
    const peerId = binding?.peerId ?? this.peerOf(live ?? binding);
    const sessionKey = live?.sessionKey ?? binding?.sessionKey ?? '';
    if (!scope || !peerId) return undefined;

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
  private peerOf(source: { sessionKey?: string } | undefined): string | undefined {
    const parts = source?.sessionKey?.split(':');
    if (!parts || parts.length !== 4) return undefined;
    return parts[3];
  }

  /** 该 (scope, peerId) 对应的 pending 键 */
  private pendingKey(scope: ChatScope, peerId: string): string | undefined {
    const record = this.manager.getSessionRecord(scope, peerId);
    const direct = record?.sessionId ?? this.manager.sessionIdFor?.(scope, peerId);
    if (direct && this.pending.has(direct)) return direct;
    const sessionKey = record?.sessionKey;
    if (sessionKey) {
      const mapped = this.keyIndex.get(sessionKey);
      if (mapped) return mapped;
      if (this.pending.has(sessionKey)) return sessionKey;
    }
    // 当前绑定会话没有待答问题：可能是被 /attach 换下的另一会话在等用户作答
    // （2026-11-29：用户要求「在处理其他会话时也能顺手把原会话的选择题做了」）。
    // 同一 peer 有多条待答时取最新挂上的那条——屏幕上的卡片也是最新的那张。
    const latest = this.latestPendingForPeer(scope, peerId);
    if (latest !== undefined) return latest.id;
    return direct;
  }

  /** 该 peer 名下最新挂起的一条待答问题（跨会话） */
  private latestPendingForPeer(scope: ChatScope, peerId: string): PendingEntry | undefined {
    let found: PendingEntry | undefined;
    for (const entry of this.pending.values()) {
      if (entry.scope !== scope || entry.peerId !== peerId) continue;
      if (found === undefined || entry.since >= found.since) found = entry;
    }
    return found;
  }

  /**
   * 按题目 id 精确定位待答条目（跨会话）。
   *
   * 按钮里带的就是题目 id，比「猜哪条会话在等答」可靠得多：当前会话和一条被
   * `/attach` 换下的会话可能同时各有一张卡片，点哪张就该答哪张。
   */
  private pendingByQuestionId(scope: ChatScope, peerId: string, questionId: string): PendingEntry | undefined {
    for (const entry of this.pending.values()) {
      if (entry.scope !== scope || entry.peerId !== peerId) continue;
      if (entry.request.questions[entry.index]?.id === questionId) return entry;
    }
    return undefined;
  }

  /** 最新的被动回复目标（按 msgId 缓存），用于被动回复而非主动推送 */
  private latestTarget(scope: ChatScope, peerId: string): ReplyTarget | undefined {
    const cached = getCachedReplyIds(scope, peerId)[0];
    if (!cached) return undefined;
    return cached.kind === 'msg'
      ? { scope, targetId: peerId, msgId: cached.id }
      : { scope, targetId: peerId, eventId: cached.id };
  }

  /** 走 QQ 通道：发送首题 + 挂起 Promise，等待逐题作答 */
  private async askViaQQ(base: AskTargetLike, request: UserQuestionRequest): Promise<UserQuestionResult> {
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
    if (!first) throw new Error('ask_user_question with empty questions');

    const entry: PendingEntry = {
      id,
      sessionKey: base.sessionKey,
      scope: base.scope,
      peerId,
      replyTarget: base.replyTarget,
      request,
      // 真正的 resolve/reject 在 Promise 执行器里赋值；此处占位仅为类型完整
      resolve: () => {},
      reject: () => {},
      index: 0,
      collected: [],
      since: Date.now(),
      ...(base.senderId !== undefined ? { askerId: base.senderId } : {}),
    };
    // 首题没发出去 → 抛 QuestionDeliveryError，调用方据此退回宿主默认 provider。
    // 后续题发失败不走这里（见 advance）：那时答案已答了一半，不能退回。
    try {
      await this.sendQuestion(entry, first);
    } catch (err) {
      throw new QuestionDeliveryError(err instanceof Error ? err.message : String(err));
    }
    // 卡片已送达：球在用户手上，心跳停掉。
    // 否则会出现「一边等你作答、一边推『任务仍在处理（已 N 分钟）』」——既催人，
    // 也浪费本就不够用的被动回复额度。作答时 advance() 会把计时重新开起来。
    this.heartbeat?.stop?.(entry.id);

    return new Promise<UserQuestionResult>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      if (request.signal) {
        const onAbort = (): void => {
          if (this.pending.get(id) !== entry) return;
          this.drop(entry, { keepSignal: true });
          reject(new QuestionChannelError('ask_user_question was aborted before the user answered', ASK_ABORTED));
        };
        entry.onAbort = onAbort;
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.timer = setTimeout(() => this.onTimeout(id), this.config.askTimeoutMs);
      this.pending.set(id, entry);
      if (entry.sessionKey) this.keyIndex.set(entry.sessionKey, id);
      this.logger.info(`im-qqbot: question sent to QQ, waiting for answer id=${id} key=${entry.sessionKey}`);
    });
  }

  /** 从 pending 中摘除一条并清理定时器/监听 */
  private drop(entry: PendingEntry, opts?: { keepSignal?: boolean }): void {
    this.pending.delete(entry.id);
    if (entry.sessionKey && this.keyIndex.get(entry.sessionKey) === entry.id) {
      this.keyIndex.delete(entry.sessionKey);
    }
    this.clearTimer(entry);
    if (!opts?.keepSignal) this.removeAbort(entry);
  }

  /** 推进状态机：收集答案 → 有下一题则发送，否则 resolve 全部答案 */
  private advance(entry: PendingEntry, answer: UserQuestionAnswer): void {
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
      const next = entry.request.questions[entry.index]!;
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
  private cancelAsk(entry: PendingEntry): void {
    this.drop(entry);
    appendQuestionDiag('answer', { id: entry.id, mode: 'cancel' });
    this.logger.info(`im-qqbot: question cancelled by user id=${entry.id}`);
    void this.sendTo(entry, '🛑 已取消本次提问，当前工作已停止。').catch(() => {});
    entry.reject(new QuestionChannelError('ask_user_question was cancelled by the user', ASK_ABORTED));
    try {
      this.manager.cancelAgent?.(entry.id);
    } catch (err) {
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
  private async decorate(entry: PendingEntry, text: string): Promise<string> {
    if (!this.isOtherSession(entry)) return text;
    let label = '未知项目';
    try {
      label = (await this.manager.projectLabel?.(entry.id)) ?? label;
    } catch {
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
  private isOtherSession(entry: PendingEntry): boolean {
    const current = this.manager.sessionIdFor?.(entry.scope, entry.peerId);
    if (current !== undefined) return current !== entry.id;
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
  private async sendQuestion(entry: PendingEntry, question: UserQuestion): Promise<void> {
    const hint = entry.scope === 'group' && this.config.requireMention === true;
    const callbackKb = buildKeyboard(question);
    const commandKb = buildCommandKeyboard(question);
    const body = await this.decorate(entry, formatQuestion(question, hint, true));
    const options = question.options?.length ?? 0;
    // 被动回复目标每次重算（用户每条消息都会带来新 msg_id）；主动推送目标恒定。
    // 主动推送必须显式带 proactive：只把 msgId 置空的话，resolveReplyTarget 还会
    // 从缓存里挑回那条已经耗尽额度的 msg_id（2026-11-29 实测：连试三次全被平台打回）。
    const passive = (): ReplyTarget => this.targetOf(entry);
    const active = (): ReplyTarget => ({ scope: entry.scope, targetId: entry.peerId, proactive: true });

    const ladders: Array<{ mode: string; kb: InlineKeyboard; target: () => ReplyTarget }> = [];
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
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`im-qqbot: question ${step.mode} rejected, trying next: ${msg}`);
          // 被动目标被平台判废（额度/窗口超限）：把它从候选缓存里剔除，
          // 否则后面每次发送都会再挑中这条死 id、再失败一轮
          if (target.msgId !== undefined) forgetCachedReplyId(entry.scope, entry.peerId, target.msgId);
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
        } catch (err) {
          this.logger.warn(
            `im-qqbot: question text send rejected (msgId=${target.msgId ?? 'none'}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      throw new Error('both passive and active push rejected');
    } catch (err) {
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
  private async sendTo(entry: PendingEntry, text: string): Promise<void> {
    await this.pushText(entry.scope, entry.peerId, this.targetOf(entry), text);
  }

  /** 通知类消息的统一投递（被动 → 主动），失败留诊断行 */
  private async pushText(scope: ChatScope, peerId: string, preferred: ReplyTarget, text: string): Promise<void> {
    try {
      await this.sender.sendMarkdown(preferred, text);
      appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'passive' });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (preferred.msgId !== undefined) forgetCachedReplyId(scope, peerId, preferred.msgId);
      appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'passive-failed', error: msg.slice(0, 200) });
    }
    try {
      await this.sender.sendMarkdown({ scope, targetId: peerId, proactive: true }, text);
      appendQuestionDiag('notify', { peer: peerId.slice(0, 8), mode: 'active' });
    } catch (err) {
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
  private noticeStaleClick(scope: ChatScope, peerId: string): void {
    const key = `${scope}:${peerId}`;
    const now = Date.now();
    if (now - (this.staleNoticedAt.get(key) ?? 0) < QuestionChannel.STALE_NOTICE_INTERVAL_MS) return;
    this.staleNoticedAt.set(key, now);
    const target = this.latestTarget(scope, peerId) ?? { scope, targetId: peerId };
    void this.pushText(
      scope,
      peerId,
      target,
      'ℹ️ 这道题已经答过了（或已超时/取消），这个按钮不再生效。有新问题我会再发卡片。',
    );
  }

  /** 每题投递前刷新被动回复目标：用户每次回复都会带来新的 msg_id */
  private targetOf(entry: PendingEntry): ReplyTarget {
    return this.latestTarget(entry.scope, entry.peerId) ?? entry.replyTarget;
  }

  private onTimeout(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.drop(entry);
    entry.timer = undefined;
    // 通知走被动 → 主动两级（超时那一刻被动额度往往已被本回合用掉）
    void this.pushText(entry.scope, entry.peerId, this.targetOf(entry), '⚠️ 提问已超时，未收到回答。');
    // 超时也让心跳恢复：模型收到 ASK_ABORTED 后通常还会继续收尾，那段干活同样需要进度提示
    this.heartbeat?.start(entry.id, this.targetOf(entry));
    entry.reject(new QuestionChannelError('ask_user_question timed out before the user answered', ASK_ABORTED));
  }

  private resetTimer(entry: PendingEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.onTimeout(entry.id), this.config.askTimeoutMs);
  }

  private clearTimer(entry: PendingEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private removeAbort(entry: PendingEntry): void {
    if (entry.onAbort && entry.request.signal) {
      entry.request.signal.removeEventListener('abort', entry.onAbort);
    }
  }
}
