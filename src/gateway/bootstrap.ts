/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → handleInbound → dsh agent，
 * dsh session/event → createOutboundHandler → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, InteractionEvent, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgentRegistry } from '../session/index.ts';
import { handleInbound, createOutboundHandler } from '../transport/index.ts';
import { parseStreamFrame } from '../transport/events.ts';
import { ReplyLimiter } from '../transport/reply-limiter.ts';
import { cacheMsgId, cacheEventId } from '../transport/msgid-cache.ts';
import { resolveReplyTarget, sendResolvedMarkdown } from '../transport/reply-target.ts';
import type { ToolsRegistryLike } from '../transport/tool-presenter.ts';
import type { QQBotSender } from '../transport/outbound-buffer.ts';
import { QuestionChannel } from '../features/question-channel.ts';
import { ApprovalChannel, type ApprovalChannelContext } from '../features/approval-channel.ts';
import { AttachService } from '../features/attach-channel.ts';
import { installGroupMention, type MentionableBot } from '../features/group-mention.ts';
import { decodeButtonData } from '../features/button-utils.ts';
import {
  authorizeInteraction,
  type CallerIdentity,
  type InteractionTier,
} from '../commands/auth.ts';
import { buildUserAgent } from '../shared/index.ts';
import { basename } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger } from '../types.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { UserPolicyStore } from '../middleware/user-policy.ts';
import { startMediaCleanup } from '../media/media-cleaner.ts';
import { ensureVisionInputModal, registerDescribeImageTool } from '../media/vision-tool.ts';
import { registerSendFileTool, type MediaSenderLike } from '../media/send-file-tool.ts';
import { DeliverablesDeliverer } from '../transport/deliverables.ts';
import { ProgressHeartbeat } from '../features/progress-heartbeat.ts';
import { appendQuestionDiag } from '../features/question-diag.ts';

/**
 * interaction 统一分发器：按 button_data 的顶层 `t` 判别字段，路由到对应
 * channel（question / approval / attach）。QQ 只有一个 interaction 入口，集中路由
 * 避免多通道各自 try 导致误判。
 */
async function dispatchInteraction(event: InteractionEvent, manager: SessionManager): Promise<boolean> {
  const raw = event.data?.resolved?.button_data;
  if (!raw) return false;
  const button = decodeButtonData(raw);
  if (!button) return false;
  if (button.t === 'question') return manager.questionChannel?.handleInteraction(event) ?? false;
  if (button.t === 'approval') return manager.approvalChannel?.handleInteraction(event) ?? false;
  if (button.t === 'attach') return (await manager.attachService?.handleInteraction(event)) ?? false;
  return false;
}

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: ImQQBotConfig,
  logger: Logger,
): Promise<void> {
  const manager = new SessionManager(ctx, agents, config, logger);

  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  const bot = new QQBot({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    userAgent,
    logger,
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})`);

  // ── 群内 @ 人：出站 markdown 自动前置 <qqbot-at-user id="提问者"/>，C2C 里剥掉该标签 ──
  // 必须在任何发送之前安装：命令回执、审批提问、交付物都直接拿这个 bot 实例发消息。
  installGroupMention(bot as unknown as MentionableBot, config, logger);

  // ── 每号策略（C2C 一号一议）──
  // 先建后挂：中间件、命令守卫、/attach 过滤共用同一实例（同一份 users.json 视图）
  const userPolicies = new UserPolicyStore(config.access, logger);
  manager.userPolicies = userPolicies;

  // ── 中间件链 ──
  setupMiddlewares(bot, config, manager, logger, userPolicies);

  // ── 回合进度心跳（参照早期实现的 _heartbeat）──
  // 一回合超过 heartbeatMs 还没结束就每 heartbeatMs 推一条「任务仍在处理」，
  // 让用户分得清「还在干活」和「卡死了」。启用与间隔由配置 heartbeatMs 控制（0 = 关）。
  // 声明放前面、构造放 sender 之后：消息处理器在 bot.start() 之后才会被调用，
  // 那时 heartbeat 已就绪（这里不依赖 TDZ 技巧，只是保持「发送适配器先于消费者定义」的顺序）。
  let heartbeat: ProgressHeartbeat | undefined;

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;
    // 记录最近 msgId，供无上下文的出站发送（文件发送显式 target、主动推送等）获取被动回复目标
    cacheMsgId(mCtx.replyTarget.scope, mCtx.replyTarget.targetId, mCtx.replyTarget.msgId);
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    await handleInbound(mCtx, manager, config, logger);
  });

  // ── 出站：dsh session/event → QQ 消息 ──
  // 获取 tools 服务（工具结果结构化展示），可选
  let toolsRegistry: ToolsRegistryLike | undefined;
  try {
    toolsRegistry = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    toolsRegistry = undefined;
  }

  // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）。
  // sendMarkdown 统一做被动回复限额管控：同一 msgId 超限/过期时降级主动推送。
  const replyLimiter = new ReplyLimiter({ limit: 4 });
  const sender: QQBotSender = {
    sendMarkdown: (target, content, opts) => sendResolvedMarkdown(bot, resolveReplyTarget(target, replyLimiter, true), content, opts),
    openStream: (target) => bot.openStream({
      target: {
        scope: target.scope,
        targetId: target.targetId,
        msgId: target.msgId as string,
      },
    }),
  };

  // ── 附件发送适配器（qqbot_send_file 工具与交付物投递共用） ──
  // 包装 bot：让文件发送也走 msgId 兜底 + 被动回复限额管控。
  // 注意：SDK 文件发送暂不支持 event_id，故 allowEvent=false，跳过 event 候选。
  const mediaSender: MediaSenderLike = {
    sendImage: (target, source) => bot.sendImage(resolveReplyTarget(target, replyLimiter, false), source),
    sendVideo: (target, source) => bot.sendVideo(resolveReplyTarget(target, replyLimiter, false), source),
    sendVoice: (target, source) => bot.sendVoice(resolveReplyTarget(target, replyLimiter, false), source),
    sendFile: (target, source, opts) => bot.sendFile(resolveReplyTarget(target, replyLimiter, false), source, opts),
  };

  // 回合进度心跳实例（sender 定义之后构造，见上方声明处注释）
  heartbeat = new ProgressHeartbeat({
    sender,
    logger,
    intervalMs: config.heartbeatMs,
    // 被 /attach 换下的会话：心跳不停，降为 10 分钟一次（用户 2026-11-29 口径）
    quietIntervalMs: config.heartbeatQuietMs,
    // 心跳只在会话仍绑在 QQ 上时才允许补挂：记录被闲置回收、或已被 /attach 换下后，
    // 软件端一侧的动作上报不该再把它的心跳点燃（2026-11-30 用户口径：
    // 会话转回软件端发送后，这条心跳就该停）。
    isBound: (sessionId) =>
      manager.findBySessionId(sessionId) !== undefined && !manager.isDetached(sessionId),
    // 心跳文案里标明「这条来自哪个项目」：多会话并行时用户才能分辨来源
    resolveLabel: async (sessionId) => {
      const cwd = await manager.sessionCwd(sessionId).catch(() => undefined);
      return cwd ? basename(cwd) : undefined;
    },
  });
  manager.heartbeat = heartbeat;

  // ── 交付物投递：present 声明的文件在轮末发送到当前会话（outbound 路由触发） ──
  const deliverablesDeliverer = new DeliverablesDeliverer(
    sender,
    mediaSender,
    config,
    logger,
    (record) => manager.sessionCwd(record.sessionId),
  );

  const outbound = createOutboundHandler(
    manager, sender, config, logger, toolsRegistry, deliverablesDeliverer, heartbeat,
  );
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void): void })
    .on('session/event', outbound.routeSessionEvent as (...args: unknown[]) => void);

  // ── 出站流式：agent/assistant-stream → 流式帧路由 ──
  // 实时流式走瞬态 agent/assistant-stream（chunk 不进 session log）。
  // 该事件按 agent 作用域派发，根作用域监听器不带 global 会被过滤（同
  // approval/request），帧到达后自行按 agent.id 路由，非 QQ 会话在 router 内忽略。
  (ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): void })
    .on('agent/assistant-stream', (payload: unknown) => {
      const parsed = parseStreamFrame(payload);
      if (parsed !== undefined) outbound.routeStreamFrame(parsed.agentId, parsed.delta);
    }, { global: true });

  // ── 接管通道（/attach 列表 + 序号按钮点击） ──
  // 命令层与入站层（首次私聊未绑定时）共用同一实例，序号缓存才能对齐。
  manager.attachService = new AttachService(manager, sender, logger);

  // ── 问答通道（ask_user_question → QQ 文本 + 按钮） ──
  // 传心跳：作答后重启计时，覆盖「回合在提问处结束、作答再开一轮」时的心跳空档
  const questionChannel = new QuestionChannel(manager, sender, config, logger, heartbeat);
  manager.questionChannel = questionChannel;
  // QuestionChannel.install 只声明它实际要用的窄契约（QuestionChannelContext），
  // 而这里拿到的是完整 Context——两者结构兼容但名义类型不同，故显式收窄。
  questionChannel.install(ctx as unknown as Parameters<typeof questionChannel.install>[0]);

  // ── 审批通道（approval/request → QQ 两按钮审批） ──
  const approvalChannel = new ApprovalChannel(manager, sender, config, logger);
  manager.approvalChannel = approvalChannel;
  approvalChannel.install(ctx as unknown as ApprovalChannelContext);

  // ── 按钮点击回调（interaction）：统一分发到问答/审批通道 ──
  bot.on('interaction', async (_iCtx: unknown, event: InteractionEvent) => {
    // scope/targetId 推导对齐消息事件（inbound.ts）：按 scene 判定类型，群用 group_openid，私聊用 user_openid
    const scope: ChatScope = event.scene === 'group' ? 'group' : 'c2c';
    const targetId = scope === 'group' ? (event.group_openid ?? event.user_openid) : event.user_openid;
    // 记录互动事件 id，作为后续被动回复候选（event_id）
    cacheEventId(scope, targetId, event.id);

    // ── 点击者授权（与文字命令同一份身份解析）──
    // 群里的点击者是 group_member_openid；c2c 就是 user_openid。
    // 档位：接管 / 审批会改动桌面会话与本机状态 → admin；回答问题 → collaborate。
    const clicked = event.data?.resolved?.button_data ? decodeButtonData(event.data.resolved.button_data) : undefined;
    if (clicked) {
      const tier: InteractionTier = clicked.t === 'attach' || clicked.t === 'approval' ? 'admin' : 'collaborate';
      const caller: CallerIdentity = {
        senderId: (scope === 'group' ? (event.group_member_openid ?? event.user_openid) : event.user_openid) ?? undefined,
        isGroup: scope === 'group',
        groupOpenid: scope === 'group' ? (event.group_openid ?? undefined) : undefined,
      };
      const verdict = authorizeInteraction(
        { access: config.access, userPolicies, logger },
        caller,
        tier,
      );
      if (!verdict.ok) {
        // 静默拒绝会让用户在 QQ 侧只看到「点了没反应」——给一条回执说明原因
        appendQuestionDiag('click', {
          scope,
          peer: (targetId ?? '').slice(0, 8),
          matched: false,
          reason: `denied:${verdict.reason ?? 'unknown'}`,
          data: clicked.t,
        });
        logger.warn(`im-qqbot: interaction denied reason=${verdict.reason} tier=${tier} scope=${scope}`);
        if (targetId) {
          await sender.sendMarkdown(
            { scope, targetId, msgId: event.id },
            '⚠️ 你没有权限操作这个按钮（按钮权限与本机登记的角色一致；`/bot-me` 可查看自己的身份）。',
          ).catch(() => {});
        }
        await bot.acknowledgeInteraction(event.id, 0).catch(() => {});
        return;
      }
    }

    const matched = await dispatchInteraction(event, manager);
    // 每一次点击到达都留一行：区分「事件没到」和「到了但被忽略」——这两件事在
    // QQ 客户端看起来一样（都没反应），只有日志能分辨（2026-11-29 踩过）。
    // stage 用 click 而不是 interaction：问答通道内部也会记一行 interaction（带 q 与
    // 不采纳的原因），两行同名会让人以为是重复点击。这行管「到没到」，那行管「为什么被采纳」。
    appendQuestionDiag('click', {
      scope,
      peer: (targetId ?? '').slice(0, 8),
      matched,
      data: event.data?.resolved?.button_data?.slice(0, 120),
    });
    logger.debug(`im-qqbot: interaction matched=${matched} scope=${scope}`);
    await bot.acknowledgeInteraction(event.id, matched ? 0 : 3).catch(() => {});
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // 掉线可观测：willReconnect=false 表示不会再重连（随后 bot.start() 的 Promise 会失败）。
  // disconnected 事件为 SDK 1.0.5+ 新增：旧版 handlers 表缺该键，bot.on 会抛
  // TypeError（profiles 增量安装可能残留旧版 SDK）——降级为跳过监听而非崩溃
  try {
    bot.on('disconnected', (event: GatewayDisconnect) => {
      const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
      if (event.willReconnect) {
        logger.warn(`Bot disconnected (${detail}), reconnecting...`);
      } else {
        logger.error(`Bot disconnected permanently (${detail}), giving up`);
      }
    });
  } catch (err) {
    logger.warn(`qqbot-nodejs SDK 不支持 disconnected 事件（请升级 @tencent-connect/qqbot-nodejs 至 1.0.5+）: ${err instanceof Error ? err.message : String(err)}`);
  }

  bot.on('ready', () => {
    console.log(`[im-qqbot] Bot ready! appId=${config.appId}`);
  });

  // ── 富媒体过期清理 ──
  if (config.media.enabled) {
    startMediaCleanup(ctx, config.media.ttlHours, logger);
  }

  // ── 视觉工具注册（qqbot_describe_image，复用 dsh llm + attachments） ──
  ensureVisionInputModal(config.vision, logger);
  registerDescribeImageTool(ctx, config.vision, logger);

  // ── 附件发送工具注册（qqbot_send_file，发送器见上方 mediaSender） ──
  registerSendFileTool(ctx, mediaSender, manager, config, logger);

  // ── 生命周期 ──
  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      logger.info(`Starting bot (appId=${config.appId})`);
      // 插件被应用/重启的痕迹：与 heartbeat 的 stop-all 行配对看，就能判断
      // 「心跳凭空消失」是不是插件重载造成的（2026-11-29 排查用）
      appendQuestionDiag('lifecycle', { mode: 'apply', appId: config.appId });
      bot.start().catch((err: unknown) => {
        logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
      });

      return async () => {
        logger.info('Shutting down');
        appendQuestionDiag('lifecycle', {
          mode: 'dispose',
          active: heartbeat?.snapshot().active ?? 0,
        });
        heartbeat?.stopAll();
        questionChannel.uninstall();
        await manager.disposeAll();
        bot.stop();
      };
    }, 'im-qqbot.lifecycle');
}
