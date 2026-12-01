/**
 * 接管通道（/attach 的服务端）—— 「列出已有会话 → 选一条 → 绑上去」。
 *
 * 与 question-channel / approval-channel 并列：三者都是「QQ 侧的一个交互能力」，
 * 由 bootstrap 装配、由 interaction 分发器按 button_data 的 `t` 路由。
 *
 * 关键设计：
 * - **按钮里带完整 sessionId**，序号只做展示与文本兜底；列表漂移不会点错会话。
 * - 键盘发送失败自动降级纯文本（QQ 端键盘行数/列数有服务端上限，SDK 不校验）。
 * - 序号兜底缓存 10 分钟且按 peer 隔离：换个客户端动过会话也不会串号。
 * - 接管成功后明确告诉用户「接下来在 QQ 里说的话写进这条会话」。
 */
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import { basename, resolve } from 'node:path';
import type { SessionManager, AttachSessionInfo } from '../session/session-manager.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { decodeButtonData } from './button-utils.ts';
import {
  buildAttachKeyboard,
  buildAttachList,
  readProjMeta,
  renderAttachText,
  type AttachList,
} from './attach-picker.ts';
import { readLastExchange, renderRecap } from './session-recap.ts';

/** 发送器最小契约（bootstrap 的 sender 满足） */
export interface AttachSenderLike {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: unknown }): Promise<unknown>;
}

/** 一次接管请求的上下文 */
export interface AttachRequest {
  scope: ChatScope;
  peerId: string;
  senderId: string;
  replyTarget: ReplyTarget;
}

/** 序号缓存的存活时间：超过就要求重新列一次，避免指向漂移后的列表 */
const INDEX_CACHE_TTL_MS = 10 * 60 * 1000;

/** 缓存条目上限（防长跑进程里无界增长） */
const INDEX_CACHE_MAX = 64;

interface IndexCacheEntry {
  ids: string[];
  at: number;
}

export class AttachService {
  private readonly indexCache = new Map<string, IndexCacheEntry>();

  constructor(
    private readonly manager: SessionManager,
    private readonly sender: AttachSenderLike,
    private readonly logger: Logger,
  ) {}

  /** 列出该号可见的候选会话（群聊按「本群该成员」的项目范围过滤） */
  async list(request: AttachRequest, currentSessionId?: string): Promise<AttachList> {
    const raw: AttachSessionInfo[] = await this.manager.listAttachSessions(
      request.senderId,
      request.scope,
      request.peerId,
    );
    return buildAttachList(raw, { currentSessionId });
  }

  /** 该号的「项目范围」提示语（projects 不限时返回 undefined） */
  private projectHint(request: AttachRequest): string | undefined {
    const policy = this.manager.userPolicies?.resolveFor(request.scope, request.peerId, request.senderId);
    if (!policy || policy.projects === null || policy.projectsRaw.length === 0) return undefined;
    return `你的项目范围：${policy.projectsRaw.join('、')}（只列这些目录下的会话）`;
  }

  /**
   * 发送（或刷新）选择列表。
   * @returns 组装好的列表（调用方可用于日志或单测断言）
   */
  async present(request: AttachRequest, hint?: string): Promise<AttachList> {
    const record = this.manager.getSessionRecord(request.scope, request.peerId);
    const list = await this.list(request, record?.sessionId);
    const text = renderAttachText(list, {
      hint: hint ?? defaultHint(record?.sessionId),
      projectHint: this.projectHint(request),
    });
    this.remember(request, list);

    const keyboard = buildAttachKeyboard(list);
    if (keyboard) {
      try {
        await this.sender.sendMarkdown(request.replyTarget, text, { keyboard });
        return list;
      } catch (err) {
        // 键盘被服务端拒（行数/列数上限）时降级纯文本：功能不能因为按钮没了就消失
        this.logger.warn(
          `im-qqbot: attach 键盘发送失败，降级纯文本: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    await this.sender.sendMarkdown(request.replyTarget, text);
    return list;
  }

  /**
   * 按序号接管（文本兜底 `/attach 3`）。
   * @returns 回复文本；`null` 表示已经重发列表、调用方不用再回复
   */
  async attachByIndex(request: AttachRequest, index: number): Promise<string | null> {
    const entry = this.indexCache.get(cacheKey(request));
    const fresh = entry !== undefined && Date.now() - entry.at <= INDEX_CACHE_TTL_MS;
    if (!entry || !fresh) {
      await this.present(request, '列表已过期（超过 10 分钟），这是最新的一版：');
      return null;
    }

    const sessionId = entry.ids[index - 1];
    if (!sessionId) {
      await this.present(request, `没有第 ${index} 条，这是最新列表：`);
      return null;
    }
    return this.attachById(request, sessionId);
  }

  /** 按 sessionId 接管（按钮点击与 `/attach session-…` 共用） */
  async attachById(request: AttachRequest, sessionId: string): Promise<string> {
    const outcome = await this.manager.attach(
      request.scope,
      request.peerId,
      sessionId,
      request.senderId,
      request.replyTarget,
    );

    if (outcome.ok) {
      const cwd = typeof outcome.header.cwd === 'string' ? outcome.header.cwd : '';
      // 标题与项目标签都来自投影缓存：接管回执先说「接到了哪条」，再说「上次聊到哪」
      const meta = readProjMeta(sessionId);
      const project = cwd ? basename(resolve(cwd)) : '';
      const head =
        meta?.title && project
          ? `✅ 已接管 [${project}] ${meta.title}`
          : meta?.title
            ? `✅ 已接管 ${meta.title}`
            : `✅ 已接管会话 \`${short(sessionId)}\``;
      const parts: string[] = [head];
      if (cwd) parts.push(`📁 \`${cwd}\``);
      // 上次问/上次答的开头（对齐 claude 网关的接管回执）：接续时不用回头翻记录
      const recap = renderRecap(readLastExchange(sessionId));
      if (recap) parts.push('', recap);
      parts.push(
        '',
        '从现在起，你在 QQ 里说的话都会写进**这条**会话；桌面端打开同一会话即可看到。',
        '要换一条：`/attach`；要断开办新的：`/new`。',
      );
      return parts.join('\n');
    }

    switch (outcome.reason) {
      case 'not-found':
        return `⚠️ 找不到会话 \`${sessionId}\`（可能已被删除或归档）。发 \`/attach\` 看最新列表。`;
      case 'forbidden':
        return `⚠️ 没有权限接管该会话${outcome.cwd ? `（项目：\`${outcome.cwd}\`）` : ''}。`;
      case 'open-failed':
      default:
        return `⚠️ 接管失败：${outcome.message ?? '未知错误'}`;
    }
  }

  /**
   * 按钮点击入口（由 bootstrap 的 interaction 分发器调用）。
   * @returns 是否已处理（false = 不是 attach 按钮，交回分发器）
   */
  async handleInteraction(event: InteractionEvent): Promise<boolean> {
    const raw = event.data?.resolved?.button_data;
    if (!raw) return false;
    const button = decodeButtonData(raw);
    if (!button || button.t !== 'attach') return false;

    const peerId = event.group_openid ?? event.user_openid;
    if (!peerId) return false;
    const scope: ChatScope = event.group_openid ? 'group' : 'c2c';
    const senderId = event.user_openid ?? peerId;

    const record = this.manager.getSessionRecord(scope, peerId);
    const replyTarget: ReplyTarget = record?.replyTarget ?? { scope, targetId: peerId, msgId: event.id };
    const request: AttachRequest = { scope, peerId, senderId, replyTarget };

    try {
      const text = await this.attachById(request, button.s);
      await this.sender.sendMarkdown(replyTarget, text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`im-qqbot: attach interaction failed: ${message}`);
      await this.sender.sendMarkdown(replyTarget, `⚠️ 接管失败：${message}`).catch(() => {});
    }
    return true;
  }

  private remember(request: AttachRequest, list: AttachList): void {
    if (this.indexCache.size >= INDEX_CACHE_MAX) {
      const oldest = [...this.indexCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.indexCache.delete(oldest[0]);
    }
    this.indexCache.set(cacheKey(request), {
      ids: list.candidates.map((c) => c.sessionId),
      at: Date.now(),
    });
  }
}

/** 会话 id 截断显示（完整 id 在按钮 data 里，正文不必占满屏） */
function short(sessionId: string): string {
  return sessionId.length > 22 ? `${sessionId.slice(0, 22)}…` : sessionId;
}

function cacheKey(request: AttachRequest): string {
  return `${request.scope}:${request.peerId}`;
}

function defaultHint(currentSessionId?: string): string {
  return currentSessionId ? '🔗 换一条会话接管：' : '🔗 接管一条已有会话（当前还没有绑定）：';
}
