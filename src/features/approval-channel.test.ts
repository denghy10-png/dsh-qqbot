import { describe, it, expect, vi } from 'vitest';
import type { EventOptions } from '@deepseek-ai/cordis';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  ApprovalChannel,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ApprovalSessionRecordLike,
  type ApprovalChannelConfigLike,
  type ApprovalChannelContext,
} from './approval-channel.ts';
import { buildApprovalKeyboard, buildApprovalText } from './approval-renderer.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(sent: SentMessage[]) {
  return {
    sendMarkdown: vi.fn(async (_target: ReplyTarget, content: string, o?: { keyboard?: unknown }) => {
      sent.push({ text: content, opts: o });
    }),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqbot:app:${scope}:${peerId}`;

/** 默认开放模式（不校验）；allowlist 模式用 makeConfig('allowlist', [...]) */
function makeConfig(
  c2cMode: 'open' | 'allowlist' | 'disabled' = 'open',
  c2cAllow: string[] = [],
  groups?: Record<string, { memberGate?: boolean; users?: Record<string, unknown> }>,
): ApprovalChannelConfigLike {
  return { access: { c2cMode, c2cAllow, ...(groups !== undefined ? { groups } : {}) } };
}

function makeRecord(key: string, scope: ChatScope = 'c2c'): ApprovalSessionRecordLike {
  // 夹具代表「本轮由 QQ 发起」（beginTurn 在 turn/start 时写 echoToQQ=true）；
  // 桌面回合的记录是 false，审批应走 nextFn（见下面「出口跟入口」的用例）。
  return { sessionKey: key, scope, replyTarget: { scope, targetId: 'x', msgId: 'm' }, echoToQQ: true };
}

function createManager(opts?: {
  findBySessionId?: (id: string) => ApprovalSessionRecordLike | undefined;
  getSessionRecord?: (scope: ChatScope, peerId: string) => ApprovalSessionRecordLike | undefined;
  turnEchoOf?: (id: string) => boolean | undefined;
}) {
  return {
    findBySessionId: opts?.findBySessionId ?? (() => undefined),
    getSessionRecord: opts?.getSessionRecord ?? ((scope: ChatScope, peerId: string) => makeRecord(sessionKey(scope, peerId), scope)),
    ...(opts?.turnEchoOf !== undefined ? { turnEchoOf: opts.turnEchoOf } : {}),
  };
}

function makeRequest(opts?: {
  id?: string;
  toolName?: string;
  callId?: string;
  reason?: string;
  events?: ReturnType<NonNullable<ApprovalRequest['agent']['session']>['snapshotEvents']>;
  signal?: AbortSignal;
  /** 模拟拿不到 live session 的审批上下文（跨进程/投影后的 Agent）。 */
  noSession?: boolean;
}): ApprovalRequest {
  return {
    agent: opts?.noSession === true
      ? { id: opts?.id ?? 'sess-qq' }
      : { id: opts?.id ?? 'sess-qq', session: { snapshotEvents: () => opts?.events ?? [] } },
    toolName: opts?.toolName ?? 'bash',
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

/** 从已发送卡片的 keyboard 提取指定决策的 button_data（含 nonce） */
function extractButtonData(msg: SentMessage, d: 'allow' | 'deny'): string {
  const kb = msg.opts?.keyboard as { content: { rows: Array<{ buttons: Array<{ action: { data: string } }> }> } };
  const button = kb.content.rows[0]!.buttons.find((b) => (JSON.parse(b.action.data) as { d: string }).d === d);
  if (!button) throw new Error(`button ${d} not found`);
  return button.action.data;
}

/** 便捷形式：取最后一张卡片 */
function buttonDataOf(sent: SentMessage[], d: 'allow' | 'deny'): string {
  return extractButtonData(sent[sent.length - 1]!, d);
}

function makeEvent(data: string | undefined, peer: { user?: string; group?: string; member?: string }): InteractionEvent {
  return {
    id: 'i1',
    type: 1,
    version: 1,
    ...(peer.group ? { group_openid: peer.group } : {}),
    ...(peer.user ? { user_openid: peer.user } : {}),
    ...(peer.member ? { group_member_openid: peer.member } : {}),
    data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
  } as InteractionEvent;
}

/** 注册 approval/request 监听并捕获 handler，供测试手动触发 */
function installAndCapture(ch: ApprovalChannel, sent: SentMessage[]): {
  handler: (req: unknown, next: unknown) => unknown;
  options?: EventOptions;
} {
  const captured: {
    handler?: (req: unknown, next: unknown) => unknown;
    options?: EventOptions;
  } = {};
  const ctx: ApprovalChannelContext = {
    on: vi.fn((event: string, handler: (req: unknown, next: unknown) => unknown, options?: EventOptions) => {
      if (event === 'approval/request') {
        captured.handler = handler;
        captured.options = options;
      }
      return () => true;
    }),
  };
  ch.install(ctx);
  return { handler: captured.handler!, ...(captured.options !== undefined ? { options: captured.options } : {}) };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('buildApprovalKeyboard', () => {
  it('builds two buttons with type-tagged data', () => {
    const kb = buildApprovalKeyboard();
    const buttons = kb.content.rows[0]?.buttons ?? [];
    expect(buttons).toHaveLength(2);

    const allow = buttons[0]!;
    expect(allow.action.type).toBe(1);
    expect(allow.action.click_limit).toBe(1);
    expect(JSON.parse(allow.action.data)).toEqual({ t: 'approval', d: 'allow' });

    const deny = buttons[1]!;
    expect(JSON.parse(deny.action.data)).toEqual({ t: 'approval', d: 'deny' });
  });

  // 回归（2026-11-29 实测）：c2c `/v2/users/{openid}/messages` 会整张键盘拒绝
  // 「请求参数 rows.buttons.group_id 无效」，卡片连带按钮全发不出去 → 一律不带 group_id
  it('never sets group_id（平台不认这个字段，会把整张键盘打回）', () => {
    const buttons = buildApprovalKeyboard('nonce-1').content.rows[0]?.buttons ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) expect(b.group_id).toBeUndefined();
  });
});

describe('buildApprovalText', () => {
  it('renders tool name, gated command and reason', () => {
    const req = makeRequest({ toolName: 'bash', reason: '用户要求列出文件' });
    const text = buildApprovalText(req, 'ls -la');
    expect(text).toContain('bash');
    expect(text).toContain('ls -la');
    expect(text).toContain('用户要求列出文件');
  });
});

describe('ApprovalChannel.install', () => {
  it('桌面回合（echoToQQ=false）不弹 QQ，走 next（出口跟入口，2026-11-30）', async () => {
    const sent: SentMessage[] = [];
    const desk = { ...makeRecord(sessionKey('c2c', 'peer-desk')), echoToQQ: false };
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-desk' ? desk : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);
    const out = await handler(makeRequest({ id: 'sess-desk' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(out).toBe('unavailable');
    expect(sent).toHaveLength(0);
  });

  it('无记录但归属表说是 QQ 回合 → 仍弹 QQ（记录被回收也不丢审批）', async () => {
    const sent: SentMessage[] = [];
    const rec = makeRecord(sessionKey('c2c', 'peer-qq2'));
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq2' ? rec : undefined),
        turnEchoOf: () => true,
      }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);
    const p = handler(makeRequest({ id: 'sess-qq2' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { user: 'peer-qq2' }))).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('routes QQ sessions to park and delegates others to next', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    // 非 QQ 会话 → 委托 next
    const delegated = await handler(makeRequest({ id: 'sess-web' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(delegated).toBe('unavailable');
    expect(sent).toHaveLength(0);

    // QQ 会话 → park（发消息 + 挂起）
    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.opts?.keyboard).toBeDefined();

    // 点击 allow → resolve allowed-once
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { user: 'peer-qq' }))).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('recovers the gated command from the session log', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const events = [{ type: 'tool/call', data: { callId: 'c1', arguments: JSON.stringify({ command: 'ls -la' }) } }];
    const p = handler(makeRequest({ id: 'sess-qq', callId: 'c1', events }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent[0]!.text).toContain('ls -la');

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('registers a global waterfall listener without probing the approval service', () => {
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: () => undefined }),
      createSender([]),
      makeConfig(),
      createLogger(),
    );
    const { handler, options } = installAndCapture(ch, []);
    expect(handler).toBeTypeOf('function');
    expect(options).toEqual({ global: true, prepend: true });
  });

  it('群内点击按「该群内的登记」判，不拿 C2C 名单比对（#83 / 命名空间）', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('group', 'group-1'), 'group') : undefined),
      }),
      createSender(sent),
      // 群 group-1 已声明并开着成员门控：member-1 已登记
      makeConfig('allowlist', ['owner-1'], {
        'group-1': { users: { 'member-1': { role: 'admin' } } },
      }),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);

    // 群互动事件点击者字段为 group_member_openid（user_openid 不填）
    // ① 群内未登记的成员点击 → 拒绝，审批保持挂起
    const stranger = ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1', member: 'stranger-9' }));
    expect(stranger).toBe(false);

    // ② C2C 白名单里的号**不等于**群内登记：拿 C2C 名单去比群内 member_openid 是错的，
    //    这条正是修复前的 bug（allowlist 模式下群审批全部点不动、卡到 30 分钟超时）
    const c2cOwnerInGroup = ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1', member: 'owner-1' }));
    expect(c2cOwnerInGroup).toBe(false);

    // ③ 该群已登记的成员点击 → 放行
    const member = ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1', member: 'member-1' }));
    expect(member).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('群未声明 / 未开门控时群内点击不按 C2C 名单拒（交 gateway authorizeInteraction 兜底）', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('group', 'group-1'), 'group') : undefined),
      }),
      createSender(sent),
      makeConfig('allowlist', ['owner-1']),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    const clicked = ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1', member: 'anyone-7' }));
    expect(clicked).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('旧卡片（nonce 不匹配）点击不 settle，仅当前审批的 nonce 生效（#94-3）', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('group', 'group-1'), 'group') : undefined),
      }),
      createSender(sent),
      makeConfig('allowlist', ['owner-1']),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const first = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    // 第一张卡片作废（cancel）
    ch.cancelPending(sessionKey('group', 'group-1'));
    await expect(first).resolves.toBe('cancelled');

    // 第二次审批 → 新卡片（新 nonce）
    const second = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(2);

    // 用第一张卡片的 data（旧 nonce）点击 → 拒绝，审批保持挂起
    const staleData = extractButtonData(sent[0]!, 'allow');
    expect(ch.handleInteraction(makeEvent(staleData, { group: 'group-1', member: 'owner-1' }))).toBe(false);

    // 新卡片 nonce 点击 → 放行
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1', member: 'owner-1' }))).toBe(true);
    await expect(second).resolves.toBe('allowed-once');
  });

  it('allowlist 模式：点击者身份缺失（无 openid 字段）拒绝（fail-closed）', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('group', 'group-1'), 'group') : undefined),
      }),
      createSender(sent),
      makeConfig('allowlist', ['owner-1']),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    // 事件不带任何点击者标识 → 拒绝
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { group: 'group-1' }))).toBe(false);

    ch.cancelPending(sessionKey('group', 'group-1'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('allowlist 模式：私聊卡片转发给他人点击无效', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({
        findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined),
      }),
      createSender(sent),
      makeConfig('allowlist', ['peer-qq']),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    // 转发场景：点击者 user_openid ≠ 名单成员 → 无效
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'allow'), { user: 'forwarded-user' }))).toBe(false);

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('still sends the prompt when the session log is unavailable', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq', noSession: true }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('bash');

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });
});

describe('ApprovalChannel.handleInteraction', () => {
  it('settles deny as rejected and ignores unknown buttons', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    // 非审批按钮 → false，不消费
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'x', i: 0 }), { user: 'peer-qq' }))).toBe(false);
    // 拒绝 → rejected
    expect(ch.handleInteraction(makeEvent(buttonDataOf(sent, 'deny'), { user: 'peer-qq' }))).toBe(true);
    await expect(p).resolves.toBe('rejected');
  });
});

describe('ApprovalChannel.cancelPending', () => {
  it('cancels a pending approval on session eviction', async () => {
    const sent: SentMessage[] = [];
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      createSender(sent),
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, sent);

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    await sleep(20);

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('fails closed as unavailable when sending fails', async () => {
    const ch = new ApprovalChannel(
      createManager({ findBySessionId: (id) => (id === 'sess-qq' ? makeRecord(sessionKey('c2c', 'peer-qq')) : undefined) }),
      { sendMarkdown: vi.fn(async () => { throw new Error('network down'); }) },
      makeConfig(),
      createLogger(),
    );
    const { handler } = installAndCapture(ch, []);

    await expect(handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome)))
      .resolves.toBe('unavailable');
  });
});
