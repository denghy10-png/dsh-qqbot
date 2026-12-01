import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOutboundHandler } from './outbound.ts';
import type { QQBotSender, StreamSessionLike } from './outbound-buffer.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import type { ProgressHeartbeat } from '../features/progress-heartbeat.ts';
import { configureQuestionDiag } from '../features/question-diag.ts';

// 出站路由会写 turn 诊断行：指到 tmp，别把测试数据混进真实的 question-diag.log
// （2026-11-29 踩过：跑完测试，真实日志里多出一堆 id=sess-qq 的假 turn/end，验收时得逐条过滤）
configureQuestionDiag(`${process.cwd()}\\tmp\\question-diag.test.log`);

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createSession(): StreamSessionLike {
  return { update: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined) };
}

function createBot(session: StreamSessionLike): QQBotSender {
  return {
    sendMarkdown: vi.fn().mockResolvedValue(undefined),
    openStream: vi.fn(() => session),
  };
}

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };
const groupTarget: ReplyTarget = { scope: 'group', targetId: 'group1', msgId: 'msg1' };

function createRecord(target: ReplyTarget, sessionId = 'sess-qq'): SessionRecord {
  return {
    sessionKey: 'k',
    sessionId,
    replyTarget: target,
    agent: {},
    handle: {},
    createdAt: 0,
    lastActiveAt: 0,
  } as unknown as SessionRecord;
}

function createConfig(overrides?: Partial<ImQQBotConfig>): ImQQBotConfig {
  return {
    streaming: true,
    textChunkLimit: 4500,
    showToolResults: false,
    ...overrides,
  } as unknown as ImQQBotConfig;
}

/** 组装 handler：manager 按 sessionId 返回 record（默认 c2c 私聊） */
function setup(opts?: {
  record?: SessionRecord | undefined;
  config?: ImQQBotConfig;
  deliverer?: { deliver: ReturnType<typeof vi.fn> };
  heartbeat?: {
    start?: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    noteActivity: ReturnType<typeof vi.fn>;
    forget?: ReturnType<typeof vi.fn>;
  };
  /** 该会话已被 /attach 换下（另一会话）：出站要加标注、且不流式 */
  detached?: { label?: string };
  /** turn/start 时 beginTurn 的判定：true = 这轮是 QQ 发起的（回推） */
  beginTurnEcho?: boolean;
}) {
  const session = createSession();
  const bot = createBot(session);
  const record = 'record' in (opts ?? {}) ? opts!.record : createRecord(c2cTarget);
  const manager = {
    findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    isDetached: vi.fn(() => opts?.detached !== undefined),
    projectLabel: vi.fn(async () => opts?.detached?.label),
    // 真 manager 会在这里把归属写回 record，出站后续读的是 record.echoToQQ
    beginTurn: vi.fn((id: string) => {
      if (id !== 'sess-qq' || record === undefined) return true;
      record.echoToQQ = opts?.beginTurnEcho ?? true;
      return record.echoToQQ;
    }),
  } as unknown as SessionManager;
  const outbound = createOutboundHandler(
    manager, bot, opts?.config ?? createConfig(), createLogger(), undefined, opts?.deliverer,
    opts?.heartbeat as unknown as ProgressHeartbeat | undefined,
  );
  return { outbound, bot, session };
}

const delta = (attemptId: string, text: string) => ({ kind: 'text-delta' as const, attemptId, text });
const start = (attemptId: string) => ({ kind: 'attempt-start' as const, attemptId });

describe('OutboundRouter.routeStreamFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('流式帧路由到会话 buffer：openStream + update', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('hello');
  });

  it('attempt 切换 reset：同一条流式消息被新内容全量重写', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'partial'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('partial');

    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a2', 'full'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1); // 流式会话复用
    expect(session.update).toHaveBeenNthCalledWith(2, 'full'); // 全量替换
  });

  it('agent replacement（attemptId 重叠）：start 帧无条件重置', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'stale'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('stale');

    // agent replacement 后 attempt 计数重启，attemptId 与旧 agent 相同
    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'fresh'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenNthCalledWith(2, 'fresh'); // 全量替换，无残留
  });

  it('迟到帧（旧 attemptId）被丢弃', async () => {
    const { outbound, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'x'));
    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'late')); // a1 的迟到帧
    await vi.advanceTimersByTimeAsync(200);

    expect(session.update).not.toHaveBeenCalledWith(expect.stringContaining('late'));
  });

  it('非 QQ 会话（无 record）忽略流式帧', async () => {
    const { outbound, bot } = setup({ record: undefined });

    outbound.routeStreamFrame('sess-web', start('a1'));
    outbound.routeStreamFrame('sess-web', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('群聊不流式：帧累积后由 assistant/message 静态发送', async () => {
    const { outbound, bot } = setup({ record: createRecord(groupTarget) });

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'group reply'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'group reply' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, 'group reply');
  });

  it('assistant/message 到达时收尾流式：complete 且不重复静态发送', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'hello' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(session.complete).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('旧通道回归：durable assistant/chunk 事件仍进 buffer', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/chunk',
      data: { chunk: { type: 'text-delta', text: 'legacy' } },
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('legacy');
  });
});

describe('OutboundRouter: deliverables/presented', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const presentedEvent = (callId: string, files: Array<{ path: string; description?: string }>) => ({
    type: 'deliverables/presented',
    data: { turn: 1, callId, files },
  });
  const turnEnd = { type: 'turn/end', data: { reason: { kind: 'stop' } } };
  const record = createRecord(c2cTarget);

  it('轮末投递声明的文件，且在文本之后', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/report.xlsx' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'final reply' }] } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(record, [{ path: '/tmp/report.xlsx' }]);
    // 文本先于文件：markdown 发送的调用序在 deliver 之前
    const textOrder = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(textOrder).toBeLessThan(deliver.mock.invocationCallOrder[0]);
  });

  it('同 callId 去重：事件重放不重复投递', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c2', [{ path: '/tmp/b.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(record, [{ path: '/tmp/a.png' }, { path: '/tmp/b.png' }]);
  });

  it('assistant/message 在途文本未送达前不投递文件（等待 pending 发送完成）', async () => {
    let resolveText: (() => void) | undefined;
    const textTask = new Promise<void>((resolve) => { resolveText = resolve; });
    const bot: QQBotSender = {
      sendMarkdown: vi.fn(() => textTask),
      openStream: vi.fn(() => createSession()),
    };
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn(() => record),
    } as unknown as SessionManager;
    const deliver = vi.fn().mockResolvedValue(undefined);
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger(), undefined, { deliver });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'reply' }] } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await Promise.resolve();
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled(); // 文本仍在途

    resolveText?.();
    for (let i = 0; i < 10; i++) await Promise.resolve(); // 冲刷 catch 派生 + Promise.all 的微任务链
    expect(deliver).toHaveBeenCalledTimes(1); // 文本送达后才投递
  });

  it('配置关闭时不投递', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound } = setup({
      config: createConfig({ sendFile: { restrictPaths: true, extraRoots: [], sendPresentedFiles: false, maxFiles: 4 } as ImQQBotConfig['sendFile'] }),
      deliverer: { deliver },
    });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).not.toHaveBeenCalled();
  });

  it('异常结束的轮次仍投递已声明的文件（宿主契约：失败不撤销声明）', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'E_BROKEN', message: 'boom' } } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, expect.stringContaining('E_BROKEN'));
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('未提供投递器时静默跳过（老环境降级）', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });
});

describe('OutboundRouter: 回合进度心跳', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const turnEnd = { type: 'turn/end', data: { reason: { kind: 'stop' } } };

  it('turn/end 关掉心跳计时（否则收尾后还会推一条「仍在处理」）', () => {
    const heartbeat = { stop: vi.fn(), noteActivity: vi.fn() };
    const { outbound } = setup({ heartbeat });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    expect(heartbeat.stop).toHaveBeenCalledWith('sess-qq');
  });

  it('工具调用与生成回复都会上报当前动作', () => {
    const heartbeat = { stop: vi.fn(), noteActivity: vi.fn() };
    const { outbound } = setup({ heartbeat });

    outbound.routeStreamFrame('sess-qq', { kind: 'attempt-start', attemptId: 'a1' });
    outbound.routeStreamFrame('sess-qq', { kind: 'text-delta', attemptId: 'a1', text: 'hi' });
    expect(heartbeat.noteActivity).toHaveBeenCalledWith('sess-qq', '正在生成回复');

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'Bash', arguments: '{}' },
    });
    expect(heartbeat.noteActivity).toHaveBeenCalledWith('sess-qq', '正在执行 Bash');
  });

  it('非 QQ 会话的事件不会误关心跳', () => {
    const heartbeat = { stop: vi.fn(), noteActivity: vi.fn(), forget: vi.fn() };
    const { outbound } = setup({ heartbeat, record: undefined });
    outbound.routeSessionEvent({ header: { id: 'desktop-sess' } }, turnEnd);
    expect(heartbeat.stop).not.toHaveBeenCalled();
  });

  // 2026-11-30 事故：记录已被闲置回收的会话，turn/end 走不到 stop，心跳永不结束
  //（9f8e7d6c 每 2 分钟一条，从 00:04 发到 00:38，n=17）。
  it('记录已不在的会话：turn/end 仍要收掉心跳（forget）', () => {
    const heartbeat = { stop: vi.fn(), noteActivity: vi.fn(), forget: vi.fn() };
    const { outbound } = setup({ heartbeat, record: undefined });
    outbound.routeSessionEvent({ header: { id: 'sess-gone' } }, turnEnd);
    expect(heartbeat.forget).toHaveBeenCalledWith('sess-gone');
  });
});

describe('OutboundRouter: 另一会话的回复照常投递并加标注', () => {
  // 用户口径（2026-11-29）：/attach 切到别的会话后，这条会话的回复仍要发到 QQ，
  // 但必须先说明「来自另一个会话」，否则会被当成当前对话的输出读。
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const messageEvent = (text: string) => ({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  });

  it('当前会话的回复不加标注', async () => {
    const { outbound, bot } = setup();
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, messageEvent('普通回复'));
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '普通回复');
  });

  it('被 /attach 换下的会话：回复带【另一会话 · 项目】前缀', async () => {
    const { outbound, bot } = setup({ detached: { label: 'strategy-assistant' } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, messageEvent('旧会话的回复'));
    await vi.advanceTimersByTimeAsync(0);
    const [target, text] = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.calls[0] as [ReplyTarget, string];
    expect(target).toEqual(c2cTarget);
    expect(text.split('\n')[0]).toBe('【另一会话 · strategy-assistant】');
    expect(text).toContain('旧会话的回复');
  });

  it('被换下的会话不流式（流式会与当前会话抢同一条消息）', async () => {
    const { outbound, bot } = setup({ detached: { label: 'p' } });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);
    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled(); // 文本靠 assistant/message 整段发出
  });

  it('拿不到项目名时退回「未知项目」，不留空标注', async () => {
    const { outbound, bot } = setup({ detached: {} });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, messageEvent('x'));
    await vi.advanceTimersByTimeAsync(0);
    const [, text] = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.calls[0] as [ReplyTarget, string];
    expect(text.split('\n')[0]).toBe('【另一会话 · 未知项目】');
  });

  it('另一会话的交付文件：投递前先补一条带标注的说明', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ detached: { label: 'weekly-prep' }, deliverer: { deliver } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'deliverables/presented',
      data: { turn: 1, callId: 'c1', files: [{ path: '/tmp/a.xlsx' }, { path: '/tmp/b.png' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/end', data: { reason: { kind: 'stop' } } });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    const texts = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as string);
    const marker = texts.find((t) => t.includes('【另一会话 · weekly-prep】'));
    expect(marker).toBeDefined();
    expect(marker).toContain('交付文件 2 个');
    expect(deliver).toHaveBeenCalledWith(expect.anything(), [{ path: '/tmp/a.xlsx' }, { path: '/tmp/b.png' }]);
    // 说明先于文件
    const markerOrder = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(markerOrder).toBeLessThan(deliver.mock.invocationCallOrder[0]!);
  });

  it('当前会话的交付文件不加说明（文件本身紧跟回复，无需标注）', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ deliverer: { deliver } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'deliverables/presented',
      data: { turn: 1, callId: 'c1', files: [{ path: '/tmp/a.xlsx' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/end', data: { reason: { kind: 'stop' } } });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe('OutboundRouter: 出口跟入口（2026-11-30）', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const turnStart = { type: 'turn/start', data: {} };
  const turnEnd = { type: 'turn/end', data: { reason: { kind: 'stop' } } };
  const messageEvent = (text: string) => ({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
  });

  it('桌面发起的回合（无票）：整轮不推 QQ，也不点心跳', async () => {
    const heartbeat = { stop: vi.fn(), noteActivity: vi.fn(), forget: vi.fn() };
    const { outbound, bot } = setup({ beginTurnEcho: false, heartbeat });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    // 归属当场定死：本轮不是 QQ 发起的，顺手把可能挂着的心跳收掉
    expect(heartbeat.forget).toHaveBeenCalledWith('sess-qq');

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, messageEvent('hello'));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    expect(heartbeat.noteActivity).not.toHaveBeenCalled();
  });

  it('QQ 发起的回合（有票）：答案照旧推 QQ', async () => {
    const { outbound, bot } = setup({ beginTurnEcho: true });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, messageEvent('你好'));
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '你好');
  });

  it('心跳跟着回合走：QQ 回合起，桌面回合不起并收掉', async () => {
    const qqHeartbeat = { start: vi.fn(), stop: vi.fn(), noteActivity: vi.fn(), forget: vi.fn() };
    const qq = setup({ beginTurnEcho: true, heartbeat: qqHeartbeat });
    qq.outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    expect(qqHeartbeat.start).toHaveBeenCalledWith('sess-qq', c2cTarget);
    expect(qqHeartbeat.forget).not.toHaveBeenCalled();

    const localHeartbeat = { start: vi.fn(), stop: vi.fn(), noteActivity: vi.fn(), forget: vi.fn() };
    const local = setup({ beginTurnEcho: false, heartbeat: localHeartbeat });
    local.outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    expect(localHeartbeat.start).not.toHaveBeenCalled();
    expect(localHeartbeat.forget).toHaveBeenCalledWith('sess-qq');
  });

  it('桌面回合的交付文件不投递', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound } = setup({ beginTurnEcho: false, deliverer: { deliver } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'deliverables/presented',
      data: { turn: 1, callId: 'c1', files: [{ path: '/tmp/a.png' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('桌面回合异常结束也不往 QQ 报错', async () => {
    const { outbound, bot } = setup({ beginTurnEcho: false });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'E_BAD', message: 'boom' } } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('桌面回合的工具结果不发送（含报错）', async () => {
    const { outbound, bot } = setup({ beginTurnEcho: false, config: createConfig({ showToolResults: true }) });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnStart);
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'Bash', arguments: '{}' },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'tool/result',
      data: { message: { source: { callId: 'c1' } }, error: { name: 'Err', code: 'E1' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });
});


describe('OutboundRouter: tool/result', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sid = { header: { id: 'sess-qq' } };
  const toolCall = (callId: string, name = 'bash') => ({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name, arguments: '{"command":"ls -l"}' },
  });
  const toolResult = (callId: string, text: string, isError = false) => ({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { source: { kind: 'tool', callId }, content: [{ type: 'text', text }], isError },
    },
  });

  it('开关打开时把工具结果发到当前会话', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '🔧 `bash` 完成\ntotal 0');
  });

  it('开关关闭时不发成功结果', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('工具错误始终发送（即使开关关闭）', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'exit code 1', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '❌ 工具 `bash` 执行失败\nexit code 1');
  });

  it('未登记过的 callId 不投递（避免重放/迟到结果刷屏）', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolResult('call-x', 'orphan'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });
});
