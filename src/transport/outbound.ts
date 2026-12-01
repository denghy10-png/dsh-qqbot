/**
 * 出站处理器 — dsh session/event → QQ 消息发送
 *
 * 采用路由器模式：OutboundRouter 持有会话级状态（文本缓冲、工具调用记录），
 * 事件解析归一化在 events.ts，路由按事件类型分发到私有方法。
 */
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';
import { chunkMarkdownText } from './chunker.ts';
import { OutboundBuffer, type QQBotSender } from './outbound-buffer.ts';
import { formatToolResult, type ToolsRegistryLike, type ToolResultData } from './tool-presenter.ts';
import type { DeliverablesDelivererLike } from './deliverables.ts';
import type { ProgressHeartbeat } from '../features/progress-heartbeat.ts';
import { appendQuestionDiag } from '../features/question-diag.ts';
import {
  parseEvent,
  extractTurnError,
  type ChunkEvent,
  type MessageEvent,
  type ToolCallEvent,
  type ToolResultEvent,
  type TurnEndEvent,
  type DeliverablesPresentedEvent,
  type PresentedFileRef,
  type RawSessionEvent,
  type StreamDelta,
} from './events.ts';

export type { QQBotSender } from './outbound-buffer.ts';
export type { ToolsRegistryLike } from './tool-presenter.ts';
export { parseStreamFrame } from './events.ts';

/** 出站处理器签名（注册到 ctx.on('session/event')） */
export type OutboundHandler = (session: SessionLike, event: RawSessionEvent) => void;

/** 出站事件入口集合：durable 事件 + 实时流式帧 */
export interface OutboundHandlers {
  /** durable session 事件入口（注册到 ctx.on('session/event')） */
  routeSessionEvent(session: SessionLike, event: RawSessionEvent): void;
  /**
   * 实时流式帧入口（注册到 ctx.on('agent/assistant-stream', ..., { global: true })）。
   */
  routeStreamFrame(agentId: string, delta: StreamDelta): void;
}

/** dsh Session 简化类型 */
export interface SessionLike {
  header: { id: string };
}

/** 工具调用记录（tool/call 建立，tool/result 消费） */
interface ToolCallRecord {
  name: string;
  args: string;
}

/** 不展示给用户的轮次错误码（底层传输/网络错误，对用户无意义，且常被重试兜住） */
const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);

/**
 * 出站路由器：持有会话级状态，按事件类型分发到处理器
 */
class OutboundRouter {
  private readonly buffers = new Map<string, OutboundBuffer>();
  private readonly toolCalls = new Map<string, ToolCallRecord>();
  /** 每会话当前流式 attemptId：LLM 重试会发布新 attempt，用于 reset 与迟到帧过滤 */
  private readonly streamAttempts = new Map<string, string>();
  /** 每会话本轮已声明的交付文件（deliverables/presented，轮末清空） */
  private readonly presentedFiles = new Map<string, PresentedFileRef[]>();
  /** 每会话已见过的 present callId（轮内去重，防事件重放导致重复投递） */
  private readonly presentedCalls = new Map<string, Set<string>>();
  /**
   * 每会话最后一笔在途文本发送（assistant/message 的 flush 是 fire-and-forget，
   * turn/end 时需等待其完成再投递交付文件，保证回复文本先于文件到达用户）。
   */
  private readonly pendingText = new Map<string, Promise<void>>();
  private readonly manager: SessionManager;
  private readonly bot: QQBotSender;
  private readonly config: ImQQBotConfig;
  private readonly logger: Logger;
  private readonly toolsRegistry: ToolsRegistryLike | undefined;
  private readonly deliverer: DeliverablesDelivererLike | undefined;
  /** 回合进度心跳（可选）：turn/end 关计时，工具与生成事件上报当前动作 */
  private readonly heartbeat: ProgressHeartbeat | undefined;

  public constructor(
    manager: SessionManager,
    bot: QQBotSender,
    config: ImQQBotConfig,
    logger: Logger,
    toolsRegistry: ToolsRegistryLike | undefined,
    deliverer?: DeliverablesDelivererLike,
    heartbeat?: ProgressHeartbeat,
  ) {
    this.manager = manager;
    this.bot = bot;
    this.config = config;
    this.logger = logger;
    this.toolsRegistry = toolsRegistry;
    this.deliverer = deliverer;
    this.heartbeat = heartbeat;
  }

  /** 事件分发入口 */
  public route(session: SessionLike, raw: RawSessionEvent): void {
    const rawType = (raw as { type?: unknown }).type;

    // 回合起点：先定这一轮的出口。QQ 来信时 inbound 已买过票，这里有票就回推；
    // 没票说明这轮是桌面/终端里发起的，整轮静默。以前 turn/start 落到下面
    // 「未解析」分支直接丢掉，出站只能按「这条会话绑了 QQ」一律回推——于是
    // 在电脑上打的字，答案也弹到了手机上（用户 2026-11-30 反馈）。
    if (rawType === 'turn/start') {
      const echo = this.manager.beginTurn(session.header.id);
      if (echo) {
        // QQ 发起的回合才起心跳：桌面/终端回合不该被推到手机上提醒（2026-11-30 用户口径）
        const record = this.manager.findBySessionId(session.header.id);
        if (record !== undefined) this.heartbeat?.start(session.header.id, record.replyTarget);
      } else {
        // 严格按回合归属：这一轮不是 QQ 发起的，连可能挂着的心跳一起收掉
        this.heartbeat?.forget(session.header.id);
      }
      return;
    }

    const event = parseEvent(raw);
    if (event === undefined) {
      // 其他 turn/* 形态仍记下来钉死（历史上 turn/end 曾解析不出来）
      if (typeof rawType === 'string' && rawType.toLowerCase().includes('turn')) {
        appendQuestionDiag('turn', { mode: 'unparsed', rawType, id: session.header.id });
      }
      return;
    }

    const record = this.manager.findBySessionId(session.header.id);
    if (record === undefined) {
      if (event.type === 'turn/end') {
        // 2026-11-30：记录已经不在（闲置回收/换下后清理），但心跳可能还挂着。
        // 以前这里直接 return，stop 永远走不到——9f8e7d6c 的心跳就是这么从 00:04
        // 一直发到 00:38 的。这里用 forget：管理器都不认识它了，保留回复目标只会
        // 让 noteActivity 的补挂路径重新点火。
        this.heartbeat?.forget(session.header.id);
        appendQuestionDiag('turn', { mode: 'no-record', id: session.header.id });
      }
      return;
    }

    if (event.type === 'turn/end') {
      // 与 heartbeat.stop 的日志配对看：有 end 无 stop 就是 stop 被跳过
      appendQuestionDiag('turn', { mode: 'end', id: session.header.id });
    }

    switch (event.type) {
      case 'assistant/chunk':
        this.onChunk(session.header.id, record, event);
        break;
      case 'assistant/message':
        this.onMessage(session.header.id, record, event);
        break;
      case 'tool/call':
        this.onToolCall(record, event);
        break;
      case 'tool/result':
        this.onToolResult(record, event);
        break;
      case 'deliverables/presented':
        this.onPresented(record, event);
        break;
      case 'turn/end':
        this.onTurnEnd(record, event);
        break;
    }
  }

  /** durable assistant/chunk 事件的流式增量（历史格式兼容保留，当前宿主不再生产该事件） */
  private onChunk(sessionId: string, record: SessionRecord, event: ChunkEvent): void {
    this.appendChunk(sessionId, record, event.text);
  }

  /**
   * 实时流式帧入口（瞬态 agent/assistant-stream 事件）。
   *
   * attempt 语义：start 帧即新内容起点，无条件重置 buffer——清空旧 attempt 的
   * 累积文本但保留流式会话（QQ 流式 update 是全量替换，用户看到同一条消息被
   * 新内容重写）。不用 attemptId 对比判断"新 attempt"：agent replacement 后
   * attempt 计数重启、attemptId 可能与旧 agent 重叠（官方按 frame revision 的
   * gap 检测处理同一问题）。迟到帧（attemptId 不匹配）仍直接丢弃，防止旧
   * attempt 的尾巴混进新内容。
   */
  public routeStreamFrame(agentId: string, delta: StreamDelta): void {
    if (delta.kind === 'attempt-start') {
      this.streamAttempts.set(agentId, delta.attemptId);
      this.buffers.get(agentId)?.reset();
      return;
    }

    // text-delta：首帧未见 start 时自愈记录，迟到帧丢弃
    const current = this.streamAttempts.get(agentId);
    if (current === undefined) {
      this.streamAttempts.set(agentId, delta.attemptId);
    } else if (current !== delta.attemptId) {
      return;
    }

    const record = this.manager.findBySessionId(agentId);
    if (record === undefined) return;
    this.appendChunk(agentId, record, delta.text);
  }

  /** 获取或创建会话 buffer 并追加增量 */
  private appendChunk(sessionId: string, record: SessionRecord, text: string): void {
    // 桌面/终端发起的回合：不推 QQ，也不点心跳（点了会 rearm，又变成手机上的提醒）
    if (record.echoToQQ === false) return;
    // 模型在吐字：心跳文案改成「正在生成回复」，比裸计时更能说明在干活
    this.heartbeat?.noteActivity(sessionId, '正在生成回复');
    // 已 /attach 换下的会话不走流式/缓冲：流式是「全量替换一条消息」，两条会话同时
    // 流式会互相覆盖。它的文本改由 assistant/message 整段带标注发出。
    if (this.manager.isDetached?.(sessionId) === true) return;
    let buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      buffer = new OutboundBuffer(record, this.bot, this.config.textChunkLimit, this.logger, this.shouldStream(record));
      this.buffers.set(sessionId, buffer);
    }
    buffer.append(text);
  }

  /** 是否启用流式：配置开启 + c2c + 有 msgId（群聊不支持流式；另一会话不流式） */
  private shouldStream(record: SessionRecord): boolean {
    return this.config.streaming
      && record.replyTarget.scope === 'c2c'
      && !!record.replyTarget.msgId
      && this.manager.isDetached?.(record.sessionId) !== true;
  }

  /** 完整 assistant 消息：有流式 buffer 则 flush，否则直接发送文本块 */
  private onMessage(sessionId: string, record: SessionRecord, event: MessageEvent): void {
    if (record.echoToQQ === false) {
      // 桌面发起的回合：答案在桌面上已经有了，不再推一条到 QQ
      this.buffers.delete(sessionId);
      return;
    }
    const buffer = this.buffers.get(sessionId);
    if (buffer !== undefined && buffer.text.trim()) {
      this.trackText(sessionId, buffer.flush());
      this.buffers.delete(sessionId);
      return;
    }

    const textParts: string[] = [];
    for (const block of event.content) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
    }
    const fullText = textParts.join('\n');
    if (!fullText.trim()) return;

    this.trackText(sessionId, this.send(record, fullText, 'sendMarkdown'));
    this.buffers.delete(sessionId);
  }

  /** 记录每会话最后一笔在途文本任务（自身吞错：错误已由 send/flush 内部记录） */
  private trackText(sessionId: string, task: Promise<void>): void {
    this.pendingText.set(sessionId, task.catch(() => {}));
  }

  /** 工具调用：仅记录，不发送（避免刷屏，等待结果） */
  private onToolCall(record: SessionRecord, event: ToolCallEvent): void {
    if (record.echoToQQ === false) return;
    this.toolCalls.set(event.callId, { name: event.name, args: event.arguments });
    // 工具在跑往往是最久的一段静默，心跳里写清在干什么
    this.heartbeat?.noteActivity(record.sessionId, `正在执行 ${event.name}`);
  }

  /** 工具结果：错误始终发送，成功结果按开关 */
  private onToolResult(record: SessionRecord, event: ToolResultEvent): void {
    if (record.echoToQQ === false) {
      this.toolCalls.delete(event.callId);
      return;
    }
    const call = this.toolCalls.get(event.callId);
    this.toolCalls.delete(event.callId);
    if (call === undefined) return;
    this.heartbeat?.noteActivity(record.sessionId, '正在整理工具结果');

    if (event.error === undefined && !event.isError && !this.config.showToolResults) return;

    const text = formatToolResult(
      call.name,
      call.args,
      event.raw as unknown as ToolResultData,
      this.toolsRegistry,
      record.agent,
    );
    if (!text) return;

    void this.send(record, text, 'sendToolResult');
  }

  /** 收集本轮声明的交付文件：事件总是先于 turn/end 到达，轮末统一投递 */
  private onPresented(record: SessionRecord, event: DeliverablesPresentedEvent): void {
    // 桌面发起的回合：文件按 present 卡片留在桌面，不再推到 QQ
    if (record.echoToQQ === false) return;
    if (this.config.sendFile?.sendPresentedFiles === false) return;
    const sessionId = record.sessionId;
    let calls = this.presentedCalls.get(sessionId);
    if (calls === undefined) {
      calls = new Set();
      this.presentedCalls.set(sessionId, calls);
    }
    if (calls.has(event.callId)) return;
    calls.add(event.callId);
    const files = this.presentedFiles.get(sessionId) ?? [];
    files.push(...event.files);
    this.presentedFiles.set(sessionId, files);
  }

  /**
   * 轮次结束：文本先送达、再投递交付文件、最后清理状态，异常结束时告知用户。
   * 外层轮次失败不撤销已完成的声明（宿主契约），故失败轮的文件仍投递。
   */
  private onTurnEnd(record: SessionRecord, event: TurnEndEvent): void {
    const sessionId = record.sessionId;
    // 回合结束：先关心跳计时（否则收尾后还会再推一条「仍在处理」，误导用户）
    this.heartbeat?.stop(sessionId);
    const echo = record.echoToQQ !== false;
    const buffer = this.buffers.get(sessionId);
    // 文本 flush 可等待，保证回复先于交付文件到达用户
    let flushTask: Promise<void> = Promise.resolve();
    if (buffer !== undefined) {
      if (echo && buffer.text.trim()) {
        flushTask = buffer.flush();
      } else {
        buffer.cancel();
      }
      this.buffers.delete(sessionId);
    }
    this.streamAttempts.delete(sessionId);
    const files = this.presentedFiles.get(sessionId) ?? [];
    this.presentedFiles.delete(sessionId);
    this.presentedCalls.delete(sessionId);
    // assistant/message 已在轮内先行发送的文本可能仍在途：与 turn/end 自身的 flush 一起等待
    const pending = this.pendingText.get(sessionId) ?? Promise.resolve();
    this.pendingText.delete(sessionId);

    if (!echo) {
      // 桌面/终端发起的回合：状态已清理干净，到此为止（不推文本、不推文件、不报错到 QQ）
      this.logger.debug(`im-qqbot: turn/end sessionId=${sessionId} (本地回合，不回推 QQ)`);
      return;
    }

    const failure = extractTurnError(event.reason);
    void (async () => {
      await Promise.all([flushTask, pending]);
      if (failure !== undefined && !SILENT_TURN_ERROR_CODES.has(failure.code)) {
        await this.send(record, `⚠️ 本轮异常结束\n\`${failure.code}\`: ${failure.message}`, 'sendTurnEndError');
      }
      if (files.length > 0 && this.deliverer !== undefined) {
        // 文件本身没有 caption 位置（QQ 按 media 发），另一会话的交付物必须先来一条
        // 带来源标注的说明，否则用户只会看到"凭空多出几个文件"（2026-11-29）
        await this.announceFiles(sessionId, record, files.length);
        await this.deliverer.deliver(record, files);
      }
      this.logger.debug(`im-qqbot: turn/end sessionId=${sessionId}`);
    })();
  }

  /** 统一发送：切分 + 逐 chunk 发送 + 错误记录 */
  private async send(record: SessionRecord, text: string, tag: string): Promise<void> {
    const marker = await this.otherSessionMarker(record.sessionId);
    const chunks = chunkMarkdownText(text, this.config.textChunkLimit);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk === undefined) continue;
      // 标注只贴在第一条：后面几段接着读就是，不用每段重复
      const payload = i === 0 && marker ? `${marker}\n${chunk}` : chunk;
      try {
        await this.bot.sendMarkdown(record.replyTarget, payload);
      } catch (err) {
        this.logger.error(`im-qqbot: ${tag} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * 「另一会话」前缀：只有被 `/attach` 换下、但仍在跑的会话才加。
   *
   * 用户 2026-11-29 要求：切到另一个会话之后，这边的会话回复照常发到 QQ，
   * 但必须说清这句话来自另一个会话，否则会当成当前会话的输出读。
   */
  private async otherSessionMarker(sessionId: string): Promise<string> {
    if (this.manager.isDetached?.(sessionId) !== true) return '';
    const label = await this.manager.projectLabel?.(sessionId);
    return `【另一会话 · ${label ?? '未知项目'}】`;
  }

  /** 另一会话的交付文件：投递前先补一条带来源标注的说明（文件本身没有 caption） */
  private async announceFiles(sessionId: string, record: SessionRecord, count: number): Promise<void> {
    if (this.manager.isDetached?.(sessionId) !== true) return;
    await this.send(record, `📎 交付文件 ${count} 个（由它生成）`, 'sendFilesMarker');
  }
}

/**
 * 创建出站事件处理器
 *
 * 返回 durable 事件与实时流式帧两个入口，分别注册到
 * ctx.on('session/event') 与 ctx.on('agent/assistant-stream', ..., { global: true })。
 * toolsRegistry 用于工具结果的结构化展示；deliverer 用于轮末投递 present 声明的交付文件；
 * heartbeat 用于回合进度提示（turn/end 关计时、工具/生成事件上报当前动作）。
 */
export function createOutboundHandler(
  manager: SessionManager,
  bot: QQBotSender,
  config: ImQQBotConfig,
  logger: Logger,
  toolsRegistry?: ToolsRegistryLike,
  deliverer?: DeliverablesDelivererLike,
  heartbeat?: ProgressHeartbeat,
): OutboundHandlers {
  const router = new OutboundRouter(manager, bot, config, logger, toolsRegistry, deliverer, heartbeat);
  return {
    routeSessionEvent: (session, event) => router.route(session, event),
    routeStreamFrame: (agentId, delta) => router.routeStreamFrame(agentId, delta),
  };
}
