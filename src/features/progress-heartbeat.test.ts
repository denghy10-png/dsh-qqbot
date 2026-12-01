/**
 * ProgressHeartbeat 单测 — 定时、重置、停止、动作上报、失败不断链。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProgressHeartbeat, formatHeartbeat, type HeartbeatSender } from './progress-heartbeat.ts';
import { configureQuestionDiag } from './question-diag.ts';
import type { Logger, ReplyTarget } from '../types.ts';

// 心跳会写 `heartbeat` 诊断行：指到 tmp 下，别把测试数据混进真实的 question-diag.log
// （2026-11-29 踩过：全量测试跑完，真实日志里多了一堆 id=s1 的假心跳，排查时得逐条过滤）
configureQuestionDiag(`${process.cwd()}\\tmp\\question-diag.test.log`);

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const target: ReplyTarget = { scope: 'c2c', targetId: 'U1', msgId: 'm1' };

function setup(opts?: {
  intervalMs?: number;
  send?: HeartbeatSender['sendMarkdown'];
  label?: string;
  isBound?: (sessionId: string) => boolean;
  maxFires?: number;
}) {
  const sent: Array<{ target: ReplyTarget; text: string }> = [];
  const sender: HeartbeatSender = {
    sendMarkdown: opts?.send ?? (async (t, text) => { sent.push({ target: t, text }); }),
  };
  const logger = createLogger();
  const hb = new ProgressHeartbeat({
    sender,
    logger,
    intervalMs: opts?.intervalMs ?? 120_000,
    resolveLabel: async () => opts?.label,
    isBound: opts?.isBound,
    maxFires: opts?.maxFires,
  });
  return { hb, sent, logger };
}

describe('formatHeartbeat', () => {
  it('给出分钟数与「不是卡住了」，并提示 /stop', () => {
    const text = formatHeartbeat(120_000);
    expect(text).toContain('⏳ 任务仍在处理（已 2 分钟）');
    expect(text).toContain('不是卡住了');
    expect(text).toContain('/stop');
  });

  it('不足一分钟按 1 分钟算，带上当前动作', () => {
    const text = formatHeartbeat(30_000, '正在执行 Bash');
    expect(text).toContain('已 1 分钟');
    expect(text).toContain('当前：正在执行 Bash');
  });

  it('另一会话的心跳文案说清它不是当前对话，且已降频', () => {
    const text = formatHeartbeat(600_000, '正在执行 Bash', 'strategy-assistant', true);
    expect(text).toContain('项目：strategy-assistant');
    expect(text).toContain('这是另一个会话');
    expect(text).toContain('每 10 分钟');
  });
});

describe('ProgressHeartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('不到间隔不发，到点发第一条', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toEqual(target);
    expect(sent[0]?.text).toContain('已 2 分钟');
  });

  it('回合继续跑就每间隔推一条，分钟数递增', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent.map((s) => s.text.split('\n')[0])).toEqual([
      '⏳ 任务仍在处理（已 2 分钟）',
      '⏳ 任务仍在处理（已 4 分钟）',
      '⏳ 任务仍在处理（已 6 分钟）',
    ]);
    expect(hb.snapshot().counts).toEqual({ s1: 3 });
  });

  it('turn/end 后 stop：不再推任何消息', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    hb.stop('s1');
    expect(hb.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(1);
  });

  it('stop 未登记的会话是 no-op', () => {
    const { hb } = setup();
    expect(() => { hb.stop('nope'); }).not.toThrow();
  });

  it('noteActivity 上报的动作出现在下一条心跳里', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.noteActivity('s1', '正在执行 Edit');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent[0]?.text).toContain('当前：正在执行 Edit');
  });

  it('同会话重复 start 只重置计时，不叠加定时器', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(60_000);
    hb.start('s1', target); // 又一条 followup：重新计时
    await vi.advanceTimersByTimeAsync(60_000);
    // 距第二次 start 才 1 分钟，还没到间隔 → 不应该有消息
    expect(sent).toHaveLength(0);
    expect(hb.activeCount).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it('intervalMs=0 时彻底关闭', async () => {
    const { hb, sent } = setup({ intervalMs: 0 });
    hb.start('s1', target);
    expect(hb.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(0);
  });

  it('被动回复额度耗尽时改用主动推送，用户仍能收到心跳', async () => {
    const calls: ReplyTarget[] = [];
    const { hb } = setup({
      send: async (t) => {
        calls.push(t);
        // 模拟平台口径：同一 msg_id 的被动额度已被本回合的卡片/流式输出吃掉
        if (t.msgId !== undefined) throw new Error('回复消息失败，被动回复时间或者次数超过限制');
      },
    });
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.msgId).toBe('m1');
    expect(calls[1]?.proactive).toBe(true);
  });

  it('被动与主动都失败：只记 warn，下一次照常推', async () => {
    let calls = 0;
    const { hb, logger } = setup({
      send: async () => {
        calls += 1;
        throw new Error('network');
      },
    });
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(120_000);
    // 被动 + 主动各试一次
    expect(calls).toBe(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat send failed'));
    // 链条没断：下一轮还是两次尝试
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toBe(4);
  });

  it('心跳文案标明来自哪个项目（多会话并行时用来分辨来源）', async () => {
    const { hb, sent } = setup({ label: 'strategy-assistant' });
    hb.start('s1', target);
    // resolveLabel 是异步的，先让它落地
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('项目：strategy-assistant');
  });

  it('拿不到项目名时退回短会话号，不让用户看到空标签', async () => {
    const { hb, sent } = setup();
    hb.start('session-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', target);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent[0]?.text).toContain('项目：会话 1a2b3c4d');
  });

  it('stopAll 清掉全部计时（插件卸载兜底）', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.start('s2', { scope: 'group', targetId: 'G1' });
    expect(hb.activeCount).toBe(2);
    hb.stopAll();
    expect(hb.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(0);
  });

  it('被 turn/end 掐掉后，本回合还有动作上报就把心跳补挂回来', async () => {
    // 2026-11-29 现场：作答后心跳 start，随后一次都没 fire（被旧回合的 turn/end 关掉）。
    // 修法：stop 只取消计时、保留回复目标；下一次动作上报自动重挂。
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.stop('s1');
    expect(hb.activeCount).toBe(0);
    hb.noteActivity('s1', '正在执行 Edit');
    expect(hb.activeCount).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('当前：正在执行 Edit');
  });

  it('发送挂死不 resolve 也不会断链：超时后转主动推送并继续计时', async () => {
    let calls = 0;
    const { hb } = setup({
      send: (async () => {
        calls += 1;
        // 第一条永远不 settle，模拟 QQ 接口挂死
        if (calls === 1) return new Promise<void>(() => {});
        return;
      }) as HeartbeatSender['sendMarkdown'],
    });
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(120_000); // 到点，第一次发送挂住
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000); // 20s 超时 → 补一次主动推送
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(120_000); // 链条续上，还有下一条
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('多会话各按自己的节奏推，互不影响', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(60_000);
    hb.start('s2', { scope: 'group', targetId: 'G1' });
    await vi.advanceTimersByTimeAsync(60_000);
    // s1 满 2 分钟推一条，s2 才 1 分钟
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target.targetId).toBe('U1');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.target.targetId).toBe('G1');
  });

  // ── /attach 换下的会话：不停、降频 ──
  // 用户口径（2026-11-29）：QQ 只是通道，切走不等于让旧会话去死；但它的提醒不能
  // 跟当前会话一个频率抢屏，降为 10 分钟一次，且文案要说清「这是另一个会话」。

  it('被 /attach 换下后心跳不停，降为 10 分钟一次', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    await vi.advanceTimersByTimeAsync(60_000);
    hb.degrade('s1');
    // 按旧间隔该发的那一条不再发
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(480_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('这是另一个会话');
  });

  it('已被换下的会话重新开回合：一上来就是降频节奏', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.stop('s1'); // 回合结束
    hb.degrade('s1'); // 随后被 /attach 换下
    hb.start('s1', target); // 它自己又跑了一个回合
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(480_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('这是另一个会话');
  });

  it('又 /attach 回来：恢复 2 分钟常规节奏', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.degrade('s1');
    hb.restore('s1');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).not.toContain('这是另一个会话');
  });

  it('降频不影响其他会话的节奏', async () => {
    const { hb, sent } = setup();
    hb.start('s1', target);
    hb.start('s2', { scope: 'group', targetId: 'G1' });
    hb.degrade('s1');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target.targetId).toBe('G1');
  });
});

/**
 * 2026-11-30 事故回归：session-9f8e7d6c 的记录被闲置回收后，心跳失去 stop 通路，
 * 每 2 分钟一条从 00:04 推到 00:38（n=17），用户 QQ 上一直在弹提醒。
 * 用户口径：会话转回软件端发送后，这条心跳就该停。
 */
describe('ProgressHeartbeat: 僵尸心跳不能复活', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('会话已不在绑定上：动作上报不再复活心跳', async () => {
    let bound = true;
    const { hb, sent } = setup({ isBound: () => bound });
    hb.start('s1', target);
    hb.stop('s1'); // 回合结束
    bound = false; // 记录被闲置回收 / 已被换下
    hb.noteActivity('s1', '正在生成回复'); // 软件端一侧的动作上报
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(0);
    expect(hb.snapshot().active).toBe(0);
  });

  it('会话仍绑定：动作上报照旧把丢掉的计时补挂回来（保住自愈）', async () => {
    const { hb, sent } = setup({ isBound: () => true });
    hb.start('s1', target);
    hb.stop('s1');
    hb.noteActivity('s1', '正在生成回复');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('正在生成回复');
  });

  it('forget 之后连回复目标一起清掉，动作上报也点不燃', async () => {
    const { hb, sent } = setup({ isBound: () => true });
    hb.start('s1', target);
    hb.forget('s1');
    hb.noteActivity('s1', '正在生成回复');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sent).toHaveLength(0);
  });

  it('到达条数上限后自己收场，不再无限推', async () => {
    const { hb, sent } = setup({ maxFires: 3 });
    hb.start('s1', target);
    for (let i = 0; i < 8; i += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(sent).toHaveLength(3);
    expect(hb.snapshot().active).toBe(0);
  });
});
