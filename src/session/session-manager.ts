/**
 * SessionManager — 管理 QQ peer → dsh Agent 的映射和生命周期
 *
 * sessionKey 格式: `qqbot:${appId}:${kind}:${peerId}`
 *   - c2c:   peerId = senderId (用户 openid)
 *   - group: peerId = groupOpenid
 *
 * sessionKey → sessionId 的映射存于 prefs（`model-prefs.json`），新会话 id 由
 * `mintSessionId()` 铸造（`session-` + UUID，与宿主一致）。0.5.x 的 SHA-256 确定性
 * 派生 id 仅用于探测存量会话并迁移，不再用于新建——确定性 id 跨进程必然相同，
 * 两个进程各自新建会把同一 id 写入不同 project 目录。
 *
 * 支持 agent-presets 系统：通过 setup hook 在 create/resume 时
 * 挂载 preset（工具集、prompt sections 等），实现场景化配置。
 */
import { legacyDerivedSessionId, mintSessionId } from './session-id.ts';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import { createHostAdapter, type HostAdapter } from '../host/adapter.ts';
import { mkdirSync } from 'node:fs';
import { stat as statFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { resolveAgentCwd, groupWorkspaceDir } from '../shared/dirs.ts';
import { resolveGroupPolicy } from '../shared/group-policy.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import type { ImQQBotConfig } from '../config.ts';
import { ModelResolver } from '../model/model-resolver.ts';
import type { ModelRoute, ModelEntry } from '../model/types.ts';
import { IdleEvictor } from './idle-evictor.ts';
import type { QuestionChannel } from '../features/question-channel.ts';
import type { ApprovalChannel } from '../features/approval-channel.ts';
import type { UserPolicyStore } from '../middleware/user-policy.ts';
import type { AttachService } from '../features/attach-channel.ts';
import { getCachedReplyIds } from '../transport/msgid-cache.ts';
import { appendQuestionDiag } from '../features/question-diag.ts';
import type {
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  DshAgentRegistry,
  AgentPresetsLike,
  PresetComposition,
  PresetEntry,
  PresetSwitchOutcome,
  SessionRecord,
  SessionStatus,
  TokenUsageStats,
  CompactionServiceLike,
  CompactOutcome,
} from './types.ts';

/** ManualCompactionError 各 code 的友好提示 */
const COMPACTION_ERROR_HINTS: Record<string, string> = {
  busy: '压缩服务忙，请稍后重试',
  cancelled: '压缩已取消',
  changed: '历史在压缩过程中发生变化，请重试',
  commit: '压缩提交失败',
  persistence: '压缩完成但保存失败',
};

/**
 * 最多同时保留多少条「被 /attach 换下但仍在跑」的会话。
 *
 * 换一次会话就多留一条活会话，不设上限就是内存与后台算力的慢性泄漏；
 * 超限时淘汰最早换下的那条（它已经不在对话里了）。
 */
const MAX_DETACHED_SESSIONS = 8;

/**
 * 回合归属表最多记多少条 sessionId。
 *
 * 只保留到下一次 `turn/start` 被重写为止，但长期运行的进程里会话只增不减，
 * 所以按条数封顶淘汰最旧的（`turnEchoOf` 拿不到就按「不是 QQ」处理，安全降级）。
 */
const MAX_TURN_ECHO = 512;

/** getOrCreate 的可选行为 */
export interface GetOrCreateOptions {
  /**
   * 允许在「从未绑定过会话」的私聊里铸造新会话。
   *
   * 默认 false：首次私聊抛 `AttachRequiredError`，由入站层渲染 /attach 列表，
   * 避免在插件默认 workspace 里堆出「未分类」孤儿会话。
   * 只有在「一条会话都没有」或显式 /new 这类场景才传 true。
   */
  allowCreate?: boolean;
}

/**
 * 首次私聊没有绑定会话时的哨兵。
 *
 * 用异常而不是返回值：`getOrCreate` 的调用点很多，返回值改动会漏；
 * 抛出去由入站层统一接住并渲染 attach 列表，其他调用点自然仍按错误处理。
 */
export class AttachRequiredError extends Error {
  readonly code = 'ATTACH_REQUIRED';
  constructor(
    readonly scope: ChatScope,
    readonly peerId: string,
  ) {
    super('no session bound to this peer; attach to an existing session first');
    this.name = 'AttachRequiredError';
  }
}

/** attach 的结果 */
export type AttachOutcome =
  | { ok: true; record: SessionRecord; header: { id?: string; cwd?: string; [key: string]: unknown } }
  | { ok: false; reason: 'not-found' | 'forbidden' | 'open-failed'; sessionId: string; cwd?: string; message?: string };

/** /attach 列表里的一条会话（只带展示与判定需要的字段） */
export interface AttachSessionInfo {
  sessionId: string;
  cwd: string;
  createdAt: number;
  sizeBytes: number;
  /** 会话文件 mtime（毫秒），0 = 读不到 */
  mtime: number;
}

/** system-prompt section 最小结构（name/order/text） */
interface PromptSection {
  name: string;
  order: number;
  text: string;
}

/** system-prompt/assemble waterfall 的 context 最小结构 */
interface AssembleContext {
  agent?: DshAgent;
}

/** system-prompt/assemble 的组装产物最小结构 */
interface AssembledPrompt {
  sections?: PromptSection[];
  [key: string]: unknown;
}

/** 复刻宿主 latestCompletedPrefixBoundary：最后一个 turn/end 起到下一 turn 开始前的边界 */
export function latestCompletedPrefixBoundary(events: readonly unknown[]): number | undefined {
  const list = events as Array<{ type?: string; seq?: number; surfaceOp?: string }>;
  let lastTurnEndSeq: number | undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i];
    if (candidate?.type === 'turn/end') {
      lastTurnEndSeq = candidate.seq;
      break;
    }
  }
  if (lastTurnEndSeq === undefined) return undefined;
  let boundary = lastTurnEndSeq;
  for (const next of list.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break;
    if (next.seq !== undefined) boundary = next.seq;
  }
  return boundary;
}

export class SessionManager {
  private sessions = new Map<string, SessionRecord>();
  /**
   * 同 key 正在进行的 getOrCreate（singleflight）。
   *
   * 斜杠命令与待答问题截获位于 concurrencyGuard 之前（见 gateway/middleware-setup），
   * 与普通消息不串行：同 key 并发进入会各自 resume/create，产出两个 agent，
   * 后写入 sessions 的覆盖前者且前者无人 dispose（泄漏）。
   */
  private inflight = new Map<string, Promise<SessionRecord>>();
  private readonly evictor: IdleEvictor;
  private readonly modelResolver: ModelResolver;
  private readonly ctx: Context;
  private readonly host: HostAdapter;
  private readonly agents: DshAgentRegistry;
  private readonly config: ImQQBotConfig;
  private readonly logger: Logger;
  /** 由 bootstrap 注入的问答通道（ask_user_question → QQ），会话回收时清理其待答问题 */
  public questionChannel?: QuestionChannel;
  /** 由 bootstrap 注入的审批通道（approval/request → QQ），会话回收时清理其待批审批 */
  public approvalChannel?: ApprovalChannel;
  /**
   * 由 bootstrap 注入的每号策略存储（C2C 一号一议）。
   *
   * 命令守卫、/attach 列表过滤、attach() 时的项目校验都从这里取策略，
   * 保证「谁能用哪些命令、能进哪些目录」只有一个事实源。
   */
  public userPolicies?: UserPolicyStore;

  /**
   * 由 bootstrap 注入的接管通道（/attach 的列表渲染与按钮点击处理）。
   *
   * 放在 manager 上而不是只在 CommandDeps 里传：入站层（首次私聊没绑定时）
   * 也要用它渲染列表，两条路径必须共用同一个实例（序号缓存才能对齐）。
   */
  public attachService?: AttachService;

  /**
   * 由 bootstrap 注入的回合进度心跳（/bot-status 观测用）。
   *
   * 用结构类型而不是直接 import ProgressHeartbeat：这里只需要一个快照，
   * 不想让会话层反向依赖 features 层。
   */
  public heartbeat?: {
    snapshot(): { active: number; counts: Record<string, number> };
    stop?(sessionId: string): void;
    /** `/attach` 换下旧会话：心跳降频但不停（旧会话仍在跑） */
    degrade?(sessionId: string): void;
    /** 会话又被绑回来：心跳恢复常规间隔 */
    restore?(sessionId: string): void;
  };

  /** /new 之后的下一次 create 要用的 cwd（一次性，见 takePendingCwd） */
  private readonly pendingCwd = new Map<string, string>();

  /**
   * 被 `/attach` 换下来、但**仍在运行**的会话（sessionId → 记录）。
   *
   * 2026-11-29 用户口径：QQ 网关只是通道，不是会话生死的裁判。`/attach` 只决定
   * 「新消息写进哪条会话」，旧会话正在跑的工作必须继续跑、回复也必须照常投递
   * （出站时加「另一会话」标注）。所以旧记录从 `sessions` 摘出来放进这里，
   * 既不 cancel 也不 dispose。
   *
   * 上限 `MAX_DETACHED`：每换一次会话就多留一条活会话，不设上限就是内存与
   * 后台算力的慢性泄漏；超限时淘汰最早换下的那条（它已经不在对话里了）。
   */
  private readonly detached = new Map<string, SessionRecord>();

  /**
   * 会话 → 最近一回合的出口归属（由 `beginTurn` 在 `turn/start` 写，true=QQ 发起）。
   *
   * 为什么要单独存一份：记录会在 30 分钟闲置后回收，`/attach` 换下的会话也可能被淘汰，
   * 而提问/审批的判定发生在回合中途——那时 `findBySessionId` 可能已经落空。
   * 只看记录的话有两种错法：
   *   ① 记录被回收 → 落到 `resolveBinding` 的持久绑定兜底 → 桌面回合的提问被投到手机上
   *      （2026-11-30 10:15 实测：桌面会话 session-1a2b3c4d 的选择题只出现在 QQ）；
   *   ② 想避免①又会把「QQ 回合跑到一半记录被回收」的提问丢回桌面（2026-11-29 修过）。
   * 按 sessionId 记住回合归属，两种情形就都能判对。记录仍在时以记录为准（更新）。
   */
  private readonly turnEcho = new Map<string, boolean>();

  /** 会话 → 项目名（cwd 目录名），出站「另一会话」标注用 */
  private readonly projectLabels = new Map<string, string>();

  constructor(
    ctx: Context,
    agents: DshAgentRegistry,
    config: ImQQBotConfig,
    logger: Logger,
  ) {
    this.ctx = ctx;
    this.agents = agents;
    this.config = config;
    this.logger = logger;
    this.host = createHostAdapter(ctx, logger);
    this.logger.info(`host adapter capabilities: ${this.host.capabilities.join(', ')}`);
    this.modelResolver = new ModelResolver(ctx, config, logger);

    this.evictor = new IdleEvictor(
      this.sessions,
      config.sessionIdleTimeout,
      (key, record) => {
        // 正在等用户作答（提问/审批）的会话不回收：它「闲置」是因为在等人，
        // 拆掉记录会让问题的后续回复无处可去（旧版直接 cancel 掉 pending，
        // 用户打字时回合已断，文字与答案一起丢失）。
        if (this.questionChannel?.hasPending(key) || this.approvalChannel?.hasPending(key)) {
          this.logger.info(`skip evicting session with pending question/approval: key=${key}`);
          return;
        }
        this.logger.info(`evicting idle session: key=${key}`);
        // 2026-11-30：回收内存记录时心跳必须一起收掉。
        // 以前这里只删 sessions，而心跳定时器不归这张表管，于是 session-9f8e7d6c 的
        // 记录被回收后，`findBySessionId` 落空 → turn/end 走不到 stop → 心跳从 00:04
        // 一路每 2 分钟推到 00:38（n=17），用户 QQ 上一直在弹「任务仍在处理」。
        this.heartbeat?.stop?.(record.sessionId);
        this.sessions.delete(key);
        record.agent.cancel({ kind: 'user' });
        void record.handle.dispose().catch(() => {});
        // 回收会话时统一清理其待答问题/待批审批，避免 pending 悬挂泄漏
        this.questionChannel?.cancelPending(key);
        this.approvalChannel?.cancelPending(key);
      },
    );

    this.registerScopePromptInjection();
  }

  /**
   * 通过 system-prompt/assemble waterfall 注入群聊/私聊额外 system prompt。
   *
   * 该事件在每次 turn 构建 request 时触发；此处按会话 scope（群聊/私聊）
   * 追加对应的额外 prompt section。会话尚未建立（首次 assemble）或未配置
   * 额外 prompt 时原样返回，不做改动。
   */
  private registerScopePromptInjection(): void {
    const assemble = async (
      _assembly: unknown,
      context: AssembleContext,
      next: () => Promise<AssembledPrompt>,
    ): Promise<AssembledPrompt> => {
      const assembled = await next();
      if (!context.agent) return assembled;

      const record = this.findByAgent(context.agent);
      if (!record) return assembled;

      const prompt = record.scope === 'group' ? this.config.groupPrompt : this.config.directPrompt;
      if (!prompt) return assembled;

      return {
        ...assembled,
        sections: [...(assembled.sections ?? []), { name: 'qqbot:scope-prompt', order: 90, text: prompt }],
      };
    };

    (this.ctx as unknown as {
      on(event: 'system-prompt/assemble', handler: typeof assemble): void;
    }).on('system-prompt/assemble', assemble);
  }

  /**
   * 动态获取 agentPresets 服务（可选，未注入时返回 undefined）
   */
  private getPresetsService(): AgentPresetsLike | undefined {
    try {
      return this.ctx.get('agentPresets') as AgentPresetsLike | undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 从 session 持久化 header 读 session 当初的 preset（started 锁定语义）。
   * 读不到（服务缺失 / session 不存在 / 未记录 agentPreset）返回 undefined。
   */
  private async resolvePersistedPreset(sessionId: string): Promise<string | undefined> {
    return (await this.host.sessionHeader(sessionId))?.agentPreset;
  }

  // ── 模型相关（委托给 ModelResolver） ──

  getEffectiveModel(scope: ChatScope, peerId: string): ModelRoute | undefined {
    return this.modelResolver.getEffectiveRoute(this.sessionKey(scope, peerId));
  }

  /**
   * 获取指定 peer 的生效 preset（per-peer 覆盖 > config.preset）
   */
  getEffectivePreset(scope: ChatScope, peerId: string): string | undefined {
    return this.getEffectivePresetByKey(this.sessionKey(scope, peerId));
  }

  /** 按 sessionKey 解析生效 preset */
  private getEffectivePresetByKey(key: string): string | undefined {
    return this.modelResolver.getPreset(key) ?? this.config.preset;
  }

  /**
   * 列出所有可用 preset（/preset 命令用）
   */
  async listPresets(): Promise<PresetEntry[]> {
    const presets = this.getPresetsService();
    if (!presets) return [];
    try {
      const list = await presets.list();
      return list.map((p) => ({ id: p.id, name: p.name, description: p.description }));
    } catch (err) {
      this.logger.warn(`list presets failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * 切换模型（fork + 重建会话，保留历史）
   */
  async setModelOverride(scope: ChatScope, peerId: string, route: ModelRoute): Promise<void> {
    const key = this.sessionKey(scope, peerId);

    this.modelResolver.setOverride(key, route);

    const record = this.sessions.get(key);
    if (!record) {
      this.logger.info(`model pref saved (no active session): key=${key} → ${route.provider}/${route.model}`);
      return;
    }

    await this.rebuildSession(record, { route });
    this.logger.info(`model switched via fork: key=${key} → ${route.provider}/${route.model}`);
  }

  /**
   * 切换指定 peer 的 agent preset（per-peer 覆盖）
   *
   * 已开始的会话保持锁定（blank-session contract）：只持久化为新会话默认，
   * 不 fork/rebuild 当前会话，避免历史工具调用与新 preset 工具集冲突。
   */
  async setPresetOverride(scope: ChatScope, peerId: string, presetId: string): Promise<PresetSwitchOutcome> {
    const key = this.sessionKey(scope, peerId);

    // 1. 校验 preset 存在 + 可加载（broken 拒绝）
    const presets = this.getPresetsService();
    if (!presets) return { ok: false, reason: 'unavailable' };
    let resolved: { id: string; broken?: string };
    try {
      resolved = await presets.resolve(presetId);
    } catch (err) {
      return { ok: false, reason: 'unknown-preset', message: err instanceof Error ? err.message : String(err) };
    }
    if (resolved.broken !== undefined) {
      return { ok: false, reason: 'broken', message: resolved.broken };
    }

    // 2. 持久化 per-peer 覆盖（新会话生效）
    this.modelResolver.setPreset(key, presetId);

    const hasActive = this.sessions.has(key);
    this.logger.info(
      `preset pref saved: key=${key} → ${presetId}${hasActive ? ' (active session locked, next session applies)' : ''}`,
    );
    return { ok: true, presetId };
  }

  /**
   * 清除 per-peer preset 覆盖，回到 config.preset / 默认（新会话生效）
   */
  async clearPresetOverride(scope: ChatScope, peerId: string): Promise<PresetSwitchOutcome> {
    const key = this.sessionKey(scope, peerId);
    this.modelResolver.clearPreset(key);
    this.logger.info(`preset pref cleared: key=${key} (next session applies)`);
    return { ok: true };
  }

  /**
   * fork + 重建会话（保留历史，换 model）
   *
   * options.route 缺省时沿用当前生效值。preset 沿用当前生效 preset（getEffectivePresetByKey）。
   * fork 不可用或失败时降级为 dispose（下次消息重建）。
   */
  private async rebuildSession(
    record: SessionRecord,
    options: { route?: ModelRoute },
  ): Promise<void> {
    const key = record.sessionKey;

    // 对齐宿主官方 fork（commands.fork）：buildForkSeed 产物原样作 seed，
    // create 传 inheritedEventCount + isSeeded + parentSession
    const events = this.host.sessionEvents(record.agent.session);
    const boundary = latestCompletedPrefixBoundary(events);
    if (boundary === undefined) {
      this.logger.warn(`fork unavailable (no completed turn), fallback to dispose: key=${key}`);
      this.sessions.delete(key);
      record.agent.cancel({ kind: 'user' });
      await record.handle.dispose().catch(() => {});
      return;
    }

    const seed = await this.host.buildForkSeed(events, boundary);
    if (seed === undefined) {
      this.logger.warn(`fork seed unavailable (old host), fallback to dispose: key=${key}`);
      this.sessions.delete(key);
      record.agent.cancel({ kind: 'user' });
      await record.handle.dispose().catch(() => {});
      return;
    }

    const childId = SessionId(mintSessionId());
    // fork 出来的子会话必须落在**父会话自己的目录**：否则在 QQ 里改一次
    // /model 或 /preset 就会 fork 出一条落在插件默认 workspace 的「未分类」会话，
    // 桌面端那条原会话被甩在后面（这是「未分类会反复长出来」的第三个来源）。
    const parentCwd = (await this.host.sessionHeader(record.sessionId))?.cwd
      ?? this.createCwd(record.scope, record.peerId, record.senderId);
    const effectiveRoute = options.route ?? this.modelResolver.getEffectiveRoute(key);
    const composed = await this.composePreset(this.getEffectivePresetByKey(key));
    const created = await this.agents.create({
      sessionId: childId,
      seed,
      inheritedEventCount: boundary + 1,
      meta: {
        cwd: parentCwd,
        isSeeded: true,
        // 旧版宿主的 delivery 豁免要求 parentSession，新版忽略——都传
        parentSession: record.sessionId,
        ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
      },
      ...(effectiveRoute ? { agentOptions: effectiveRoute } : {}),
      ...(composed.setup ? { setup: composed.setup } : {}),
    });

    this.modelResolver.setSessionId(key, childId);

    const oldHandle = record.handle;
    record.sessionId = childId;
    record.agent = created.agent;
    record.handle = created;
    record.agentPreset = composed.agentPreset;
    record.lastActivity = Date.now();

    void oldHandle.dispose().catch(() => {});
    // fork 出来的子会话同样要挂进侧边栏：否则改一次 /model 或 /preset 之后，
    // 桌面上那条会话就退回「未分类」，与本 fork 的侧边栏能力自相矛盾。
    void this.attachWorkspace(childId, parentCwd);
    this.logger.info(`session rebuilt via fork: key=${key} preset=${composed.agentPreset ?? 'none'} sessionId=${childId}`);
  }

  clearModelOverride(scope: ChatScope, peerId: string): void {
    const key = this.sessionKey(scope, peerId);
    this.modelResolver.clearOverride(key);
    this.modelResolver.clearSessionId(key);
  }

  async listAvailableModels(): Promise<ModelEntry[]> {
    return this.modelResolver.listModels();
  }

  listProviders(): string[] {
    return this.modelResolver.listProviders();
  }

  // ── 会话状态 / 统计 ──

  getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined {
    return this.sessions.get(this.sessionKey(scope, peerId));
  }

  getStatus(scope: ChatScope, peerId: string): SessionStatus {
    const record = this.getSessionRecord(scope, peerId);
    const route = this.getEffectiveModel(scope, peerId);

    return {
      active: !!record,
      sessionId: record?.sessionId,
      provider: route?.provider,
      model: route?.model,
      preset: record?.agentPreset,
      lastActivity: record?.lastActivity,
      messageCount: this.countMessages(record),
    };
  }

  getTokenUsage(scope: ChatScope, peerId: string): TokenUsageStats {
    const record = this.getSessionRecord(scope, peerId);
    const stats: TokenUsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (!record) return stats;

    const events = this.host.sessionEvents(record.agent.session) as readonly SessionEventLike[];
    if (!events) return stats;

    for (const event of events) {
      if (event.type !== 'assistant/message' || !event.usage) continue;
      stats.input += event.usage.input ?? 0;
      stats.output += event.usage.output ?? 0;
      stats.cacheRead += event.usage.cacheRead ?? 0;
      stats.cacheWrite += event.usage.cacheWrite ?? 0;
    }

    return stats;
  }

  exportMarkdown(scope: ChatScope, peerId: string): string {
    const record = this.getSessionRecord(scope, peerId);
    if (!record) return '';

    const events = this.host.sessionEvents(record.agent.session) as readonly SessionEventLike[];
    if (!events || events.length === 0) return '';

    const lines: string[] = [`# QQ 会话导出\n`, `> session: ${record.sessionId}\n`];

    for (const event of events) {
      if (event.type === 'user/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 用户\n\n${text}\n`);
      } else if (event.type === 'assistant/message') {
        const text = extractMessageText(event.message);
        if (text) lines.push(`## 助手\n\n${text}\n`);
      }
    }

    return lines.join('\n');
  }

  private countMessages(record: SessionRecord | undefined): number {
    if (!record) return 0;
    const events = this.host.sessionEvents(record.agent.session) as readonly SessionEventLike[];
    if (!events) return 0;

    let count = 0;
    for (const event of events) {
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        count += 1;
      }
    }
    return count;
  }

  // ── Session 生命周期管理 ──

  private sessionKey(scope: ChatScope, peerId: string): string {
    return `qqbot:${this.config.appId}:${scope}:${peerId}`;
  }

  /** prefs 命中沿用；miss 返回 0.5.x 派生候选，由 getOrCreate 按 resume 结果迁移或铸造 */
  private currentSessionId(sessionKey: string): string {
    return this.modelResolver.getSessionId(sessionKey) ?? legacyDerivedSessionId(sessionKey);
  }

  /** 候选命中后落盘，后续永远走 prefs */
  private persistSessionId(sessionKey: string, sessionId: string): void {
    if (this.modelResolver.getSessionId(sessionKey) !== sessionId) {
      this.modelResolver.setSessionId(sessionKey, sessionId);
    }
  }

  private async composePreset(presetId?: string): Promise<PresetComposition> {
    const presets = this.getPresetsService();
    if (!presets) return {};

    try {
      const resolved = await presets.resolve(presetId);
      const resolvedId = resolved.id;
      return {
        agentPreset: resolvedId,
        setup: async (agentCtx: Context) => {
          await presets.mount(agentCtx, resolvedId);
        },
      };
    } catch (err) {
      this.logger.warn(
        `im-qqbot: preset ${presetId ?? '(default)'} unavailable: ${err instanceof Error ? err.message : String(err)} — using host composition`,
      );
      return {};
    }
  }

  /** 获取或恢复或创建会话（get → resume → create）；同 key 并发合并为一次 */
  async getOrCreate(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
    options?: GetOrCreateOptions,
  ): Promise<SessionRecord> {
    const key = this.sessionKey(scope, peerId);
    // 每条入站消息顺手清一次闲置的「另一会话」：它们不归 IdleEvictor 管（那张表只
    // 看当前绑定），不主动扫就会一直占着 agent 与定时器。
    this.sweepDetached();
    const existing = this.sessions.get(key);

    if (existing) {
      existing.replyTarget = replyTarget;
      existing.lastActivity = Date.now();
      return existing;
    }

    // singleflight：同 key 并发复用同一次 resume/create，后到者只更新回复目标
    const pending = this.inflight.get(key);
    if (pending) {
      const shared = await pending;
      shared.replyTarget = replyTarget;
      shared.lastActivity = Date.now();
      return shared;
    }

    const task = this.openSession(key, scope, peerId, senderId, replyTarget, options);
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }

  /** getOrCreate 的实际打开流程（已通过 singleflight 保证同 key 串行） */
  private async openSession(
    key: string,
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
    options?: GetOrCreateOptions,
  ): Promise<SessionRecord> {
    const route = this.modelResolver.getEffectiveRoute(key);
    // prefs 命中 = 已知存量会话；miss 时取 0.5.x 派生 id 仅作存量探测候选，不用于新建
    const candidateIsLegacy = this.modelResolver.getSessionId(key) === undefined;
    let sessionId = SessionId(this.currentSessionId(key));
    this.logger.info(`getOrCreate: key=${key} route=${route ? `${route.provider}/${route.model}` : 'host-default'} sessionId=${sessionId}`);

    let agent: DshAgent;
    let handle: DshAgentHandle | undefined;
    let agentPreset: string | undefined;
    /** 新建路径实际使用的 cwd：工作区挂载要用原值，不能拿全局 workspaceDir() 顶替 */
    let createdCwd: string | undefined;

    const live = this.agents.get(sessionId);
    if (live) {
      agent = live;
      this.persistSessionId(key, sessionId);
      this.logger.info(`reusing live agent: key=${key}`);
    } else {
      // preset 只解析一次：resume/create 共用同一组合，避免重复 resolve/mount 目录。
      // 优先 session 当初的 preset（started 锁定语义），无则用当前 effective preset。
      // preset 优先级：会话自己的 → 该号策略指定的 → 全局生效值
      // 群聊里「该号」= 该群内该成员（access.groups[群].users[群成员]）
      const userPreset = this.userPolicies?.resolveFor(scope, peerId, senderId)?.preset || undefined;
      const presetId = (await this.resolvePersistedPreset(sessionId)) ?? userPreset ?? this.getEffectivePresetByKey(key);
      const composed = await this.composePreset(presetId);
      agentPreset = composed.agentPreset;
      try {
        const resumeRoute = this.modelResolver.getResumeRoute(key);
        const resumed = await this.agents.resume({
          resumeSessionId: sessionId,
          ...(resumeRoute ? { agentOptions: resumeRoute } : {}),
          ...(composed.setup ? { setup: composed.setup } : {}),
        });
        agent = resumed.agent;
        handle = resumed;
        // 0.5.x 迁移：候选命中老会话，沿用并落盘
        this.persistSessionId(key, sessionId);
        this.logger.info(`resumed session: key=${key} preset=${agentPreset ?? 'none'} route=${resumeRoute ? `${resumeRoute.provider}/${resumeRoute.model}` : 'session-own'}`);
      } catch (err) {
        if (!(await this.mayCreateAfterResumeFailure(key, sessionId, err))) throw err;
        // 首次私聊且没有任何绑定：不铸造新会话，交给 /attach 接管已有会话。
        // 群聊保持自动新建（群没有「接管桌面会话」的语义，且默认共享一条会话）。
        if (scope === 'c2c' && candidateIsLegacy && options?.allowCreate !== true) {
          throw new AttachRequiredError(scope, peerId);
        }
        sessionId = this.resolveCreateId(key, sessionId, candidateIsLegacy);
        const createCwd = this.takePendingCwd(key) ?? this.createCwd(scope, peerId, senderId);
        createdCwd = createCwd;
        const created = await this.agents.create({
          sessionId,
          meta: {
            cwd: createCwd,
            ...(agentPreset ? { agentPreset } : {}),
          },
          ...(route ? { agentOptions: route } : {}),
          ...(composed.setup ? { setup: composed.setup } : {}),
        });
        agent = created.agent;
        handle = created;
        this.persistSessionId(key, sessionId);
        this.logger.info(`created new session: key=${key} sessionId=${sessionId} preset=${agentPreset ?? 'none'}`);
      }
    }

    const record: SessionRecord = {
      sessionKey: key,
      sessionId,
      agent,
      handle: handle ?? { agent, dispose: async () => {} },
      replyTarget,
      scope,
      peerId,
      senderId,
      lastActivity: Date.now(),
      agentPreset,
    };

    this.sessions.set(key, record);

    // 挂载到对应工作区（侧边栏可见性）；fail-soft、异步执行，不阻塞消息处理。
    // 宿主只在客户端 session.create RPC 时挂载会话，插件会话不走那条路径，
    // 闲置回收后会从侧边栏消失（详见 host/adapter.ts 的 attachSessionToWorkspace）。
    void this.attachWorkspace(sessionId, createdCwd);

    // 这条会话原本是「另一会话」（用户又 /attach 回来）：撤掉降频，恢复常规心跳
    if (this.detached.delete(sessionId)) {
      this.heartbeat?.restore?.(sessionId);
      appendQuestionDiag('attach', { mode: 'reattach', id: sessionId, key });
    }
    return record;
  }

  /**
   * 把会话挂到它自己的工作区（侧边栏可见性），永不抛出。
   *
   * 宿主的 `attachSession` 会校验 `header.cwd`（realpath 后须等于工作区 path），
   * 所以 cwd 必须与会话 meta.cwd 同源。本 fork 新建会话的 cwd 由 `createCwd()`
   * 按该号/该群的项目目录决定，未必等于全局 `workspaceDir()`；resume 路径则要取
   * 会话自己的 `header.cwd`。因此按「新建实参 → header.cwd → workspaceDir()」
   * 依次求真值，取到哪个用哪个。
   *
   * 调用点是 `void this.attachWorkspace(...)`，没有 `.catch()`：一旦本方法 reject
   * 就是一条未处理的 rejection。`sessionHeader` 与 `attachSessionToWorkspace` 自身
   * 会吞错，但 `workspaceDir()` 里的 `resolveAgentCwd` / `mkdirSync` 会抛，宿主实现
   * 也未必守约，所以这里用 try/catch 兜底，让「永不抛出」成为本方法的自身属性。
   */
  private async attachWorkspace(sessionId: string, createdCwd?: string): Promise<void> {
    try {
      const cwd = createdCwd ?? (await this.host.sessionHeader(sessionId))?.cwd ?? this.workspaceDir();
      await this.host.attachSessionToWorkspace(sessionId, cwd);
    } catch (err) {
      // 侧边栏归属失败绝不能反过来影响消息处理
      this.logger.warn(
        `im-qqbot: 会话 ${sessionId} 挂载工作区失败（已忽略）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * resume 失败后是否允许首次创建。
   *
   * 只有「会话确实不在盘上」才可创建：损坏/占用/后端故障沿用同一 id 重建，会把
   * 同一 sessionId 写进多个 project 目录，宿主 `list()` 随后报 duplicate，会话
   * 列表整体打不开（对齐宿主 `restoreOrCreateConfigured` 的 fail-loud 语义）。
   *
   * @returns 允许创建返回 true；拒绝时已记录 warn，调用方应抛出原 resume 错误。
   */
  private async mayCreateAfterResumeFailure(key: string, sessionId: string, resumeError: unknown): Promise<boolean> {
    const context = `key=${key} sessionId=${sessionId} resumeErr=${errorText(resumeError)}`;
    let exists: boolean | undefined;
    try {
      exists = await this.host.sessionExists(sessionId);
    } catch (probeError) {
      // 求证本身失败（持久化后端故障）：无法断言不在盘上，按存在处理
      this.logger.warn(`refusing to recreate session, existence unknown: ${context} probeErr=${errorText(probeError)}`);
      return false;
    }
    if (exists === true) {
      this.logger.warn(`refusing to recreate existing session: ${context}`);
      return false;
    }
    if (exists === undefined) {
      // 宿主无 sessionPersistence.stat：没有求证手段，只能按 resume 结果创建（= 修复前行为）
      this.logger.warn(`creating session without existence check (host lacks sessionPersistence.stat): ${context}`);
    }
    return true;
  }

  /**
   * 确认候选会话缺失后决定用哪个 id 新建。
   *
   * - resume 等待期间 prefs 被并发改写（`/new` 换新会话）：采用 prefs 的最新 id，
   *   否则内存与 prefs 指向不同会话，重启后用户被切走；
   * - 候选来自 0.5.x 确定性派生：一律铸造新 id，确定性 id 不进入新建路径；
   * - 候选来自 prefs 且确认缺失：沿用该 id 新建，prefs 无需改写。
   */
  private resolveCreateId(key: string, candidate: SessionId, candidateIsLegacy: boolean): SessionId {
    const latest = this.modelResolver.getSessionId(key);
    if (latest !== undefined && latest !== candidate) {
      this.logger.info(`adopting concurrently written session id: key=${key} sessionId=${latest}`);
      return SessionId(latest);
    }
    if (candidateIsLegacy) {
      const minted = SessionId(mintSessionId());
      this.logger.info(`migrated to minted session id: key=${key} sessionId=${minted}`);
      return minted;
    }
    return candidate;
  }

  findBySessionId(sessionId: string): SessionRecord | undefined {
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) return record;
    }
    // 被 /attach 换下但仍在跑的会话也必须找得到：出站投递、问题作答都靠这条路径
    return this.detached.get(sessionId);
  }

  /**
   * 记一张「这轮是 QQ 发起的」票（inbound 在 `followup` 之前调用）。
   *
   * 只发票，不动 `echoToQQ`：QQ 消息可能排在一个正在跑的桌面回合后面，此时把
   * 当前回合翻成"回推"就又把话推到手机上了。归属由 `beginTurn` 在 `turn/start`
   * 时一次性定死。
   */
  armQqTurn(sessionId: string): void {
    const record = this.findBySessionId(sessionId);
    if (record === undefined) return;
    record.qqTurnArmed = (record.qqTurnArmed ?? 0) + 1;
    // 这条 QQ 消息到的时候若已有一轮在跑，那一轮起跑早于本条消息，一定不是它发起的。
    // 先把归属钉成 false：否则「回合跑到一半才绑上 QQ」的记录 `echoToQQ` 还是
    // undefined，出站按旧行为回推，就会把正在跑那一轮的尾巴推到手机上
    // （2026-11-30 08:29 实测：桌面回合跑到一半 QQ 来信绑定，turn/start 那次没收到）。
    const running = record.agent.status === 'running';
    if (running) {
      record.echoToQQ = false;
      this.rememberTurnEcho(sessionId, false);
    }
    appendQuestionDiag('turn', { mode: 'arm', id: sessionId, armed: record.qqTurnArmed, running });
  }

  /**
   * 回合开始：消费一张票，定这一轮的出口。
   *
   * 消费到 → 本轮由 QQ 发起 → 回推 QQ；没消费到 → 桌面/终端发起的回合 → 本轮
   * 全程不推（文本/工具结果/交付文件/心跳/审批/提问都看 `echoToQQ`）。
   *
   * @returns 本轮是否回推 QQ。找不到记录时返回 true（沿用旧行为，不改变未托管会话）。
   */
  beginTurn(sessionId: string): boolean {
    const record = this.findBySessionId(sessionId);
    if (record === undefined) {
      // 没有记录 ⇒ qqbot 没在托管这个会话 ⇒ 这一轮不是 QQ 发起的。
      // 返回值仍是 true（保住未托管会话的旧语义，出站没有记录也就没有投递目标），
      // 但归属表要显式写 false：否则提问/审批会经 `resolveBinding` 的持久绑定兜底
      // 被投到手机上，桌面端看不见题（2026-11-30 10:15 实测）。
      this.rememberTurnEcho(sessionId, false);
      appendQuestionDiag('turn', { mode: 'no-record', id: sessionId, echo: false });
      return true;
    }
    const armed = record.qqTurnArmed ?? 0;
    if (armed > 0) {
      record.qqTurnArmed = armed - 1;
      record.echoToQQ = true;
    } else {
      record.echoToQQ = false;
    }
    this.rememberTurnEcho(sessionId, record.echoToQQ);
    appendQuestionDiag('turn', { mode: 'start', id: sessionId, echo: record.echoToQQ, armed: record.qqTurnArmed });
    return record.echoToQQ;
  }

  /**
   * 这一回合的出口归属（true=QQ 发起）。
   *
   * 记录还在就实时读记录（`beginTurn` 每次 `turn/start` 都会重写），
   * 记录已被回收就读最近一次 `turn/start` 写下的值；都没有则 `undefined`（当「不是 QQ」处理）。
   */
  turnEchoOf(sessionId: string): boolean | undefined {
    return this.findBySessionId(sessionId)?.echoToQQ ?? this.turnEcho.get(sessionId);
  }

  /** 记住一条归属，并按条数上限修剪（长期进程里会话只增不减，必须兜住内存） */
  private rememberTurnEcho(sessionId: string, echo: boolean): void {
    this.turnEcho.set(sessionId, echo);
    while (this.turnEcho.size > MAX_TURN_ECHO) {
      const oldest = this.turnEcho.keys().next();
      if (oldest.done === true) return;
      this.turnEcho.delete(oldest.value);
    }
  }

  findByAgent(agent: DshAgent): SessionRecord | undefined {
    for (const record of this.sessions.values()) {
      if (record.agent === agent) return record;
    }
    for (const record of this.detached.values()) {
      if (record.agent === agent) return record;
    }
    return undefined;
  }

  /**
   * 该会话是否已被 `/attach` 换下（不再接收 QQ 新消息，但仍在跑）。
   *
   * 出站据此加「【另一会话 · 项目】」前缀——用户同时有多条会话在跑时，
   * 必须一眼看出这条回复来自哪一条（2026-11-29 要求）。
   */
  isDetached(sessionId: string): boolean {
    return this.detached.has(sessionId);
  }

  /** 会话的项目名（cwd 目录名），拿不到时退回短会话号；结果缓存，出站同步路径要快 */
  async projectLabel(sessionId: string): Promise<string> {
    const cached = this.projectLabels.get(sessionId);
    if (cached !== undefined) return cached;
    const cwd = await this.sessionCwd(sessionId).catch(() => undefined);
    const label = cwd ? basename(cwd) : `会话 ${sessionId.replace(/^session-/, '').slice(0, 8)}`;
    this.projectLabels.set(sessionId, label);
    return label;
  }

  /**
   * 把一条记录从「当前绑定」降级为「另一会话」，但**不杀它**。
   *
   * 2026-11-29 之前的做法是 `sessions.delete` + `agent.cancel` + `handle.dispose`：
   * 于是 `/attach` 一切走，旧会话正在跑的回合当场断掉，出站也再找不到这条记录
   * （回复静默丢弃），可心跳定时器不归这张表管、照旧每 2 分钟推一条——用户看到
   * 的就是「50 分钟里一直在弹一个早就切走的会话的提醒」。
   */
  private detachRecord(record: SessionRecord, reason: 'attach' | 'cap' | 'idle'): void {
    if (reason === 'attach') {
      this.detached.set(record.sessionId, record);
      this.heartbeat?.degrade?.(record.sessionId);
      appendQuestionDiag('attach', {
        mode: 'detach',
        id: record.sessionId,
        key: record.sessionKey,
        detached: this.detached.size,
      });
      this.sweepDetached();
      return;
    }
    this.detached.delete(record.sessionId);
    this.heartbeat?.stop?.(record.sessionId);
    record.agent.cancel({ kind: 'user' });
    void record.handle.dispose().catch(() => {});
    appendQuestionDiag('attach', { mode: `detach-${reason}`, id: record.sessionId, key: record.sessionKey });
  }

  /** 清掉闲置的、以及超出上限的「另一会话」记录（不碰还在跑回合的） */
  private sweepDetached(): void {
    const idleTimeout = this.config.sessionIdleTimeout;
    const now = Date.now();
    for (const record of [...this.detached.values()]) {
      const busy = record.agent.status !== 'idle';
      if (busy) continue;
      if (idleTimeout > 0 && now - record.lastActivity > idleTimeout) {
        this.detachRecord(record, 'idle');
      }
    }
    const records = [...this.detached.values()];
    const overflow = records.length - MAX_DETACHED_SESSIONS;
    if (overflow <= 0) return;
    for (const record of records.slice(0, overflow)) {
      this.detachRecord(record, 'cap');
    }
  }

  /**
   * sessionId → QQ 会话绑定，**内存记录缺失也能反查**（问题桥接用）。
   *
   * 背景：IdleEvictor 会删掉内存记录但保留 prefs 里的绑定。若只按内存查，
   * 会话一被回收，ask_user_question 就退回桌面端弹框——QQ 侧全程收不到问题，
   * 用户随后发的文字被当成「下一轮消息」顶在阻塞回合上，最终随提问中断一起丢失。
   *
   * replyTarget 来源优先内存记录（最新被动回复目标），否则用 msgId 缓存的最近一条，
   * 保证走被动回复（msg_id）而非主动推送（有配额与频次限制）。
   */
  resolveBinding(
    sessionId: string,
  ): { sessionKey: string; scope: ChatScope; peerId: string; replyTarget?: ReplyTarget } | undefined {
    if (!sessionId) return undefined;
    const live = this.findBySessionId(sessionId);
    if (live) {
      return { sessionKey: live.sessionKey, scope: live.scope, peerId: live.peerId, replyTarget: live.replyTarget };
    }
    const sessionKey = this.modelResolver.findSessionKeyBySessionId(sessionId);
    if (!sessionKey) return undefined;
    const parts = sessionKey.split(':');
    if (parts.length !== 4 || parts[0] !== 'qqbot') return undefined;
    const scope = parts[2] === 'group' ? 'group' : parts[2] === 'c2c' ? 'c2c' : undefined;
    const peerId = parts[3];
    if (!scope || !peerId) return undefined;
    const cached = getCachedReplyIds(scope, peerId)[0];
    const replyTarget: ReplyTarget | undefined = cached
      ? {
          scope,
          targetId: peerId,
          ...(cached.kind === 'msg' ? { msgId: cached.id } : { eventId: cached.id }),
        }
      : undefined;
    return { sessionKey, scope, peerId, ...(replyTarget ? { replyTarget } : {}) };
  }

  /** (scope, peerId) → 绑定中的 sessionId，不要求会话在线（问题作答路由用） */
  sessionIdFor(scope: ChatScope, peerId: string): string | undefined {
    return this.modelResolver.getSessionId(this.sessionKey(scope, peerId));
  }

  /** 取消指定会话当前的回合（QQ「取消」按钮 = 停止这次工作） */
  cancelAgent(sessionId: string): void {
    this.findBySessionId(sessionId)?.agent.cancel({ kind: 'user' });
  }

  async remove(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    const record = this.sessions.get(key);
    this.modelResolver.setSessionId(key, mintSessionId());

    if (!record) return;
    this.sessions.delete(key);
    record.agent.cancel({ kind: 'user' });
    await record.handle.dispose().catch(() => {});
    this.logger.info(`session removed: key=${key}`);
  }

  /**
   * 「开新会话」——专供 /new。
   *
   * 与裸 `remove()` 的差别只有一点：**继承当前会话的项目目录**。
   * 否则 `/new` 会把 cwd 退回插件默认 workspace，桌面端里立刻多出一条「未分类」——
   * 用户说的「开新会话」通常指「同一个项目、新的上下文」，不是「换个目录」。
   *
   * 群聊例外：群会话的目录由群自己决定（`workspace/<群名>-<openid>`），不继承旧会话的
   * cwd——否则老群会话落在 C 盘时，`/new` 会一直把它黏在 C 盘，搬不进群专属目录。
   */
  async newSession(scope: ChatScope, peerId: string): Promise<void> {
    const key = this.sessionKey(scope, peerId);
    if (scope !== 'group') {
      const previousCwd = await this.currentCwd(key);
      if (previousCwd) this.pendingCwd.set(key, previousCwd);
    }
    await this.remove(scope, peerId);
  }

  /** 当前绑定会话的 cwd（活跃记录优先，其次问宿主头信息；都拿不到返回 undefined） */
  private async currentCwd(key: string): Promise<string | undefined> {
    const sessionId = this.sessions.get(key)?.sessionId ?? this.modelResolver.getSessionId(key);
    if (!sessionId) return undefined;
    return this.sessionCwd(sessionId);
  }

  /**
   * 某个会话在盘上的工作目录。
   *
   * 文件发送白名单要按「会话真实目录」而不是插件 workspace 判定 —— 会话可能
   * 是 /attach 接管来的、落在任意项目目录下，只认 workspace 会误判为越界。
   */
  async sessionCwd(sessionId: string): Promise<string | undefined> {
    if (!sessionId) return undefined;
    try {
      const header = await this.host.sessionHeader(sessionId);
      const cwd = header?.cwd;
      return typeof cwd === 'string' && cwd ? cwd : undefined;
    } catch {
      return undefined;
    }
  }

  /** 按 agent 反查会话目录（qqbot_send_file 工具用） */
  async cwdForAgent(agent: DshAgent): Promise<string | undefined> {
    const record = this.findByAgent(agent);
    return record ? this.sessionCwd(record.sessionId) : undefined;
  }

  /** 一次性消费：/new 之后的下一次 create 用它作为 cwd */
  private takePendingCwd(key: string): string | undefined {
    const cwd = this.pendingCwd.get(key);
    if (cwd !== undefined) this.pendingCwd.delete(key);
    return cwd;
  }

  /** Agent 工作目录：显式配置优先，缺省独立目录 ~/.dsh-qqbot/workspace（不随宿主进程 cwd） */
  private workspaceCache: string | undefined;
  private workspaceDir(): string {
    if (this.workspaceCache) return this.workspaceCache;
    const dir = resolveAgentCwd(this.config.cwd);
    mkdirSync(dir, { recursive: true });
    this.workspaceCache = dir;
    return dir;
  }

  /**
   * 新建会话时的工作目录（只影响「从零新建」；resume / fork 一律用会话自己的 cwd）。
   *
   * 优先级：该号策略里的第一个项目目录 → 群会话专属目录（仅群聊）→ 全局 config.cwd
   * → 插件默认 workspace。也就是说：给某个号配了 `projects: [D:\proj]` 之后，它在 QQ 里
   * 新建的会话直接落在该项目里，桌面端能正常归类，不会再出现「未分类」。
   *
   * 群聊里「该号」= 该群内该成员（`access.groups[群].users[群成员]`）。成员没配项目时，
   * 群会话落在 **插件仓库/workspace/<群名或 group>-<群openid前8位>**，不再落到 C 盘的
   * `~/.dsh-qqbot/workspace`——群里的产出属于这个机器人项目，放系统盘只会越堆越大。
   */
  private createCwd(scope: ChatScope, peerId: string, senderId: string): string {
    const policy = this.userPolicies?.resolveFor(scope, peerId, senderId);
    const first = policy?.projectsRaw?.find((p) => p.trim().length > 0);
    if (first) {
      const dir = resolve(first);
      try {
        mkdirSync(dir, { recursive: true });
      } catch {
        /* 目录建不出来就退回默认，不阻断新建 */
      }
      return dir;
    }
    if (scope === 'group' && peerId) return this.groupWorkspace(peerId);
    return this.workspaceDir();
  }

  /**
   * 某个群专属的工作目录（按需创建）。
   *
   * 目录名取「群名（access.groups 里的 label）+ 群 openid 前 8 位」：带上 openid 前缀，
   * 两个都叫「测试群」的群才不会挤进同一个目录。没声明 label 就只用 openid。
   */
  groupWorkspace(groupOpenid: string): string {
    const label = resolveGroupPolicy(this.config, groupOpenid).label;
    const dir = groupWorkspaceDir(this.config.groupWorkspaceRoot, groupOpenid, label);
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      this.logger.warn(`im-qqbot: 群工作区创建失败（${dir}）：${err instanceof Error ? err.message : String(err)}`);
      return this.workspaceDir();
    }
    return dir;
  }

  /**
   * 可供 /attach 选择的会话清单（按最近活跃时间倒序）。
   *
   * 过滤规则（每一条都对应一类真实的噪音来源）：
   * - 只要 `session-` 前缀：宿主约定裸 UUID 是子代理会话，接管它毫无意义；
   * - 排除 `parentSession` 非空的：那是 fork 出来的子会话；
   * - 排除 cwd 为空的：没有项目目录就无从判断权限与归类；
   * - 该号项目白名单之外的一律不出现（不泄露别人的会话标题）。
   */
  async listAttachSessions(
    openid: string,
    scope: ChatScope = 'c2c',
    peerId = '',
  ): Promise<AttachSessionInfo[]> {
    const snapshots = await this.host.listSessions();
    const out: AttachSessionInfo[] = [];
    for (const snapshot of snapshots) {
      const header = snapshot.header;
      const sessionId = typeof header?.id === 'string' ? header.id : '';
      if (!sessionId.startsWith('session-')) continue;
      if (header?.parentSession) continue;
      const cwd = typeof header?.cwd === 'string' ? header.cwd : '';
      if (!cwd) continue;
      if (openid && this.userPolicies && !this.userPolicies.projectAllowedFor(scope, peerId || openid, openid, cwd)) continue;

      let mtime = 0;
      const path = snapshot.location?.path;
      if (path) {
        try {
          mtime = (await statFile(path)).mtimeMs;
        } catch {
          /* 文件刚被删/被移动：按 0 处理，排序靠后 */
        }
      }
      out.push({
        sessionId,
        cwd,
        createdAt: typeof header?.createdAt === 'number' ? header.createdAt : 0,
        sizeBytes: snapshot.sizeBytes ?? 0,
        mtime,
      });
    }
    out.sort((a, b) => (b.mtime || b.createdAt) - (a.mtime || a.createdAt));
    return out;
  }

  /**
   * 接管一条已有会话（/attach 的执行体）。
   *
   * 顺序刻意是「先校验、再落绑定、最后真打开」：
   * 1. 会话必须存在；
   * 2. 该号必须有权进入该会话的项目目录（`projects` 白名单，空 = 不限）；
   * 3. 落 prefs 绑定（唯一持久来源）并解绑旧会话的 agent；
   * 4. 复用 getOrCreate 完成 live 复用 / resume —— 与普通消息走同一条路径，
   *    保证 attach 之后的第一条消息不会走岔；
   * 5. 失败则回滚绑定，不留「指向不存在会话」的脏映射。
   */
  async attach(
    scope: ChatScope,
    peerId: string,
    sessionId: string,
    senderId: string,
    replyTarget: ReplyTarget,
  ): Promise<AttachOutcome> {
    const key = this.sessionKey(scope, peerId);
    const header = await this.host.sessionHeader(sessionId);
    if (!header) return { ok: false, reason: 'not-found', sessionId };

    const cwd = header.cwd ?? '';
    if (
      cwd
      && this.userPolicies
      && senderId
      && !this.userPolicies.projectAllowedFor(scope, peerId, senderId, cwd)
    ) {
      return { ok: false, reason: 'forbidden', sessionId, cwd };
    }

    const previous = this.modelResolver.getSessionId(key);
    const existing = this.sessions.get(key);
    if (existing && existing.sessionId !== sessionId) {
      // 2026-11-29 用户口径校正：QQ 网关只是通道，不是会话生死的裁判。
      // attach 只决定「新消息写进哪条会话」，旧会话正在跑的工作不该被杀掉：
      // 记录摘到 detached 里继续活着（出站仍投递、带「另一会话」标注），
      // 心跳降频到 10 分钟一次而不是停掉。
      this.sessions.delete(key);
      if (cwd) this.projectLabels.set(existing.sessionId, basename(cwd) || existing.sessionId);
      this.detachRecord(existing, 'attach');
    }

    this.modelResolver.setSessionId(key, sessionId);
    try {
      const record = await this.getOrCreate(scope, peerId, senderId, replyTarget, { allowCreate: false });
      this.logger.info(`attached: key=${key} sessionId=${sessionId} cwd=${cwd || '(unknown)'}`);
      return { ok: true, record, header };
    } catch (err) {
      // 回滚：绑定失败时不能让 peer 停在一个打不开的会话上
      if (previous === undefined) this.modelResolver.clearSessionId(key);
      else this.modelResolver.setSessionId(key, previous);
      this.logger.warn(
        `attach failed, binding rolled back: key=${key} sessionId=${sessionId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, reason: 'open-failed', sessionId, message: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 原地压缩当前会话历史（保留 sessionId，用摘要替换旧历史）。
   *
   * compaction 是 preset 作用域服务，经 host adapter 从会话 preset 解析，
   * 全局注册的部署再兜底。这是「压缩上下文」的语义，区别于 remove() 的「换新会话」。
   */
  async compact(
    scope: ChatScope,
    peerId: string,
    revive?: { senderId: string; replyTarget: ReplyTarget },
  ): Promise<CompactOutcome> {
    const key = this.sessionKey(scope, peerId);
    let record = this.sessions.get(key);
    if (!record) {
      // 无活跃会话（重启/闲置回收）时从磁盘拉起，历史在磁盘上仍可压缩
      if (!revive) return { ok: false, reason: 'no-session' };
      try {
        record = await this.getOrCreate(scope, peerId, revive.senderId, revive.replyTarget);
      } catch (err) {
        // 首次私聊未绑定会话：本来就没有历史可压，按「无活跃会话」回报，
        // 不把 AttachRequiredError 抛到命令层（用户看到的是「先去 /attach」而不是压缩失败）
        if (err instanceof AttachRequiredError) return { ok: false, reason: 'no-session' };
        throw err;
      }
    }
    if (record.agent.status !== 'idle') return { ok: false, reason: 'busy' };

    const compaction = (await this.host.serviceFor(record.agent, 'compaction')
      ?? this.host.globalService('compaction')) as CompactionServiceLike | undefined;
    if (!compaction) return { ok: false, reason: 'unavailable' };

    const route = this.modelResolver.getEffectiveRoute(key);
    const agentCtx = {
      session: record.agent.session,
      options: { provider: route?.provider, model: route?.model },
      runMaintenance: record.agent.runMaintenance.bind(record.agent),
    };

    try {
      const result = await compaction.compactNow(agentCtx, new AbortController().signal);
      if (result === null) return { ok: true, shadowed: 0, tokens: 0 };
      return { ok: true, shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      // summary = 摘要没有更小 = 历史不足以压缩，属正常结果而非失败
      if (code === 'summary') {
        return { ok: true, shadowed: 0, tokens: 0 };
      }
      // 其他 ManualCompactionError 预期失败，给友好文案（debug 记录，不 warn 刷屏）
      if (code !== undefined && code in COMPACTION_ERROR_HINTS) {
        this.logger.debug(`compact declined: key=${key} code=${code}`);
        return { ok: false, reason: 'failed', message: COMPACTION_ERROR_HINTS[code] };
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`compact failed: key=${key} err=${message}`);
      return { ok: false, reason: 'failed', message };
    }
  }

  async disposeAll(): Promise<void> {
    this.evictor.dispose();
    // 「另一会话」也一起收：插件卸载后不该再有后台回合在跑
    const records = [...this.sessions.values(), ...this.detached.values()];
    this.sessions.clear();
    this.detached.clear();
    this.projectLabels.clear();
    for (const record of records) {
      record.agent.cancel({ kind: 'user' });
    }
    await Promise.allSettled(records.map((r) => r.handle.dispose()));
    this.logger.info(`all sessions disposed (count=${records.length})`);
  }

  get size(): number {
    return this.sessions.size;
  }
}

/** 错误文案（日志用） */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 从消息对象中提取纯文本（用于导出/统计） */
function extractMessageText(
  message: SessionEventLike['message'],
): string {
  const blocks = message?.content;
  if (!blocks || !Array.isArray(blocks)) return '';

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}
