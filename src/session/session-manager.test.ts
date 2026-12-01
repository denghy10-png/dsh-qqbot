/**
 * SessionManager.getOrCreate 会话 id 迁移/铸造路径的回归用例
 *
 * - E1：resume 失败只在确认「会话不存在」时才首次创建，其余故障 warn 后向上抛
 * - E2：0.5.x 确定性 id 不进入新建路径；同 key 并发 getOrCreate 合并为一次
 * - E3 连带：prefs 损坏导致映射丢失时必须留下可见日志
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from './types.ts';

const env = vi.hoisted(() => ({ home: '' }));

vi.mock('../shared/dirs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/dirs.ts')>();
  return {
    ...actual,
    get PLUGIN_HOME() { return env.home; },
    resolveAgentCwd: (cwd: string | undefined) => cwd || `${env.home}/workspace`,
    // 群工作区根改指临时目录，别往真实仓库里建目录；目录名仍用真实实现
    resolveGroupWorkspaceRoot: (root?: string) => root || `${env.home}/workspace-groups`,
    // groupWorkspaceDir 内部调用的是模块内私有绑定，只 mock 上面那个拦不住它，
    // 会照真实 PLUGIN_ROOT 在仓库里 mkdir，故这里整条替换（目录名仍走真实实现）
    groupWorkspaceDir: (root: string | undefined, groupOpenid: string, label?: string) =>
      join(root || `${env.home}/workspace-groups`, actual.groupWorkspaceDirName(groupOpenid, label)),
  };
});

const { SessionManager, AttachRequiredError } = await import('./session-manager.ts');
const { PrefsStore } = await import('../model/prefs-store.ts');
const { legacyDerivedSessionId } = await import('./session-id.ts');

const APP_ID = 'app1';
const PEER = 'user1';
const GID = 'ABCD0000000000000000000000000000';
const KEY = `qqbot:${APP_ID}:c2c:${PEER}`;
const GROUP_KEY = `qqbot:${APP_ID}:group:${GID}`;
const LEGACY_ID = legacyDerivedSessionId(KEY);
const MINTED = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPLY: ReplyTarget = { scope: 'c2c', targetId: PEER, msgId: 'm1' };

/** agents.resume 对不存在会话的报错 */
const notFound = (id: string): Error =>
  Object.assign(new Error(`session "${id}" not found`), { name: 'SessionPersistenceNotFoundError' });
/** 非「不存在」类失败：日志损坏 / 后端 IO / 同 id 未释放等 */
const corrupt = (id: string): Error => new Error(`EIO: corrupt session log for "${id}"`);

/**
 * 宿主 persistence 替身。
 *
 * 签名对齐宿主 `SessionPersistence.stat`：会话不存在返回 `undefined`（不抛），
 * 存在则返回快照。替身必须跟真实契约一致——此前替身带了宿主根本没有的
 * `load()`，用例全绿但线上直接 TypeError。
 */
function persistenceCtx(stat: (id: string) => Promise<{ header?: { agentPreset?: string } } | undefined>): Context {
  return {
    get: (name: string) => (name === 'sessionPersistence' ? { stat } : undefined),
    on: vi.fn(),
  } as unknown as Context;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: {} as Context,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: vi.fn(async () => {}),
    runMaintenance: vi.fn(async (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal)),
  } as unknown as DshAgent;
}

function fakeHandle(id: string): DshAgentHandle {
  return { agent: fakeAgent(id), dispose: vi.fn(async () => {}) };
}

type ResumeImpl = (options: { resumeSessionId: string }) => Promise<DshAgentHandle>;

function createRegistry(resumeImpl: ResumeImpl) {
  const handles: DshAgentHandle[] = [];
  const registry = {
    get: vi.fn(() => undefined),
    resume: vi.fn(resumeImpl),
    create: vi.fn(async (options: { sessionId: string }) => {
      const handle = fakeHandle(options.sessionId);
      handles.push(handle);
      return handle;
    }),
  };
  return { registry, handles };
}

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

/** 所有日志调用参数拼接（断言某错误是否被记录） */
function allLogText(logger: Logger): string {
  return (['info', 'warn', 'error', 'debug'] as const)
    .flatMap((level) => vi.mocked(logger[level]).mock.calls.flat())
    .map(String)
    .join('\n');
}

const managers: Array<InstanceType<typeof SessionManager>> = [];

/** 无任何宿主服务的 ctx（无 sessionPersistence，存在性无法求证） */
function emptyCtx(): Context {
  return { get: () => undefined, on: vi.fn() } as unknown as Context;
}

/** 默认替身：磁盘上没有任何会话（stat 一律 undefined） */
function absentCtx(): Context {
  return persistenceCtx(async () => undefined);
}

/** 替身：指定 id 的会话在盘上 */
function onDiskCtx(...ids: string[]): Context {
  return persistenceCtx(async (id) => (ids.includes(id) ? { header: {} } : undefined));
}

function createManagerWithCtx(
  registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>,
  ctx: Context,
  logger: Logger = createLogger(),
) {
  const config = ConfigSchema({
    appId: APP_ID,
    appSecret: 'secret',
    provider: 'p',
    model: 'm',
    cwd: join(env.home, 'workspace'),
    sessionIdleTimeout: 0,
  } as ImQQBotConfig);
  const manager = new SessionManager(ctx, registry as DshAgentRegistry, config, logger);
  managers.push(manager);
  return manager;
}

function createManager(registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>, logger: Logger = createLogger()) {
  return createManagerWithCtx(registry, absentCtx(), logger);
}

/** 模拟重启后读盘：prefs 中记录的 sessionId */
function persistedId(): string | undefined {
  return new PrefsStore().getSessionId(KEY);
}

function createdIds(registry: { create: { mock: { calls: Array<[{ sessionId: string }]> } } }): string[] {
  return registry.create.mock.calls.map(([options]) => String(options.sessionId));
}

beforeEach(() => {
  env.home = mkdtempSync(join(tmpdir(), 'im-qqbot-session-'));
  mkdirSync(join(env.home, 'workspace'), { recursive: true });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  rmSync(env.home, { recursive: true, force: true });
});

describe('getOrCreate — 对照组（迁移主路径行为正确）', () => {
  it('全新用户：legacy 不存在 → 铸造 session- 前缀 id 创建并落盘', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });

    // allowCreate：首次私聊默认要先去 /attach 挑会话，这里显式放开以测「创建」路径本身
    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: LEGACY_ID }));
    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(persistedId()).toBe(record.sessionId);
  });

  it('0.5.x 老用户：legacy 会话 resume 成功 → 沿用并落盘，不创建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe(LEGACY_ID);
    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBe(LEGACY_ID);
  });

  it('prefs 已记录：resume 该 id 成功 → 不再探测 legacy', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe('session-current');
    expect(registry.resume).toHaveBeenCalledTimes(1);
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('session 当初的 preset 锁定：优先 header.agentPreset，而非当前 effective preset', async () => {
    const prefs = new PrefsStore();
    prefs.setSessionId(KEY, 'session-current');
    prefs.setPreset(KEY, 'current-preset'); // 当前 effective 已被 /preset 换过
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const presets = {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'default' })),
      mount: vi.fn(async () => {}),
      list: vi.fn(async () => []),
    };
    const ctx = {
      get: (name: string) => {
        if (name === 'sessionPersistence') {
          return { stat: async (id: string) => (id === 'session-current' ? { header: { agentPreset: 'locked-preset' } } : undefined) };
        }
        return name === 'agentPresets' ? presets : undefined;
      },
      on: vi.fn(),
    } as unknown as Context;

    const record = await createManagerWithCtx(registry, ctx).getOrCreate('c2c', PEER, PEER, REPLY);

    // 此前 header 读取一直失败（调用了宿主没有的 load），preset 锁定语义实际失效
    expect(presets.resolve).toHaveBeenCalledWith('locked-preset');
    expect(record.agentPreset).toBe('locked-preset');
  });
});

describe('getOrCreate — E1 resume 失败按会话是否存在分流', () => {
  it('E1-1 会话在盘上但 resume 失败 → 不创建，错误记录后向上抛', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    const logger = createLogger();
    // 宿主自身（agent-loop restoreOrCreateConfigured）只在确认磁盘不存在时才 create
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'), logger);

    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY)).rejects.toThrow(/EIO/);

    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBe('session-current'); // 映射不被改写，故障恢复后仍指向原会话
    expect(allLogText(logger)).toContain('EIO');
  });

  it('E1-2 0.5.x 老会话在盘上但 resume 遇瞬时错误 → 不弃用，故障恢复后仍能恢复', async () => {
    const first = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });

    await expect(
      createManagerWithCtx(first.registry, onDiskCtx(LEGACY_ID)).getOrCreate('c2c', PEER, PEER, REPLY),
    ).rejects.toThrow(/EIO/);
    expect(first.registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBeUndefined();

    // 重启：瞬时故障已恢复，legacy 会话正常 resume
    const second = createRegistry(async ({ resumeSessionId }) => {
      if (resumeSessionId === LEGACY_ID) return fakeHandle(resumeSessionId);
      throw notFound(resumeSessionId);
    });
    const record = await createManager(second.registry).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toBe(LEGACY_ID); // 老会话历史仍可恢复
    expect(persistedId()).toBe(LEGACY_ID);
  });

  it('E1-3 存在性求证本身失败（持久化后端故障）→ 按存在处理，不重建', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const logger = createLogger();
    const flaky = persistenceCtx(async () => { throw new Error('EIO: persistence backend unavailable'); });

    await expect(
      createManagerWithCtx(registry, flaky, logger).getOrCreate('c2c', PEER, PEER, REPLY),
    ).rejects.toThrow(/not found/); // 向上抛原 resume 错误，而非求证错误
    expect(registry.create).not.toHaveBeenCalled();
    expect(allLogText(logger)).toContain('existence unknown');
  });

  it('E1-4 确认磁盘无此会话 → 即使 resume 报的是 IO 错误也允许首次创建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });

    const record = await createManager(registry).getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });

  it('E1-5 宿主无 sessionPersistence.stat → 无求证手段，按 resume 结果创建并留痕', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const logger = createLogger();

    const record = await createManagerWithCtx(registry, emptyCtx(), logger).getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(allLogText(logger)).toContain('host lacks sessionPersistence.stat');
  });

  it('E1-6 宿主 persistence 形态不含 stat → 不卡住全新会话的创建', async () => {
    // 回归：此前按不存在的 load() 求证，TypeError 被当成「后端故障」→ 拒绝创建，
    // 全新用户的第一条消息直接收到「处理消息时出现异常」
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const legacyShape = {
      get: (name: string) => (name === 'sessionPersistence' ? { open: async () => ({}) } : undefined),
      on: vi.fn(),
    } as unknown as Context;

    const record = await createManagerWithCtx(registry, legacyShape).getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });
});

describe('getOrCreate — E2 确定性 id 不进入新建路径', () => {
  it('E2-1 resume(legacy) 期间 /new 写入新 id → 采用 prefs 最新 id 新建，内存与 prefs 一致', async () => {
    const pending = deferred<DshAgentHandle>();
    const { registry } = createRegistry(() => pending.promise);
    const manager = createManager(registry);

    const creating = manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });
    await vi.waitFor(() => expect(registry.resume).toHaveBeenCalled());
    await manager.remove('c2c', PEER); // /new：同步把 prefs 写为新铸 id
    pending.reject(notFound(LEGACY_ID));
    const record = await creating;

    expect(record.sessionId).toMatch(MINTED);
    expect(record.sessionId).not.toBe(LEGACY_ID);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(persistedId()).toBe(record.sessionId); // 重启后仍是同一会话
  });

  it('E2-2 /compact 拉起与普通消息并发 getOrCreate → singleflight 合并为一次 resume/create，无 agent 泄漏', async () => {
    const resumes: Array<Deferred<DshAgentHandle>> = [];
    const { registry, handles } = createRegistry(() => {
      const d = deferred<DshAgentHandle>();
      resumes.push(d);
      return d.promise;
    });
    const manager = createManager(registry);

    // /compact 走 slashCommand（在 concurrencyGuard 之前），与普通消息不串行。
    // 由消息侧发起（它带 allowCreate，首次私聊才会真的建会话）；/compact 加入同一次 singleflight。
    const messaging = manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });
    await vi.waitFor(() => expect(registry.resume).toHaveBeenCalled());
    const compacting = manager.compact('c2c', PEER, { senderId: PEER, replyTarget: REPLY });
    await vi.waitFor(() => expect(resumes).toHaveLength(1));
    for (const d of resumes) d.reject(notFound(LEGACY_ID));
    const [, record] = await Promise.all([compacting, messaging]);

    expect(resumes).toHaveLength(1);
    expect(createdIds(registry)).toEqual([record.sessionId]);
    expect(record.sessionId).toMatch(MINTED);
    expect(handles).toHaveLength(1); // 不再产生无人回收的多余 agent
    expect(manager.getSessionRecord('c2c', PEER)?.handle).toBe(handles[0]);
  });

  it('E2-3 singleflight 失败时两个调用方都收到同一错误，且不残留在途记录', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw corrupt(resumeSessionId); });
    // 会话在盘上 → resume 失败不重建，整次调用以失败告终
    const manager = createManagerWithCtx(registry, onDiskCtx('session-current'));

    const first = manager.getOrCreate('c2c', PEER, PEER, REPLY);
    const second = manager.getOrCreate('c2c', PEER, PEER, REPLY);

    await expect(first).rejects.toThrow(/EIO/);
    await expect(second).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(1);

    // 在途记录已清理：下一次调用重新发起 resume
    await expect(manager.getOrCreate('c2c', PEER, PEER, REPLY)).rejects.toThrow(/EIO/);
    expect(registry.resume).toHaveBeenCalledTimes(2);
  });
});

describe('getOrCreate — E3 连带（prefs 损坏导致映射丢失）', () => {
  it('E3-4 prefs 文件损坏 → 回落 legacy 探测，且映射丢失留下可见日志', async () => {
    writeFileSync(join(env.home, 'model-prefs.json'), `{"overrides":{},"sessionIds":{"${KEY}":"session-cur`, 'utf8');
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const logger = createLogger();

    const record = await createManager(registry, logger).getOrCreate('c2c', PEER, PEER, REPLY);

    expect(registry.resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: LEGACY_ID }));
    expect(record.sessionId).toBe(LEGACY_ID);
    expect(allLogText(logger)).toMatch(/model-prefs\.json/); // 不再静默
  });
});

describe('getOrCreate — E4 首次私聊先接管，不铸孤儿会话', () => {
  it('未绑定会话的私聊 → 抛 AttachRequiredError，且不创建、不落 prefs', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);

    const error = await manager.getOrCreate('c2c', PEER, PEER, REPLY).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AttachRequiredError);
    expect(error).toMatchObject({ code: 'ATTACH_REQUIRED', scope: 'c2c', peerId: PEER });
    expect(registry.create).not.toHaveBeenCalled();
    expect(persistedId()).toBeUndefined();
  });

  it('群聊不受影响：没有绑定关系时仍自动新建', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);
    const groupReply: ReplyTarget = { scope: 'group', targetId: 'g1', msgId: 'm1' };

    const record = await manager.getOrCreate('group', 'g1', PEER, groupReply);

    expect(record.sessionId).toMatch(MINTED);
    expect(createdIds(registry)).toEqual([record.sessionId]);
  });

  it('未绑定时 /compact 回报「无活跃会话」，不把 AttachRequiredError 抛给命令层', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createManager(registry);

    const outcome = await manager.compact('c2c', PEER, { senderId: PEER, replyTarget: REPLY });

    expect(outcome).toEqual({ ok: false, reason: 'no-session' });
    expect(registry.create).not.toHaveBeenCalled();
  });

  it('/new 之后新建的会话继承原会话的项目目录（不再落到插件 workspace）', async () => {
    new PrefsStore().setSessionId(KEY, 'session-current');
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      if (resumeSessionId === 'session-current') return fakeHandle(resumeSessionId);
      throw notFound(resumeSessionId);
    });
    const ctx = {
      get: (name: string) =>
        name === 'sessionPersistence'
          ? { stat: async (id: string) => (id === 'session-current' ? { header: { cwd: 'D:/work/alpha' } } : undefined) }
          : undefined,
      on: vi.fn(),
    } as unknown as Context;
    const manager = createManagerWithCtx(registry, ctx);
    const created: Array<Record<string, unknown>> = [];
    registry.create.mockImplementation(async (options: { sessionId: string; meta?: Record<string, unknown> }) => {
      created.push(options.meta ?? {});
      return fakeHandle(options.sessionId);
    });

    await manager.getOrCreate('c2c', PEER, PEER, REPLY); // 打开已有会话
    await manager.newSession('c2c', PEER); // /new：只换上下文

    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY);

    expect(record.sessionId).toMatch(MINTED);
    expect(created).toHaveLength(1);
    expect(created[0]?.cwd).toBe('D:/work/alpha'); // 继承项目目录，而不是 env.home/workspace
  });
});

describe('群会话工作区（不落 C 盘）', () => {
  /** 群工作区根指到临时目录，避免测试往真实仓库里建目录 */
  function createGroupManager(
    registry: Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>,
    ctx: Context = absentCtx(),
    accessGroups: Record<string, unknown> = {},
  ) {
    const config = ConfigSchema({
      appId: APP_ID,
      appSecret: 'secret',
      provider: 'p',
      model: 'm',
      cwd: join(env.home, 'workspace'),
      groupWorkspaceRoot: join(env.home, 'groups'),
      access: { groups: accessGroups },
      sessionIdleTimeout: 0,
    } as ImQQBotConfig);
    const manager = new SessionManager(ctx, registry as DshAgentRegistry, config, createLogger());
    managers.push(manager);
    return manager;
  }

  /** 记录 registry.create 收到的 meta */
  function captureCreate(registry: { create: { mockImplementation: (fn: unknown) => unknown } }) {
    const created: Array<Record<string, unknown>> = [];
    (registry.create as unknown as { mockImplementation: (fn: (o: { sessionId: string; meta?: Record<string, unknown> }) => Promise<unknown>) => void })
      .mockImplementation(async (options) => {
        created.push(options.meta ?? {});
        return fakeHandle(options.sessionId);
      });
    return created;
  }

  const GROUP_REPLY = (msgId: string): ReplyTarget => ({ scope: 'group', targetId: GID, msgId });

  it('群聊新建会话落在群专属目录，不是 env.home/workspace（C 盘）', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createGroupManager(registry);
    const created = captureCreate(registry);

    await manager.getOrCreate('group', GID, PEER, GROUP_REPLY('m1'));

    expect(created[0]?.cwd).toBe(join(env.home, 'groups', `group-${GID.slice(0, 8)}`));
    expect(created[0]?.cwd).not.toBe(join(env.home, 'workspace'));
  });

  it('群名（access.groups.label）参与目录名', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => { throw notFound(resumeSessionId); });
    const manager = createGroupManager(registry, absentCtx(), { [GID]: { label: '测试群', users: {} } });
    const created = captureCreate(registry);

    await manager.getOrCreate('group', GID, PEER, GROUP_REPLY('m1'));

    expect(created[0]?.cwd).toBe(join(env.home, 'groups', `测试群-${GID.slice(0, 8)}`));
  });

  it('群聊 /new 不继承旧 cwd（老会话在 C 盘时也能搬进群专属目录）', async () => {
    new PrefsStore().setSessionId(GROUP_KEY, 'session-old');
    const { registry } = createRegistry(async ({ resumeSessionId }) => {
      if (resumeSessionId === 'session-old') return fakeHandle(resumeSessionId);
      throw notFound(resumeSessionId);
    });
    const ctx = {
      get: (name: string) =>
        name === 'sessionPersistence'
          ? { stat: async (id: string) => (id === 'session-old' ? { header: { cwd: join(env.home, 'workspace') } } : undefined) }
          : undefined,
      on: vi.fn(),
    } as unknown as Context;
    const manager = createGroupManager(registry, ctx);
    const created = captureCreate(registry);

    await manager.getOrCreate('group', GID, PEER, GROUP_REPLY('m1')); // 打开旧的（C 盘）
    await manager.newSession('group', GID); // /new
    await manager.getOrCreate('group', GID, PEER, GROUP_REPLY('m2'));

    expect(created).toHaveLength(1);
    expect(created[0]?.cwd).toBe(join(env.home, 'groups', `group-${GID.slice(0, 8)}`));
  });
});

// ── /attach 换绑：只换绑，不杀旧会话（2026-11-29 用户口径） ──
// 旧行为是 sessions.delete + agent.cancel + handle.dispose：切走后旧会话当场断掉、
// 出站再也找不到它的记录，而心跳定时器不归那张表管、继续每 2 分钟推一条。
describe('attach — 换绑不杀旧会话', () => {
  function attachRegistry(ids: string[]) {
    return {
      get: vi.fn(() => undefined),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
        if (!ids.includes(resumeSessionId)) throw notFound(resumeSessionId);
        return fakeHandle(resumeSessionId);
      }),
      create: vi.fn(async (o: { sessionId: string }) => fakeHandle(o.sessionId)),
    } as unknown as Pick<DshAgentRegistry, 'get' | 'resume' | 'create'>;
  }

  function heartbeatSpy() {
    return {
      snapshot: () => ({ active: 0, counts: {} }),
      stop: vi.fn(),
      degrade: vi.fn(),
      restore: vi.fn(),
    };
  }

  it('切到另一会话：旧记录留着、可反查、心跳降频而非停掉', async () => {
    const oldId = 'session-old';
    const newId = 'session-new';
    const manager = createManagerWithCtx(attachRegistry([oldId, newId]), onDiskCtx(oldId, newId));
    const hb = heartbeatSpy();
    manager.heartbeat = hb;

    expect((await manager.attach('c2c', PEER, oldId, PEER, REPLY)).ok).toBe(true);
    const old = manager.getSessionRecord('c2c', PEER)!;
    expect(old.sessionId).toBe(oldId);

    expect((await manager.attach('c2c', PEER, newId, PEER, REPLY)).ok).toBe(true);

    // 旧会话没被杀：回合继续跑、句柄没释放
    expect(old.agent.cancel).not.toHaveBeenCalled();
    expect(old.handle.dispose).not.toHaveBeenCalled();
    // 出站投递要靠 findBySessionId 找到它（否则回复静默丢弃）
    expect(manager.findBySessionId(oldId)).toBe(old);
    expect(manager.isDetached(oldId)).toBe(true);
    // 心跳降频，不是 stop
    expect(hb.degrade).toHaveBeenCalledWith(oldId);
    expect(hb.stop).not.toHaveBeenCalledWith(oldId);
    // 新绑定就位，且它不是「另一会话」
    expect(manager.getSessionRecord('c2c', PEER)?.sessionId).toBe(newId);
    expect(manager.isDetached(newId)).toBe(false);
  });

  it('再 attach 回原会话：恢复常规心跳，标注撤掉', async () => {
    const a = 'session-a';
    const b = 'session-b';
    const manager = createManagerWithCtx(attachRegistry([a, b]), onDiskCtx(a, b));
    const hb = heartbeatSpy();
    manager.heartbeat = hb;

    await manager.attach('c2c', PEER, a, PEER, REPLY);
    await manager.attach('c2c', PEER, b, PEER, REPLY);
    expect(manager.isDetached(a)).toBe(true);

    expect((await manager.attach('c2c', PEER, a, PEER, REPLY)).ok).toBe(true);
    expect(manager.isDetached(a)).toBe(false);
    expect(hb.restore).toHaveBeenCalledWith(a);
    expect(manager.getSessionRecord('c2c', PEER)?.sessionId).toBe(a);
  });

  it('/new 仍是「换新会话」，旧会话照常被换下（不误当 attach）', async () => {
    const a = 'session-a';
    const registry = attachRegistry([a]);
    const manager = createManagerWithCtx(registry, onDiskCtx(a));
    const hb = heartbeatSpy();
    manager.heartbeat = hb;
    await manager.attach('c2c', PEER, a, PEER, REPLY);
    const old = manager.getSessionRecord('c2c', PEER)!;

    await manager.newSession('c2c', PEER);
    // /new 的语义是「换一条会话」：旧记录照旧被取消并释放（与 attach 不同）
    expect(old.agent.cancel).toHaveBeenCalled();
    expect(manager.findBySessionId(a)).toBeUndefined();
  });
});

describe('出口跟入口：armQqTurn / beginTurn（2026-11-30）', () => {
  it('无票的回合不回推；QQ 来信买票后下一回合回推，票用完即作废', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    // 桌面里打的一句话：没有任何 QQ 入站，turn/start 时无票
    expect(manager.beginTurn(record.sessionId)).toBe(false);
    expect(record.echoToQQ).toBe(false);

    // 手机上发一句：发票，但不动当前回合的归属（那一轮可能是桌面发起的还没跑完）
    manager.armQqTurn(record.sessionId);
    expect(record.qqTurnArmed).toBe(1);
    expect(record.echoToQQ).toBe(false);

    // 排到的那一轮开跑：消费掉票，回推
    expect(manager.beginTurn(record.sessionId)).toBe(true);
    expect(record.qqTurnArmed).toBe(0);

    // 再下一轮又是桌面回合
    expect(manager.beginTurn(record.sessionId)).toBe(false);

    await manager.disposeAll();
  });

  it('连发两条 QQ 消息 = 两张票，两个回合各自回推', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    manager.armQqTurn(record.sessionId);
    manager.armQqTurn(record.sessionId);
    expect(manager.beginTurn(record.sessionId)).toBe(true);
    expect(manager.beginTurn(record.sessionId)).toBe(true);
    expect(manager.beginTurn(record.sessionId)).toBe(false);

    await manager.disposeAll();
  });

  it('未托管的会话（找不到记录）按旧行为回推，不改行为', () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);

    expect(manager.beginTurn('session-not-managed')).toBe(true);
    expect(() => manager.armQqTurn('session-not-managed')).not.toThrow();
  });

  it('回合跑到一半才绑上 QQ：正在跑的那一轮钉成不回推，票留给下一轮', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    // 模拟「桌面回合正在跑」时 QQ 来信：记录上是没有归属的（那一轮的 turn/start 没收到）
    record.echoToQQ = undefined;
    (record.agent as unknown as { status: string }).status = 'running';

    manager.armQqTurn(record.sessionId);
    expect(record.echoToQQ).toBe(false); // 正在跑的那一轮不许被推到手机上
    expect(record.qqTurnArmed).toBe(1);

    // 那一轮结束后新回合开跑：票被消费，答案回推
    (record.agent as unknown as { status: string }).status = 'idle';
    expect(manager.beginTurn(record.sessionId)).toBe(true);

    await manager.disposeAll();
  });
});

describe('turnEchoOf：记录被回收后仍能判这一回合的出口（2026-11-30）', () => {
  it('QQ 回合 → true；桌面回合 → false', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    manager.armQqTurn(record.sessionId);
    manager.beginTurn(record.sessionId);
    expect(manager.turnEchoOf(record.sessionId)).toBe(true);

    manager.beginTurn(record.sessionId);
    expect(manager.turnEchoOf(record.sessionId)).toBe(false);

    await manager.disposeAll();
  });

  it('没有记录的桌面回合显式记 false（防止持久绑定把提问兜到手机上）', () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);

    // 旧语义：未托管会话仍返回 true（出站没有目标，不会真的推）
    expect(manager.beginTurn('session-orphan')).toBe(true);
    // 但归属表必须是 false —— 提问/审批据此判「不是 QQ 回合」
    expect(manager.turnEchoOf('session-orphan')).toBe(false);
  });

  it('记录被回收后仍读得到上一回合的归属（QQ 回合跑到一半被回收 → 提问仍发 QQ）', async () => {
    const { registry } = createRegistry(async ({ resumeSessionId }) => fakeHandle(resumeSessionId));
    const manager = createManager(registry);
    const record = await manager.getOrCreate('c2c', PEER, PEER, REPLY, { allowCreate: true });

    manager.armQqTurn(record.sessionId);
    manager.beginTurn(record.sessionId);
    expect(manager.turnEchoOf(record.sessionId)).toBe(true);

    // 模拟 IdleEvictor 回收：它做的事就是 `sessions.delete(key)`（归属表不跟着删）
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.delete(record.sessionKey);
    expect(manager.findBySessionId(record.sessionId)).toBeUndefined();
    expect(manager.turnEchoOf(record.sessionId)).toBe(true);
  });
});
