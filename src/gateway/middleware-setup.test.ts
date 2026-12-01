import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QQBot } from '@tencent-connect/qqbot-nodejs';
import { setupMiddlewares } from './middleware-setup.ts';
import { UserPolicyStore, resetUserPolicyRuntimeState } from '../middleware/user-policy.ts';
import { getHistoryStore, resetHistoryStore } from '../features/history-store.ts';
import { recentGroupMessages, resetGroupMessages } from '../features/group-buffer.ts';
import { configureMemberRoster, listSeenMembers, resetMemberRoster } from '../features/member-roster.ts';
import { configureInboundJournal, resetInboundJournal, inboundJournalPath } from '../features/inbound-journal.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { RawAttachment } from '../types.ts';

const APP = 'app-test';
const GID = 'DDDD0000000000000000000000000001';
const MEMBER = 'EEEE0000000000000000000000000001';
const STRANGER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function makeConfig(
  groups: ImQQBotConfig['access']['groups'] = {},
  overrides: Partial<ImQQBotConfig> = {},
): ImQQBotConfig {
  return {
    appId: APP,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
    preset: 'standard',
    cwd: 'D:/workspace',
    requireMention: true,
    historyLimit: 10,
    textChunkLimit: 4500,
    streaming: true,
    maxQueue: 20,
    processingTimeoutMs: 1000,
    askTimeoutMs: 1000,
    debug: false,
    access: {
      c2cMode: 'open',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
      pairing: false,
      pairingRole: 'member',
      users: {},
      groups,
    },
    media: { enabled: false, maxMB: 200, ttlHours: 24 },
    ...overrides,
  } as ImQQBotConfig;
}

type Chain = Array<(ctx: never, next: () => Promise<void>) => Promise<void>>;

/** 捕获 bot.use 注册的中间件链（不出网、不起网关） */
function buildChain(config: ImQQBotConfig): { chain: Chain; store: UserPolicyStore } {
  const chain: Chain = [];
  const bot = { use: (fn: Chain[number]) => chain.push(fn) } as unknown as QQBot;
  const manager = {} as never;
  const store = new UserPolicyStore(config.access, silentLogger);
  setupMiddlewares(bot, config, manager, silentLogger, store);
  return { chain, store };
}

interface FakeCtx {
  message: Record<string, unknown>;
  state: Record<string, unknown>;
  log: unknown;
  bot: Record<string, unknown>;
  replyTarget: Record<string, unknown>;
  receivedAt: number;
  stopped: boolean;
  stopReason?: string;
  stop(reason?: string): void;
}

function makeCtx(
  partial: Record<string, unknown>,
): FakeCtx {
  let stopped = false;
  const ctx: FakeCtx = {
    message: {
      kind: 'group',
      groupOpenid: GID,
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      messageId: 'm1',
      timestamp: new Date().toISOString(),
      content: 'hello',
      ...partial,
    },
    state: {},
    log: silentLogger,
    // mentionGate 会读 ctx.bot.appId 做 <@appId> 文本兜底识别，缺失会抛错
    bot: { appId: APP, sendText: async () => ({}) },
    replyTarget: { scope: 'group', targetId: GID, msgId: 'm1' },
    receivedAt: Date.now(),
    get stopped() {
      return stopped;
    },
    stop(reason?: string) {
      stopped = true;
      ctx.stopReason = reason;
    },
  };
  return ctx;
}

/**
 * 跑链的前缀（到 @门控为止）：errorHandler / messageFilter / inboundJournal /
 * accessPolicy / memberRoster / userPolicy / historyBuffer / groupHistoryRecorder / mentionGate
 */
async function runPrefix(chain: Chain, ctx: FakeCtx): Promise<void> {
  const prefix = chain.slice(0, 9);
  let i = 0;
  const next = async (): Promise<void> => {
    if (ctx.stopped || i >= prefix.length) return;
    const fn = prefix[i++];
    if (!fn) return;
    await fn(ctx as never, next);
  };
  await next();
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUserPolicyRuntimeState();
  resetGroupMessages();
  // historyBuffer 的 store 是模块级单例，用例之间要清干净
  resetHistoryStore();
  // 名册也落盘：重定向到临时目录，别写用户的 ~/.dsh-qqbot/seen-members.json
  const dir = mkdtempSync(join(tmpdir(), 'chain-'));
  configureMemberRoster(join(dir, 'seen-members.json'));
  // 入站流水同理，别往用户的 ~/.dsh-qqbot/inbound-*.jsonl 里灌测试数据
  configureInboundJournal(join(dir, 'inbound.jsonl'));
});

afterEach(() => {
  resetMemberRoster();
  configureMemberRoster(undefined);
  resetInboundJournal();
});

describe('setupMiddlewares——群策略在链上的位置', () => {
  it('群附件录制排在 @门控之前（未 @ 也能记录）', async () => {
    const { chain } = buildChain(makeConfig());
    expect(chain).toHaveLength(18);

    const ctx = makeCtx({ rawEventType: 'GROUP_MESSAGE_CREATE', content: 'no mention' });
    await runPrefix(chain, ctx);

    // 门控确实跑了（未 @ → stop）
    expect(ctx.state.mention).toMatchObject({ shouldAnswer: false, reason: 'no_mention' });
    expect(ctx.stopped).toBe(true);
    expect(ctx.stopReason).toBe('mention-gate:no_mention');
    // 门控之前的历史缓冲已经记到这一条（附件不会因为没 @ 而丢）
    expect(recentGroupMessages(APP, GID, 10).map((m) => m.messageId)).toEqual(['m1']);
  });
});

describe('群消息未被 @：附件照样进缓冲', () => {
  it('未 @ 的群消息也记录（含附件 url），且不产生状态之外的东西', async () => {
    const { chain } = buildChain(makeConfig());
    const attachments: RawAttachment[] = [
      { content_type: 'image/png', filename: 'chart.png', size: 123, url: 'https://example.invalid/c.png' },
    ];
    const ctx = makeCtx({
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '看这张图',
      messageId: 'm-no-mention',
      attachments,
    });
    await runPrefix(chain, ctx);

    expect(ctx.stopped).toBe(true);
    const buffered = recentGroupMessages(APP, GID, 10);
    expect(buffered).toHaveLength(1);
    expect(buffered[0]).toMatchObject({ messageId: 'm-no-mention', content: '看这张图' });
    expect(buffered[0]?.attachments[0]).toMatchObject({ filename: 'chart.png', url: 'https://example.invalid/c.png' });
  });

  it('缓冲条数跟随群级 historyLimit 覆盖', async () => {
    const config = makeConfig({
      [GID]: {
        label: '',
        memberGate: false,
        unregistered: 'receipt',
        historyLimit: 2,
        users: {},
      },
    });
    const { chain } = buildChain(config);
    for (const id of ['a', 'b', 'c']) {
      await runPrefix(chain, makeCtx({ rawEventType: 'GROUP_MESSAGE_CREATE', messageId: id }));
    }
    const buffered = recentGroupMessages(APP, GID, 10);
    expect(buffered.map((m) => m.messageId)).toEqual(['b', 'c']);
    // 文本历史沿用同一条数（store 层按群裁剪，见 features/history-store.ts）
    expect(getHistoryStore().list(`${APP}:${GID}`, 10)).toHaveLength(2);
  });
});

describe('群内成员门控：@ 之后的放行/回执', () => {
  it('已登记成员 @ → 链走通并挂上群内策略', async () => {
    const config = makeConfig({
      [GID]: {
        label: '内部群',
        memberGate: true,
        unregistered: 'receipt',
        users: { [MEMBER]: { role: 'admin' } },
      },
    });
    const { chain } = buildChain(config);
    const ctx = makeCtx({ senderId: MEMBER });
    await runPrefix(chain, ctx);

    expect(ctx.stopped).toBe(false);
    expect((ctx.message as { qqbotPolicy?: { groupOpenid?: string } }).qqbotPolicy).toMatchObject({
      openid: MEMBER,
      groupOpenid: GID,
    });
  });

  it('未登记成员 @ → 链走通并带出「回执信号」（不建会话由 inbound 保证）', async () => {
    const config = makeConfig({
      [GID]: {
        label: '内部群',
        memberGate: true,
        unregistered: 'receipt',
        users: {},
      },
    });
    const { chain, store } = buildChain(config);
    const ctx = makeCtx({ senderId: STRANGER });
    await runPrefix(chain, ctx);

    expect(ctx.stopped).toBe(false);
    expect((ctx.message as { qqbotPairing?: { scope: string; openid: string } }).qqbotPairing).toMatchObject({
      scope: 'group',
      openid: STRANGER,
      registered: false,
    });
    expect(store.resolveInGroup(GID, STRANGER)).toBeUndefined();
  });

  it('未登记成员 + drop → 链在中间件处终止', async () => {
    const config = makeConfig({
      [GID]: {
        label: '内部群',
        memberGate: true,
        unregistered: 'drop',
        users: {},
      },
    });
    const { chain } = buildChain(config);
    const ctx = makeCtx({ senderId: STRANGER });
    await runPrefix(chain, ctx);

    expect(ctx.stopped).toBe(true);
    expect(ctx.stopReason).toBe('access:unregistered-group');
    // 被丢弃的消息不进缓冲（不给他人的上下文留痕）
    expect(recentGroupMessages(APP, GID, 10)).toEqual([]);
  });

  it('未登记成员但没 @ 本 bot → 不发回执（开了全量权限后不能刷屏），名册照样留痕', async () => {
    const config = makeConfig({
      [GID]: {
        label: '内部群',
        memberGate: true,
        unregistered: 'receipt',
        users: {},
      },
    });
    const { chain } = buildChain(config);
    const ctx = makeCtx({
      senderId: STRANGER,
      senderName: '路人',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '大家好我是新来的',
    });
    await runPrefix(chain, ctx);

    // 没有回执信号 → inbound 不会发「你还不在本群名单里」
    expect((ctx.message as { qqbotPairing?: unknown }).qqbotPairing).toBeUndefined();
    // @ 门控照常拦（不调模型），消息进历史缓冲
    expect(ctx.stopped).toBe(true);
    expect(ctx.stopReason).toBe('mention-gate:no_mention');
    expect(recentGroupMessages(APP, GID, 10)).toHaveLength(1);
    // 但人在名册里，`/users` 列得出来
    const seen = listSeenMembers(APP, GID);
    expect(seen.map((s) => s.openid)).toEqual([STRANGER]);
    expect(seen[0]).toMatchObject({ name: '路人', via: 'sender' });
  });
});

describe('入站流水：每条推送都落一行', () => {
  it('被访问控制挡掉之外、没 @ 的消息也写进 journal（平台到底推了什么以此为准）', async () => {
    const { chain } = buildChain(makeConfig());
    const ctx = makeCtx({
      senderId: STRANGER,
      senderName: '路人',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '没 @ 的一句',
      messageId: 'm-journal',
      mentions: [{ member_openid: 'B'.repeat(32), member_name: '被@的人', is_you: false }],
    });
    await runPrefix(chain, ctx);

    const lines = readFileSync(inboundJournalPath(), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as {
      appId: string;
      ev: string;
      group?: string;
      sender: { openid: string; name?: string };
      text: string;
      mentions: Array<{ openid: string; name?: string }>;
    };
    expect(entry).toMatchObject({
      appId: APP,
      ev: 'GROUP_MESSAGE_CREATE',
      group: GID,
      sender: { openid: STRANGER, name: '路人' },
      text: '没 @ 的一句',
    });
    expect(entry.mentions[0]).toMatchObject({ openid: 'B'.repeat(32), name: '被@的人' });
  });
});
