import { describe, it, expect, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import {
  QuestionChannel,
  type UserQuestion,
  type UserQuestionRequest,
  type UserQuestionResult,
  type QuestionSessionRecordLike,
  type QuestionChannelManagerLike,
} from './question-channel.ts';
import { buildCommandKeyboard, buildKeyboard, formatQuestion } from './question-renderer.ts';
import { parseAnswer } from './answer-parser.ts';
import { configureQuestionDiag } from './question-diag.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';

// 诊断流水指向临时文件：单测不该往 ~/.dsh-qqbot 里追加行
configureQuestionDiag(`${process.cwd()}\\tmp\\question-diag.test.log`);

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface SentMessage {
  text: string;
  opts?: { keyboard?: unknown };
}

function createSender(sent: SentMessage[], opts?: { failKeyboard?: boolean }) {
  return {
    sendMarkdown: vi.fn(async (_target: ReplyTarget, content: string, o?: { keyboard?: unknown }) => {
      if (o?.keyboard && opts?.failKeyboard) throw new Error('keyboard not permitted');
      sent.push({ text: content, opts: o });
    }),
  };
}

const sessionKey = (scope: ChatScope, peerId: string): string => `qqbot:app:${scope}:${peerId}`;

function makeRecord(sessionKeyStr: string, scope: ChatScope = 'c2c', senderId?: string): QuestionSessionRecordLike {
  // 夹具代表「本轮由 QQ 发起」（beginTurn 在 turn/start 时写 echoToQQ=true）；
  // 桌面回合是 false/undefined，提问应退回宿主弹框（见「出口跟入口」用例）。
  // senderId 是「这轮是谁发起的」，作答身份校验拿它比对（见「只认提问者本人作答」用例）。
  return {
    sessionKey: sessionKeyStr,
    scope,
    replyTarget: { scope, targetId: 'x', msgId: 'm' },
    echoToQQ: true,
    ...(senderId !== undefined ? { senderId } : {}),
  };
}

function createManager(opts?: {
  findBySessionId?: (id: string) => QuestionSessionRecordLike | undefined;
  getSessionRecord?: (scope: ChatScope, peerId: string) => QuestionSessionRecordLike | undefined;
  turnEchoOf?: (id: string) => boolean | undefined;
}) {
  return {
    findBySessionId: opts?.findBySessionId ?? (() => undefined),
    // 默认按 scope+peerId 派生 sessionKey 反查，与 startAsk 的 key 生成保持一致
    getSessionRecord: opts?.getSessionRecord ?? ((scope: ChatScope, peerId: string) => makeRecord(sessionKey(scope, peerId), scope)),
    ...(opts?.turnEchoOf !== undefined ? { turnEchoOf: opts.turnEchoOf } : {}),
  };
}

function startAsk(
  ch: QuestionChannel,
  scope: ChatScope,
  peerId: string,
  questions: UserQuestion[],
  signal?: AbortSignal,
): Promise<UserQuestionResult> {
  const key = sessionKey(scope, peerId);
  const request: UserQuestionRequest = { questions, ...(signal ? { signal } : {}) };
  return ch.askViaQQ(makeRecord(key, scope), request);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 构造一次 QQ 按钮交互事件（各 describe 共用） */
function makeEvent(data: string | undefined, peer: { user?: string; group?: string }): InteractionEvent {
  return {
    id: 'i1',
    type: 1,
    version: 1,
    ...(peer.group ? { group_openid: peer.group } : {}),
    ...(peer.user ? { user_openid: peer.user } : {}),
    data: { type: 1, resolved: { ...(data !== undefined ? { button_data: data } : {}) } },
  } as InteractionEvent;
}

const q2 = (id = 'q'): UserQuestion => ({ id, question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] });

describe('formatQuestion', () => {
  it('renders numbered options with description and text hint', () => {
    const q: UserQuestion = {
      id: 'q',
      question: '选哪个？',
      options: [{ label: 'A', description: '描述A' }, { label: 'B' }],
    };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('1. A · 描述A');
    expect(text).toContain('2. B');
    expect(text).toContain('> 💡 回复编号选择');
    expect(text).toContain('直接输入你的想法');
  });

  it('uses button hint with emoji when withButtons', () => {
    const text = formatQuestion(q2(), false, true);
    expect(text).toContain('> 👇 点序号按钮作答');
    // 直接发文字＝自定义答案；跳过/取消动作要在正文里说明
    expect(text).toContain('不同意选项就直接发文字');
    expect(text).toContain('「跳过本题」');
    expect(text).toContain('「取消」');
  });

  it('prefixes multi-select marker and multi-pick hint', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const text = formatQuestion(q, false, false);
    expect(text).toContain('选哪些？（可多选）');
    expect(text).toContain('> 💡 回复多个编号即可多选（如 1,3）');
  });

  it('多选题带键盘时不说「点按钮作答」（选项没有按钮，只有动作行）', () => {
    const q: UserQuestion = { id: 'q', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const text = formatQuestion(q, false, true);
    expect(text).not.toContain('点按钮作答');
    expect(text).toContain('多选：回复编号（如 1,3）');
    expect(text).toContain('「取消」');
  });

  it('adds @mention note for groups', () => {
    expect(formatQuestion(q2(), true, false)).toContain('需 @机器人');
  });
});

describe('buildKeyboard', () => {
  it('packs option buttons into one row, plus an action row', () => {
    const kb = buildKeyboard(q2());
    // 2 个选项排在同一行 + 1 行动作按钮（跳过本题/取消）
    expect(kb?.content.rows).toHaveLength(2);
    expect(kb?.content.rows[0]?.buttons.map((b) => b.render_data.label)).toEqual(['1', '2']);
    const btn = kb?.content.rows[0]?.buttons[0];
    expect(btn?.action.type).toBe(1);
    expect(btn?.action.permission.type).toBe(2);
    // 回归（2026-11-29 实测）：QQ c2c 接口拒收 rows.buttons.group_id（整张键盘被打回，
    // 连带按钮全发不出去），所以任何按钮都不许带 group_id
    expect(btn?.group_id).toBeUndefined();
    // 保留 click_limit=1（每人限点一次，与 openclaw 对齐）
    expect(btn?.action.click_limit).toBe(1);
    // 按钮只放序号，全文由卡片正文承载（2026-11-29 客户端口径）
    expect(btn?.render_data.label).toBe('1');
    expect(btn?.render_data.visited_label).toBe('✓ 1');
    // button_data 同时编码 question.id 与选项下标，供 handleInteraction 校验归属题
    expect(btn?.id).toBe('q-q-opt-0');
    expect(JSON.parse(btn!.action.data)).toEqual({ t: 'question', q: 'q', i: 0 });

    const actions = kb?.content.rows[1]?.buttons ?? [];
    // 「自定义」按钮已删除：直接回文字就等价于自定义答案，省一次点击
    expect(actions.map((b) => b.render_data.label)).toEqual(['跳过本题', '取消']);
    expect(JSON.parse(actions[0]!.action.data)).toEqual({ t: 'question', q: 'q', a: 'skip' });
    expect(JSON.parse(actions[1]!.action.data)).toEqual({ t: 'question', q: 'q', a: 'cancel' });
    // 动作按钮同样不带分组字段
    expect(actions[0]?.group_id).toBeUndefined();
  });

  it('5 个以内的选项全部排在一行', () => {
    const opts = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }, { label: 'E' }];
    const kb = buildKeyboard({ id: 'q', question: 't', options: opts });
    expect(kb?.content.rows).toHaveLength(2); // 1 行选项 + 1 行动作
    expect(kb?.content.rows[0]?.buttons.map((b) => b.render_data.label)).toEqual(['1', '2', '3', '4', '5']);
    expect(JSON.parse(kb!.content.rows[0]!.buttons[4]!.action.data)).toEqual({ t: 'question', q: 'q', i: 4 });
  });

  it('超过一行容量才换行，且总行数不超过平台上限（5 行，动作行占 1 行）', () => {
    const many = Array.from({ length: 23 }, (_, i) => ({ label: `选项${i + 1}` }));
    const kb = buildKeyboard({ id: 'q', question: 't', options: many });
    // 最多 4 行选项（每行 5 个）+ 1 行动作 = 5 行，超出的 3 个只出现在正文里
    expect(kb?.content.rows).toHaveLength(5);
    expect(kb?.content.rows.slice(0, 4).map((r) => r.buttons.length)).toEqual([5, 5, 5, 5]);
    const labels = kb!.content.rows.slice(0, 4).flatMap((r) => r.buttons.map((b) => b.render_data.label));
    expect(labels).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10',
      '11', '12', '13', '14', '15', '16', '17', '18', '19', '20']);
    // 正文里明确说明「按钮只放了前 20 个」
    expect(formatQuestion({ id: 'q', question: 't', options: many }, false, true))
      .toContain('按钮只放了前 20 个');
  });

  it('keeps long option text in the card body, never on the button', () => {
    const long = '把这次任务交给「策略回测」会话，让它按上周的口径重跑一遍';
    // 按钮侧：只有序号，因此客户端没有任何可截断的内容
    const kb = buildKeyboard({ id: 'q', question: 't', options: [{ label: long }] });
    expect(kb?.content.rows[0]?.buttons[0]?.render_data.label).toBe('1');
    // 正文侧：编号列表保留全文（唯一载体）
    expect(formatQuestion({ id: 'q', question: 't', options: [{ label: long }] }, false, true))
      .toContain(`1. ${long}`);
  });

  it('gives multi-select only the action row, and nothing at all without options', () => {
    const kb = buildKeyboard({ ...q2(), multiSelect: true });
    expect(kb?.content.rows).toHaveLength(1);
    // 多选没有选项按钮，动作行只剩「跳过本题 / 取消」
    expect(kb?.content.rows[0]?.buttons.map((b) => b.render_data.label)).toEqual(['跳过本题', '取消']);
    expect(buildKeyboard({ id: 'q', question: 't' })).toBeUndefined();
  });
});

describe('buildCommandKeyboard', () => {
  // 回归：备用键盘曾写 permission: { type: 0, specify_role_ids: [], specify_user_ids: [] }，
  // type 0 是「指定用户可点」，名单空白 = 谁都不能点 → QQ 客户端弹「无权限操作」，
  // 连互动事件都不回传（2026-12-01 实测）。这里把「每个按钮都必须 type 2」钉死。
  const allButtons = (kb: ReturnType<typeof buildCommandKeyboard>) =>
    (kb?.content.rows ?? []).flatMap((r) => r.buttons);

  it('指令型按钮一律 permission.type=2，且不塞空白名单', () => {
    for (const q of [q2(), { ...q2(), multiSelect: true }]) {
      const buttons = allButtons(buildCommandKeyboard(q));
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) {
        expect(b.action.permission).toEqual({ type: 2 });
      }
    }
  });

  it('点一下等于发序号：选项按钮的 data 是 1 起的编号，动作行是 # 令牌', () => {
    const rows = buildCommandKeyboard(q2())?.content.rows ?? [];
    expect(rows[0]?.buttons.map((b) => b.action.data)).toEqual(['1', '2']);
    expect(rows.at(-1)?.buttons.map((b) => b.action.data)).toEqual(['#skip', '#cancel']);
  });
});

describe('parseAnswer', () => {
  it('maps numbers to option labels', () => {
    expect(parseAnswer(q2(), '2')).toEqual({ id: 'q', selected: ['B'] });
  });

  it('supports multi-select numbers', () => {
    const q: UserQuestion = { id: 'q', question: 't', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true };
    expect(parseAnswer(q, '1,3')).toEqual({ id: 'q', selected: ['A', 'C'] });
  });

  it('falls back to custom for free text and out-of-range', () => {
    expect(parseAnswer(q2(), '9')).toEqual({ id: 'q', selected: [], custom: '9' });
    expect(parseAnswer(q2(), '自定义')).toEqual({ id: 'q', selected: [], custom: '自定义' });
  });

  it('no options → custom', () => {
    expect(parseAnswer({ id: 'q', question: 't' }, '小明')).toEqual({ id: 'q', selected: [], custom: '小明' });
  });
});

describe('QuestionChannel.tryAnswer', () => {
  it('resolves single-question and consumes the message', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('advances multi-question one by one', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('问题1');

    expect(ch.tryAnswer('c2c', 'U1', '1')).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('问题2');

    expect(ch.tryAnswer('c2c', 'U1', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });

  it('只认提问者本人作答：同一 peer 里别人发的文字不算答案（否则那条消息被吞掉）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = ch.askViaQQ(makeRecord(sessionKey('group', 'G1'), 'group', 'asker-1'), { questions: [q2()] });
    await sleep(20);

    // 旁观者说话：不接管，返回 false 让这条消息回流常规流程
    expect(ch.tryAnswer('group', 'G1', '1', 'other-2')).toBe(false);
    // 提问者本人：正常作答
    expect(ch.tryAnswer('group', 'G1', '2', 'asker-1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('记录里没有发起者时不按身份拒（旧调用方保持不变）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '2', 'whoever-9')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('ignores empty text and returns false when no pending question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    expect(ch.tryAnswer('c2c', 'nobody', '1')).toBe(false);

    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '')).toBe(false);
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });
});

describe('QuestionChannel.askViaQQ', () => {
  it('attaches keyboard for single-select', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: true, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent[0]?.opts?.keyboard).toBeDefined();
    expect(sent[0]?.text).toContain('点序号按钮作答');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('falls back to plain text when keyboard send fails', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent, { failKeyboard: true }), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
    expect(sent[0]?.text).toContain('回复编号选择');
    ch.tryAnswer('c2c', 'U1', '1');
    await p;
  });

  it('rejects when the question cannot be delivered at all', async () => {
    const ch = new QuestionChannel(
      createManager(),
      { sendMarkdown: vi.fn(async () => { throw new Error('network down'); }) },
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    await expect(ch.askViaQQ(makeRecord('sx'), { questions: [q2()] }))
      .rejects.toThrow('failed to deliver question to QQ');
  });

  it('rejects on abort signal', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const ac = new AbortController();
    const p = startAsk(ch, 'c2c', 'U1', [q2()], ac.signal);
    await sleep(20);
    ac.abort();
    await expect(p).rejects.toThrow('aborted');
  });

  it('supersedes a previous pending question for the same session', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p1 = startAsk(ch, 'c2c', 'U1', [q2()]);
    p1.catch(() => {});
    await sleep(20);
    const p2 = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    await expect(p1).rejects.toThrow('superseded');
    ch.tryAnswer('c2c', 'U1', '1');
    await p2;
  });

  it('times out and rejects when the user never answers', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 20 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    p.catch(() => {}); // 抑制超时 reject 早于断言挂 handler 的 unhandled rejection
    await sleep(80);
    await expect(p).rejects.toThrow('timed out');
    expect(sent.some((s) => s.text.includes('超时'))).toBe(true);
  });
});

describe('QuestionChannel.handleInteraction', () => {
  it('answers a c2c question by button click', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('routes group clicks by group_openid', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'group', 'G1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'someone', group: 'G1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('resolves with the full original label even though the button shows only an index', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    // 长标签不再出现在按钮 label 上（客户端会省略），但答案仍须是原文
    const long = '这是一个非常非常长的选项标签超过十八个字符的限制了吧';
    const p = startAsk(ch, 'c2c', 'U7', [{ id: 'q', question: 't', options: [{ label: long }] }]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U7' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [long] }] });
  });

  it('rejects malformed or stale clicks without consuming the question', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U2', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent('not-json', { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 9 }), { user: 'U2' }))).toBe(false);
    // 旧题按钮：q 不等于当前题 id，忽略
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'other', i: 0 }), { user: 'U2' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'nobody' }))).toBe(false);
    expect(ch.handleInteraction(makeEvent(undefined, { user: 'U2' }))).toBe(false);
    ch.tryAnswer('c2c', 'U2', '1');
    await p;
  });

  it('已结算的卡片再被点击时回一条「已经答过了」提示（不再是无声无息）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U3', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U3' }))).toBe(true);
    await p;
    await sleep(10);
    // 点完立刻回执（2026-11-29 用户反馈「点了没反应」）＋原来的卡片
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain('已选 1');

    // 再点同一张卡（题目已结算、pending 已清）：不重复作答，但给一条提示
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U3' }))).toBe(false);
    await sleep(10);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.text).toContain('已经答过了');

    // 30 秒内连点：只提示一次（不刷屏）
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 1 }), { user: 'U3' }))).toBe(false);
    await sleep(10);
    expect(sent).toHaveLength(3);
  });

  it('非问答按钮的点击不触发提示（不干扰审批/接管卡片）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'approval', d: 'allow' }), { user: 'U4' }))).toBe(false);
    await sleep(10);
    expect(sent).toHaveLength(0);
  });

  it('ignores a stale click from a previous question after advancing', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const q1: UserQuestion = { id: 'a', question: '问题1', options: [{ label: 'A1' }, { label: 'B1' }] };
    const q2b: UserQuestion = { id: 'b', question: '问题2', options: [{ label: 'A2' }, { label: 'B2' }] };
    const p = startAsk(ch, 'c2c', 'U1', [q1, q2b]);
    await sleep(20);
    // 答第一题（按钮点击），推进到第二题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 0 }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2); // 第二题已发出
    // 旧题（q=a）按钮在新题发出后被点击 → 忽略，不消费当前题
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', i: 1 }), { user: 'U1' }))).toBe(false);
    // 当前题（q=b）仍可正常作答
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'b', i: 1 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: ['A1'] }, { id: 'b', selected: ['B2'] }] });
  });
});

describe('QuestionChannel.cancelPending', () => {
  it('rejects pending question when the session is evicted', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    ch.cancelPending(sessionKey('c2c', 'U1'));
    await expect(p).rejects.toThrow('cancelled');
  });
});

// ── 出口跟入口：桌面回合的题不能被持久绑定兜底劫到手机上（2026-11-30 实测） ──
describe('QuestionChannel 归属判定（出口跟入口）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  function rig(manager: Record<string, unknown>) {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      manager as unknown as QuestionChannelManagerLike,
      createSender(sent),
      cfg,
      createLogger(),
    );
    let origCalled = 0;
    const uq = { ask: vi.fn(async () => { origCalled += 1; return { answers: [] }; }) };
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });
    return { ch, sent, uq, origCalled: () => origCalled };
  }

  it('桌面回合（echoToQQ=false）不投 QQ，交给宿主弹框', async () => {
    const record = { ...makeRecord(sessionKey('c2c', 'u9')), sessionId: 'sess-desk', echoToQQ: false };
    const { sent, uq, origCalled } = rig({
      findBySessionId: (id: string) => (id === 'sess-desk' ? record : undefined),
      getSessionRecord: () => record,
    });
    await uq.ask({ questions: [q2()], agent: { id: 'sess-desk' } });
    expect(origCalled()).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('无内存记录 + 只剩持久绑定：归属 false 时不投 QQ（本次实测的那个 bug）', async () => {
    // 现场：桌面会话 session-1a2b3c4d 没有 QQ 活记录，但 prefs 里留着绑定，
    // 旧实现经 resolveBinding 把选择题投到了手机，桌面端一片空白。
    const peer = 'PEER-BOUND';
    const { sent, uq, origCalled } = rig({
      findBySessionId: () => undefined,
      getSessionRecord: () => undefined,
      turnEchoOf: () => false,
      resolveBinding: (id: string) =>
        id === 'sess-desk2'
          ? { sessionKey: sessionKey('c2c', peer), sessionId: 'sess-desk2', scope: 'c2c' as ChatScope, peerId: peer }
          : undefined,
    });
    await uq.ask({ questions: [q2()], agent: { id: 'sess-desk2' } });
    expect(origCalled()).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('无内存记录但归属 true（QQ 回合跑到一半记录被回收）仍投 QQ', async () => {
    const peer = 'PEER-REAP';
    const { ch, sent, uq } = rig({
      findBySessionId: () => undefined,
      getSessionRecord: () => undefined,
      turnEchoOf: () => true,
      resolveBinding: () => ({ sessionKey: sessionKey('c2c', peer), sessionId: 'sess-reap', scope: 'c2c' as ChatScope, peerId: peer }),
    });
    const p = uq.ask({ questions: [q2()], agent: { id: 'sess-reap' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(ch.tryAnswer('c2c', peer, '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('既无记录也无归属信息时不投 QQ（旧桩/未托管会话）', async () => {
    const peer = 'PEER-UNKNOWN';
    const { sent, uq, origCalled } = rig({
      findBySessionId: () => undefined,
      getSessionRecord: () => undefined,
      resolveBinding: () => ({ sessionKey: sessionKey('c2c', peer), sessionId: 'sess-u', scope: 'c2c' as ChatScope, peerId: peer }),
    });
    await uq.ask({ questions: [q2()], agent: { id: 'sess-u' } });
    expect(origCalled()).toBe(1);
    expect(sent).toHaveLength(0);
  });
});

describe('QuestionChannel.install routing', () => {
  it('routes QQ sessions to QQ channel and delegates others', async () => {
    const sent: SentMessage[] = [];
    const record = makeRecord(sessionKey('c2c', 'u9'));
    (record as { sessionId?: string }).sessionId = 'sess-qq';
    const manager = createManager({ findBySessionId: (id) => (id === 'sess-qq' ? record : undefined) });
    const ch = new QuestionChannel(manager, createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    let origCalled = 0;
    const uq = { ask: vi.fn(async () => { origCalled += 1; return { answers: [] }; }) };
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });

    await uq.ask({ questions: [q2('x')], agent: { id: 'sess-web' } });
    expect(origCalled).toBe(1);

    const p = uq.ask({ questions: [q2()], agent: { id: 'sess-qq' } });
    await new Promise((r) => setTimeout(r, 10));
    expect(ch.tryAnswer('c2c', 'u9', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
    expect(origCalled).toBe(1); // QQ 路径未触碰原实现
  });

  it('uninstall restores the original ask', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const uq: { ask: (r: UserQuestionRequest) => Promise<UserQuestionResult>; __qqQuestionPatched?: boolean } = {
      ask: async () => ({ answers: [] }),
    };
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });
    expect(uq.__qqQuestionPatched).toBe(true);
    ch.uninstall();
    expect(uq.__qqQuestionPatched).toBeUndefined();
  });
  it('服务缺失时不永久停用，等服务迟到出现后自动挂载', async () => {
    const sent: SentMessage[] = [];
    const logger = createLogger();
    const ch = new QuestionChannel(createManager(), createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, logger);
    let service: { ask: (r: UserQuestionRequest) => Promise<UserQuestionResult>; __qqQuestionPatched?: boolean } | undefined;
    ch.install({ get: (n: string) => (n === 'userQuestions' ? service : undefined) });
    // 首轮取不到：要留下痕迹，而不是静默禁用整条通道
    expect(logger.warn).toHaveBeenCalled();

    const uq = { ask: async () => ({ answers: [] }) };
    service = uq;
    await sleep(700);
    expect(uq.__qqQuestionPatched).toBe(true);
    ch.uninstall();
    expect(uq.__qqQuestionPatched).toBeUndefined();
  });
});

describe('QuestionChannel 动作按钮（跳过本题 / 取消）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  it('「跳过本题」记空答案并在还有下一题时继续', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2('a'), q2('b')]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'a', a: 'skip' }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2); // 下一题已发出
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'b', i: 0 }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'a', selected: [] }, { id: 'b', selected: ['A'] }] });
  });

  it('「取消」拒绝提问、停掉当前回合，并使卡片失效', async () => {
    const sent: SentMessage[] = [];
    const cancelled: string[] = [];
    const manager = { ...createManager(), cancelAgent: (id: string) => cancelled.push(id) };
    const ch = new QuestionChannel(manager, createSender(sent), cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', a: 'cancel' }), { user: 'U1' }))).toBe(true);
    await expect(p).rejects.toThrow('cancelled by the user');
    expect(cancelled).toEqual([sessionKey('c2c', 'U1')]);
    expect(ch.hasPending(sessionKey('c2c', 'U1'))).toBe(false);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', i: 0 }), { user: 'U1' }))).toBe(false);
  });

  it('旧卡片的「自定义」按钮仍兼容：只回一条提示，随后发文字即作答', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    // 新卡片不再发这个按钮，但聊天记录里的旧卡片还能点
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q', a: 'custom' }), { user: 'U1' }))).toBe(true);
    await sleep(20);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain('直接回复你的答案');
    expect(ch.tryAnswer('c2c', 'U1', '我不想选这两个')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [], custom: '我不想选这两个' }] });
  });

  it('直接发文字就是自定义答案，不经过任何按钮', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U1', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U1', '我想选个别的')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [], custom: '我想选个别的' }] });
    // 只发过那一张卡片，没有额外的提示消息
    expect(sent).toHaveLength(1);
  });

  it('多选题没有选项按钮，但仍有动作按钮可用（跳过）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(createManager(), createSender(sent), cfg, createLogger());
    const q: UserQuestion = { id: 'm', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true };
    const p = startAsk(ch, 'c2c', 'U1', [q]);
    await sleep(20);
    const kb = sent[0]?.opts?.keyboard as { content: { rows: { buttons: unknown[] }[] } };
    expect(kb.content.rows).toHaveLength(1);
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'm', a: 'skip' }), { user: 'U1' }))).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'm', selected: [] }] });
  });
});

describe('QuestionChannel 会话回收后仍可作答（回归根因）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  it('内存记录被回收后，靠持久绑定反查仍能把文字落到待答问题上', async () => {
    const sent: SentMessage[] = [];
    const peer = 'PEER-KEEP';
    const live: QuestionSessionRecordLike = { ...makeRecord(sessionKey('c2c', peer)), sessionId: 'sess-keep' };
    let online: QuestionSessionRecordLike | undefined = live;
    const manager = {
      findBySessionId: (id: string) => (online && online.sessionId === id ? online : undefined),
      getSessionRecord: () => online,
      sessionIdFor: () => 'sess-keep',
    };
    const ch = new QuestionChannel(manager, createSender(sent), cfg, createLogger());
    const p = ch.askViaQQ(live, { questions: [q2()] });
    await sleep(20);
    online = undefined; // 模拟 IdleEvictor 回收内存记录
    expect(ch.tryAnswer('c2c', peer, '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('会话不在线（无内存记录）也能反查绑定把问题投到 QQ，而不是退回宿主弹框', async () => {
    const sent: SentMessage[] = [];
    const peer = 'PEER-OFF';
    const manager = {
      findBySessionId: () => undefined,
      getSessionRecord: () => undefined,
      // 记录虽被回收，但这一回合是 QQ 发起的（beginTurn 在 turn/start 时记下的归属）
      turnEchoOf: (id: string) => (id === 'sess-off' ? true : undefined),
      sessionIdFor: () => 'sess-off',
      resolveBinding: (id: string) =>
        id === 'sess-off'
          ? {
              sessionKey: sessionKey('c2c', peer),
              sessionId: 'sess-off',
              scope: 'c2c' as ChatScope,
              peerId: peer,
              replyTarget: { scope: 'c2c' as ChatScope, targetId: peer, msgId: 'm1' },
            }
          : undefined,
    };
    const ch = new QuestionChannel(manager, createSender(sent), cfg, createLogger());
    const uq = { ask: vi.fn(async (_r: UserQuestionRequest) => ({ answers: [] })) };
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });
    const p = uq.ask({ questions: [q2()], agent: { id: 'sess-off' } });
    await sleep(20);
    expect(sent).toHaveLength(1); // 问题已发到 QQ
    expect(ch.tryAnswer('c2c', peer, '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });
});

describe('QuestionChannel.diagnostics（/bot-status 的挂载可见性）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  it('未挂载 → 服务出现 → 挂载后，状态跟着变', async () => {
    const ch = new QuestionChannel(createManager(), createSender([]), cfg, createLogger());
    let service: { ask: (r: UserQuestionRequest) => Promise<UserQuestionResult> } | undefined;
    ch.install({ get: (n: string) => (n === 'userQuestions' ? service : undefined) });
    expect(ch.diagnostics()).toEqual({ wired: false, answerer: false, retrying: true, pending: 0 });

    service = { ask: async () => ({ answers: [] }) };
    await sleep(700);
    expect(ch.diagnostics()).toEqual({ wired: true, answerer: false, retrying: false, pending: 0 });
    ch.uninstall();
  });

  it('待答问题计入 pending', async () => {
    const ch = new QuestionChannel(createManager(), createSender([]), cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'PEER-D', [q2()]);
    await sleep(20);
    expect(ch.diagnostics().pending).toBe(1);
    expect(ch.tryAnswer('c2c', 'PEER-D', '1')).toBe(true);
    await p;
    expect(ch.diagnostics().pending).toBe(0);
  });
});

describe('QuestionChannel waterfall answerer（不依赖 userQuestions 服务）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  /** 造一个只提供 on 的 ctx，返回捕获到的 handler 与注销调用计数 */
  function createEventCtx(): {
    ctx: { get: (n: string) => unknown; on: (e: string, h: (...a: unknown[]) => unknown, o?: unknown) => () => boolean };
    handler: () => (req: unknown, next: unknown) => Promise<UserQuestionResult>;
    options: () => unknown;
    disposed: () => number;
  } {
    let captured: ((req: unknown, next: unknown) => Promise<UserQuestionResult>) | undefined;
    let opts: unknown;
    let disposals = 0;
    return {
      ctx: {
        get: () => undefined, // 服务永远不出现：只靠 answerer
        on: (_e, h, o) => {
          captured = h as typeof captured;
          opts = o;
          return () => {
            disposals += 1;
            return true;
          };
        },
      },
      handler: () => {
        if (!captured) throw new Error('handler 未注册');
        return captured;
      },
      options: () => opts,
      disposed: () => disposals,
    };
  }

  it('注册到 user-questions/request，且 global + prepend（抢在桌面端 answerer 之前）', () => {
    const env = createEventCtx();
    const ch = new QuestionChannel(createManager(), createSender([]), cfg, createLogger());
    ch.install(env.ctx);
    expect(env.options()).toEqual({ global: true, prepend: true });
    expect(ch.diagnostics()).toMatchObject({ answerer: true, wired: false });
    ch.uninstall();
    expect(env.disposed()).toBe(1);
    expect(ch.diagnostics().answerer).toBe(false);
  });

  it('服务缺席时，QQ 会话的提问仍能由 answerer 接住并投到 QQ', async () => {
    const sent: SentMessage[] = [];
    const peer = 'PEER-WF';
    const manager = {
      findBySessionId: (id: string) =>
        id === 'sess-wf' ? { ...makeRecord(sessionKey('c2c', peer)), sessionId: 'sess-wf' } : undefined,
      getSessionRecord: () => undefined,
      sessionIdFor: () => 'sess-wf',
    };
    const env = createEventCtx();
    const ch = new QuestionChannel(manager, createSender(sent), cfg, createLogger());
    ch.install(env.ctx);

    const next = vi.fn(async () => ({ answers: [] }));
    const p = env.handler()({ questions: [q2()], agent: { id: 'sess-wf' } }, next);
    await sleep(20);
    expect(sent).toHaveLength(1); // 问题发到了 QQ
    expect(next).not.toHaveBeenCalled();
    expect(ch.tryAnswer('c2c', peer, '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('非 QQ 会话交给 next()（桌面端 answerer 继续处理）', async () => {
    const sent: SentMessage[] = [];
    const env = createEventCtx();
    const ch = new QuestionChannel(createManager(), createSender(sent), cfg, createLogger());
    ch.install(env.ctx);
    const next = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['A'] }] }));
    const result = await env.handler()({ questions: [q2()], agent: { id: 'sess-desktop' } }, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
    expect(result).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });
});

describe('QuestionChannel 键盘多级投递（回调型 → 指令型 → 纯文本，每级再分被动/主动）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  /**
   * 按「第几次发送」决定成功/失败，返回发送记录。
   *
   * 每一级内部有两次尝试（被动回复 → 主动推送），所以投递一条卡片最多 5 次
   * （回调×2 + 指令×2 + 文本×2 里的实际分支）。
   */
  function createLadderSender(outcomes: boolean[]): {
    sender: { sendMarkdown: (t: ReplyTarget, c: string, o?: { keyboard?: unknown }) => Promise<void> };
    sent: { text: string; keyboard?: unknown; target: ReplyTarget }[];
    attempts: ReplyTarget[];
  } {
    const sent: { text: string; keyboard?: unknown; target: ReplyTarget }[] = [];
    const attempts: ReplyTarget[] = [];
    let call = 0;
    return {
      sent,
      attempts,
      sender: {
        sendMarkdown: async (t: ReplyTarget, content: string, o?: { keyboard?: unknown }) => {
          attempts.push(t);
          const ok = outcomes[call] ?? true;
          call += 1;
          if (!ok) throw new Error('API Error: 回复消息失败，被动回复时间或者次数超过限制');
          sent.push({ text: content, keyboard: o?.keyboard, target: t });
        },
      },
    };
  }

  it('被动回复被平台打回时，改用主动推送（不带 msg_id）保住按钮', async () => {
    // 第 1 次（回调型 + 被动回复）失败，第 2 次（回调型 + 主动推送）成功
    const { sender, sent, attempts } = createLadderSender([false, true]);
    const ch = new QuestionChannel(createManager(), sender, cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U-LADDER', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    // 第一次带 msgId（被动回复），第二次不带且带 proactive 标记（发送层不再挑回死 id）
    expect(attempts[0]?.msgId).toBeDefined();
    expect(attempts[1]?.msgId).toBeUndefined();
    expect(attempts[1]?.proactive).toBe(true);
    expect(sent[0]?.target.msgId).toBeUndefined();
    // 仍然是有按钮的回调型键盘
    const kb = sent[0]?.keyboard as { content: { rows: { buttons: { action: { type: number; data: string } }[] }[] } };
    expect(kb.content.rows[0]!.buttons[0]!.action.type).toBe(1);
    expect(ch.tryAnswer('c2c', 'U-LADDER', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('回调型两种目标都被拒后，自动改用指令型（type 2 + 序号 data），按钮仍然可用', async () => {
    // 1、2：回调型（被动 + 主动）都失败；3：指令型 + 被动回复成功
    const { sender, sent } = createLadderSender([false, false, true]);
    const ch = new QuestionChannel(createManager(), sender, cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U-LADDER2', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    const kb = sent[0]?.keyboard as { content: { rows: { buttons: { action: { type: number; data: string } }[] }[] } };
    // 两个序号在同一行
    const opts = kb.content.rows[0]!.buttons.map((b) => b.action);
    expect(opts.map((a) => a.type)).toEqual([2, 2]);
    // 指令型选项的 data 就是序号：点一下等于用户发来 "2"
    expect(opts.map((a) => a.data)).toEqual(['1', '2']);
    const actions = kb.content.rows[1]!.buttons.map((b) => b.action.data);
    // 指令型动作行同样不含「自定义」
    expect(actions).toEqual(['#skip', '#cancel']);

    // 点第二个按钮 = 平台发来 "2" → 选中 B
    expect(ch.tryAnswer('c2c', 'U-LADDER2', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
  });

  it('所有键盘都被拒时退纯文本（不带 keyboard）', async () => {
    // 1-4：四种键盘尝试全失败；5：纯文本成功
    const { sender, sent } = createLadderSender([false, false, false, false, true]);
    const ch = new QuestionChannel(createManager(), sender, cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U-TEXT', [q2()]);
    await sleep(20);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.keyboard).toBeUndefined();
    // 退化成不带按钮的正文：指引改成「回复编号」
    expect(sent[0]?.text).toContain('回复编号选择');
    expect(ch.tryAnswer('c2c', 'U-TEXT', '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('指令型动作令牌被翻译成动作，而不是当成自定义答案', async () => {
    const { sender } = createLadderSender([false, true]);
    const ch = new QuestionChannel(createManager(), sender, cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U-TOKEN', [q2()]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U-TOKEN', '#skip')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: [] }] });
  });

  it('#cancel 令牌真正停掉这次提问', async () => {
    const { sender } = createLadderSender([false, true]);
    const cancelled: string[] = [];
    const manager = {
      ...createManager(),
      cancelAgent: (id: string) => cancelled.push(id),
    };
    const ch = new QuestionChannel(manager, sender, cfg, createLogger());
    const p = startAsk(ch, 'c2c', 'U-CANCEL', [q2()]).catch((err: Error) => err);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U-CANCEL', '#cancel')).toBe(true);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('cancelled');
  });
});

describe('QuestionChannel 冷启动首问（没有新鲜 msg_id）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  it('反查到绑定但没有被动回复 id 时，仍按该会话投递（交给发送层降级主动推送）', async () => {
    const sent: SentMessage[] = [];
    const peer = 'PEER-COLD';
    // 冷启动形态：内存无记录、msgId 缓存空、绑定只在 prefs 里
    const manager = {
      findBySessionId: () => undefined,
      getSessionRecord: () => undefined,
      // 这一回合由 QQ 发起（记录已被回收，靠归属表判定）
      turnEchoOf: (id: string) => (id === 'sess-cold' ? true : undefined),
      sessionIdFor: () => 'sess-cold',
      resolveBinding: (id: string) =>
        id === 'sess-cold'
          ? { sessionKey: sessionKey('c2c', peer), sessionId: 'sess-cold', scope: 'c2c' as ChatScope, peerId: peer }
          : undefined,
    };
    const ch = new QuestionChannel(manager, createSender(sent), cfg, createLogger());
    const uq = { ask: vi.fn(async (_r: UserQuestionRequest) => ({ answers: [] })) };
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });

    const p = uq.ask({ questions: [q2()], agent: { id: 'sess-cold' } });
    await sleep(20);
    // 不再静默退回桌面端：卡片按该会话发了（无 msgId → 发送层走主动推送）
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('选哪个？');
    expect(uq.ask).toBeTypeOf('function');
    expect(ch.tryAnswer('c2c', peer, '1')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q', selected: ['A'] }] });
  });

  it('首题投递失败时退回宿主默认 provider（不把这一轮工作打死）', async () => {
    const sent: SentMessage[] = [];
    const peer = 'PEER-FAIL';
    const manager = {
      findBySessionId: () => ({ ...makeRecord(sessionKey('c2c', peer)), sessionId: 'sess-fail' }),
      getSessionRecord: () => undefined,
      sessionIdFor: () => 'sess-fail',
    };
    const failingSender = {
      sendMarkdown: vi.fn(async () => {
        throw new Error('active message not allowed');
      }),
    };
    const orig = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['B'] }] }));
    const uq = { ask: orig };
    const ch = new QuestionChannel(manager, failingSender, cfg, createLogger());
    ch.install({ get: (n: string) => (n === 'userQuestions' ? uq : undefined) });

    const result = await uq.ask({ questions: [q2()], agent: { id: 'sess-fail' } });
    // 宿主默认 provider 被调用，工作继续
    expect(orig).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ answers: [{ id: 'q', selected: ['B'] }] });
    expect(ch.diagnostics().pending).toBe(0);
  });
});

describe('QuestionChannel 与心跳的配合（等作答时安静，作答后恢复）', () => {
  const cfg = { requireMention: false, askTimeoutMs: 60_000 };

  it('卡片送达就停心跳，作答那一刻重新开计时', async () => {
    const heartbeat = { start: vi.fn(), stop: vi.fn() };
    const ch = new QuestionChannel(createManager(), createSender([]), cfg, createLogger(), heartbeat);
    const p = startAsk(ch, 'c2c', 'U9', [q2()]);
    await sleep(20);

    // 球在用户手上：不能一边等他作答一边推「任务仍在处理」
    expect(heartbeat.stop).toHaveBeenCalledWith(sessionKey('c2c', 'U9'));
    expect(heartbeat.start).not.toHaveBeenCalled();

    expect(ch.tryAnswer('c2c', 'U9', '2')).toBe(true);
    // 作答后模型恢复干活，心跳重新开起来（覆盖「提问即结束回合」造成的空档）
    expect(heartbeat.start).toHaveBeenCalledWith(sessionKey('c2c', 'U9'), expect.objectContaining({ scope: 'c2c' }));
    await p;
  });

  it('多题时每张卡片送达都停一次心跳', async () => {
    const heartbeat = { start: vi.fn(), stop: vi.fn() };
    const ch = new QuestionChannel(createManager(), createSender([]), cfg, createLogger(), heartbeat);
    const q3: UserQuestion = { id: 'q3', question: '第二个问题' };
    const p = startAsk(ch, 'c2c', 'U8', [q2(), q3]);
    await sleep(20);
    expect(heartbeat.stop).toHaveBeenCalledTimes(1);

    expect(ch.tryAnswer('c2c', 'U8', '1')).toBe(true);
    await sleep(20);
    // 第二张卡片出去后再停一次；此时还没答完，不该重开心跳
    expect(heartbeat.stop).toHaveBeenCalledTimes(2);
    expect(heartbeat.start).not.toHaveBeenCalled();

    expect(ch.tryAnswer('c2c', 'U8', '随便')).toBe(true);
    await p;
  });

  it('提问超时后心跳重新开起来（模型还要收尾干活）', async () => {
    const heartbeat = { start: vi.fn(), stop: vi.fn() };
    const ch = new QuestionChannel(
      createManager(),
      createSender([]),
      { requireMention: false, askTimeoutMs: 30 },
      createLogger(),
      heartbeat,
    );
    const p = startAsk(ch, 'c2c', 'U7', [q2()]);
    await expect(p).rejects.toMatchObject({ code: 'ASK_ABORTED' });
    await sleep(10);
    expect(heartbeat.stop).toHaveBeenCalledTimes(1); // 卡片送达时停
    expect(heartbeat.start).toHaveBeenCalledTimes(1); // 超时后恢复
  });
});

// ── 另一会话（被 /attach 换下）的选择题 ──
// 用户口径（2026-11-29）：在处理别的会话时，也要能顺手把原会话的选择题做掉。
// 卡片要弹、按钮要留，但必须标明「这不是你当前对话的会话」。
describe('QuestionChannel: 另一会话的选择题', () => {
  /** 当前绑定会话 cur、被换下的会话 old，两者同一个 QQ 私聊 peer */
  function makeManager(oldSessionId: string, curSessionId: string, detached: boolean) {
    const rec = (sessionId: string): QuestionSessionRecordLike => ({
      sessionKey: sessionKey('c2c', 'U9'),
      scope: 'c2c',
      replyTarget: { scope: 'c2c', targetId: 'U9', msgId: 'm' },
      sessionId,
    });
    return {
      findBySessionId: () => undefined,
      getSessionRecord: () => rec(curSessionId),
      isDetached: (id: string) => detached && id === oldSessionId,
      projectLabel: async () => 'weekly-prep',
    };
  }

  const askAs = (
    ch: QuestionChannel,
    sessionId: string,
    questions: UserQuestion[],
  ): Promise<UserQuestionResult> => ch.askViaQQ({
    sessionKey: sessionKey('c2c', 'U9'),
    scope: 'c2c',
    replyTarget: { scope: 'c2c', targetId: 'U9', msgId: 'm' },
    sessionId,
  } as unknown as QuestionSessionRecordLike, { questions });

  it('卡片标明来自哪个项目，并保留按钮', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      makeManager('old', 'cur', true),
      createSender(sent),
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    const p = askAs(ch, 'old', [q2('q-old')]);
    await sleep(20);
    const card = sent[0];
    expect(card?.text.split('\n')[0]).toBe('【另一会话 · weekly-prep】');
    expect(card?.text).toContain('这条来自另一个会话');
    expect(card?.opts?.keyboard).toBeDefined();
    ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q-old', i: 0 }), { user: 'U9' }));
    expect(await p).toEqual({ answers: [{ id: 'q-old', selected: ['A'] }] });
  });

  it('当前会话与另一会话各有一张卡片时，点哪张答哪张', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      makeManager('old', 'cur', true),
      createSender(sent),
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    const pOld = askAs(ch, 'old', [q2('q-old')]);
    const pCur = askAs(ch, 'cur', [q2('q-cur')]);
    await sleep(20);
    expect(ch.diagnostics().pending).toBe(2);
    // 点「另一会话」那张卡：当前绑定的是 cur，但按题目 id 应路由到 old
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q-old', i: 1 }), { user: 'U9' }))).toBe(true);
    expect(await pOld).toEqual({ answers: [{ id: 'q-old', selected: ['B'] }] });
    expect(ch.diagnostics().pending).toBe(1);
    // 当前会话那张仍在等答
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q-cur', i: 0 }), { user: 'U9' }))).toBe(true);
    expect(await pCur).toEqual({ answers: [{ id: 'q-cur', selected: ['A'] }] });
  });

  it('用文字作答也能落到另一会话（当前会话没有待答时）', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      makeManager('old', 'cur', true),
      createSender(sent),
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    const p = askAs(ch, 'old', [q2('q-old')]);
    await sleep(20);
    expect(ch.tryAnswer('c2c', 'U9', '2')).toBe(true);
    expect(await p).toEqual({ answers: [{ id: 'q-old', selected: ['B'] }] });
  });

  it('当前会话的卡片不带「另一会话」标注', async () => {
    const sent: SentMessage[] = [];
    const ch = new QuestionChannel(
      makeManager('old', 'cur', false),
      createSender(sent),
      { requireMention: false, askTimeoutMs: 60_000 },
      createLogger(),
    );
    void askAs(ch, 'cur', [q2('q-cur')]);
    await sleep(20);
    expect(sent[0]?.text).not.toContain('另一会话');
  });

  it('桌面端另开的会话（从未绑定过本进程）弹题也带标注', async () => {
    // 2026-11-29 重启后实测漏标：它不在 detached 表里，只是「不是当前绑定那条」
    const sent: SentMessage[] = [];
    const rec = (sessionId: string): QuestionSessionRecordLike => ({
      sessionKey: sessionKey('c2c', 'U9'),
      scope: 'c2c',
      replyTarget: { scope: 'c2c', targetId: 'U9', msgId: 'm' },
      sessionId,
    });
    const manager = {
      findBySessionId: () => undefined,
      getSessionRecord: () => rec('cur'),
      // 绑定的是 cur，但当前没有待答；题目来自 desktop-only
      sessionIdFor: () => 'cur',
      isDetached: () => false,
      projectLabel: async () => 'strategy-assistant',
    };
    const ch = new QuestionChannel(manager, createSender(sent), { requireMention: false, askTimeoutMs: 60_000 }, createLogger());
    const p = askAs(ch, 'desktop-only', [q2('q-desk')]);
    await sleep(20);
    expect(sent[0]?.text.split('\n')[0]).toBe('【另一会话 · strategy-assistant】');
    ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'q-desk', i: 0 }), { user: 'U9' }));
    expect(await p).toEqual({ answers: [{ id: 'q-desk', selected: ['A'] }] });
  });
});
