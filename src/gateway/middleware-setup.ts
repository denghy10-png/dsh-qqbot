/**
 * SDK 中间件编排
 *
 * 根据插件配置组装 SDK 内置中间件链（洋葱模型）。
 * 中间件负责过滤与上下文富化；最终消息统一由 bot.on('message') 处理转发。
 */
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import {
  errorHandler,
  messageFilter,
  accessPolicy,
  mentionGate,
  contentSanitizer,
  rateLimiter,
  slashCommand,
  concurrencyGuard,
  typingIndicator,
  quoteRef,
  historyBuffer,
  envelopeFormatter,
} from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger } from '../types.ts';
import { buildCommandList } from '../commands/index.ts';
import { attachmentProcessor } from '../middleware/attachment.ts';
import { questionAnswer } from '../middleware/question-answer.ts';
import { userPolicyMiddleware, type UserPolicyStore } from '../middleware/user-policy.ts';
import { getHistoryStore, groupIdFromHistoryKey, historyGroupKey } from '../features/history-store.ts';
import { groupHistoryRecorder } from '../features/group-buffer.ts';
import { inboundJournaler } from '../features/inbound-journal.ts';
import { memberRosterRecorder } from '../features/member-roster.ts';
import { resolveGroupPolicy } from '../shared/group-policy.ts';

export function setupMiddlewares(
  bot: QQBot,
  config: ImQQBotConfig,
  manager: SessionManager,
  logger: Logger,
  userPolicies: UserPolicyStore,
): void {
  // 1. 错误兜底（最外层洋葱皮）
  bot.use(errorHandler());

  // 2. 消息过滤：bot 回声 + 消息去重
  bot.use(messageFilter({ skipSelfEcho: false }));

  // 2.6. 入站流水：每条推送写一行 JSONL（明文 openid + 完整正文 + 原始 mentions/author）
  //      放在访问控制之前 —— 被挡的、被跳过的都要留痕，这是「平台到底推了什么」的唯一权威记录
  //      （`~/.dsh-qqbot/inbound-YYYY-MM-DD.jsonl`，见 features/inbound-journal.ts）
  bot.use(inboundJournaler(config.appId, logger));

  // 3. 访问控制（空名单 = 拒绝所有人，fail-closed）
  //    C2C 一律放行给下一层：官方 accessPolicy 只有二分门、没有角色概念，
  //    C2C 的「谁能进来 / 什么角色 / 能干什么」全部交给 userPolicyMiddleware。
  bot.use(accessPolicy({
    c2c: {
      mode: 'open',
      allow: [],
    },
    group: {
      mode: config.access.groupMode,
      allow: config.access.groupAllow,
    },
    onBlock: (_mCtx, reason) => {
      if (config.debug) {
        logger.debug(`Access blocked: ${reason}`);
      }
    },
  }));

  // 3.4. 群成员名册：见过就记（openid + 名字 + 时间 + 一句截断正文）
  //      放在每号策略**之前**：`unregistered: drop` 丢掉的发言者也留痕，
  //      管理员才有机会用 `/grant` 把人收进来（名册见 features/member-roster.ts）
  bot.use(memberRosterRecorder(config.appId, logger));

  // 3.5. 每号策略（C2C 一号一议 + 群内成员一议）：登记 / 角色 / 命令档位 / 项目范围
  //      放在历史缓冲之前：被丢弃的未登记号不污染群/私聊历史
  bot.use(userPolicyMiddleware(userPolicies, config.access, logger));

  // 4. 群历史缓冲 — 放在门控之前，确保所有消息（含未 @bot）都计入上下文
  //    store 走共享单例（getHistoryStore），groupKey 带 appId 前缀，供回复后清空；
  //    条数上限按群解析（一群一议）：SDK 会把 options.limit 当 explicit 优先，
  //    所以「按群覆盖」只能在 store 层做（见 features/history-store.ts 的说明）
  bot.use(historyBuffer({
    limit: config.historyLimit,
    store: getHistoryStore((key) => resolveGroupPolicy(config, groupIdFromHistoryKey(key)).historyLimit),
    recordOnSkip: true,
    groupKey: (ctx) => {
      const gid = ctx.message.groupOpenid;
      if (ctx.message.kind !== 'group' || !gid) return undefined;
      return historyGroupKey(config.appId, gid);
    },
  }));

  // 4.5. 群消息附件缓冲 — 同样在 @门控之前：未 @ 时带的图片/文件要靠这一层记住，
  //      否则等真被 @ 时（attachmentProcessor 在门控之后）那些附件已经丢了
  bot.use(groupHistoryRecorder(
    config.appId,
    (ctx) => {
      const msg = ctx.message as unknown as { groupOpenid?: string };
      return msg.groupOpenid ? resolveGroupPolicy(config, msg.groupOpenid).historyLimit : config.historyLimit;
    },
    logger,
  ));

  // 5. 群聊 @bot 门控（每群可覆盖：access.groups[群].requireMention）
  bot.use(mentionGate({
    requireMentionInGroup: config.requireMention,
    resolveConfig: (ctx) => {
      const msg = ctx.message as unknown as { kind?: string; groupOpenid?: string };
      if (msg.kind !== 'group' || !msg.groupOpenid) return {};
      return { requireMentionInGroup: resolveGroupPolicy(config, msg.groupOpenid).requireMention };
    },
  }));

  // 6. 内容清洗（去 @marker、表情标签、多余空白）
  bot.use(contentSanitizer({
    parseFaceTags: true,
  }));

  // 7. 三层限流（sender / group / global）
  bot.use(rateLimiter());

  // 8. 斜杠命令（在 concurrencyGuard 之前，命令匹配后不排队直接响应）
  const slash = slashCommand({
    // 关闭 autoHelp：help 命令由 qqbot 注册为 /bot-help，
    // 避免 SDK 再自动注册一个无前缀的 /help 造成重复
    autoHelp: false,
    commands: buildCommandList({ manager, config, logger }),
  });
  bot.use(slash.middleware);

  // 8.5. 待答问题截获（在 concurrencyGuard 之前，答案消息不排队直接作答）
  bot.use(questionAnswer(manager));

  // 9. 并发串行 + 消息合并（同 peer 排队，避免 session 冲突）
  bot.use(concurrencyGuard({
    strategy: 'merge',
    maxQueue: config.maxQueue,
    maxProcessingMs: config.processingTimeoutMs,
  }));

  // 10. C2C 输入状态指示
  bot.use(typingIndicator());

  // 11. 引用消息解析（记录 + 解析被引用原文）
  bot.use(quoteRef({
    maxSize: 500,
    preferMsgElements: true,
  }));

  // 11.5. 附件下载（file 附件下载到本地，供 @提及 / 工具访问）
  bot.use(attachmentProcessor(config, logger));

  // 12. 上下文组装（将 history + quote + sender 组成 envelope）
  bot.use(envelopeFormatter({
    historyLimit: config.historyLimit,
    includeQuote: true,
    includeSender: true,
  }));
}
