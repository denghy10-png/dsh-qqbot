import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  UserPolicyStore,
  isProjectAllowed,
  maskOpenid,
  normalizeProjectPath,
  resetUserPolicyRuntimeState,
  userPolicyMiddleware,
} from './user-policy.ts';
import type { AccessControlConfig } from '../config.ts';

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

let dir: string;
let filePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'user-policy-'));
  filePath = join(dir, 'users.json');
  vi.clearAllMocks();
  resetUserPolicyRuntimeState();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function access(overrides: Partial<AccessControlConfig> = {}): AccessControlConfig {
  return { c2cMode: 'allowlist', c2cAllow: [], pairing: false, ...overrides } as AccessControlConfig;
}

describe('isProjectAllowed — 目录包含语义', () => {
  it('null 表示不限', () => {
    expect(isProjectAllowed(null, 'D:/any/where')).toBe(true);
  });

  it('命中自身与子目录，不命中同前缀的兄弟目录', () => {
    const roots = [normalizeProjectPath('D:/work/proj')];
    expect(isProjectAllowed(roots, 'D:/work/proj')).toBe(true);
    expect(isProjectAllowed(roots, 'D:/work/proj/sub/deep')).toBe(true);
    // 「proj2」不能被「proj」前缀误判为子目录
    expect(isProjectAllowed(roots, 'D:/work/proj2')).toBe(false);
    expect(isProjectAllowed(roots, 'D:/work/other')).toBe(false);
  });

  it('空 cwd 一律拒绝（无从判断就 fail-closed）', () => {
    expect(isProjectAllowed([normalizeProjectPath('D:/p')], '')).toBe(false);
  });
});

describe('maskOpenid', () => {
  it('只留前 8 位', () => {
    expect(maskOpenid('AAAA0000000000000000000000000001')).toBe('AAAA0000…');
    expect(maskOpenid('short')).toBe('short');
  });
});

describe('UserPolicyStore.resolve — 优先级', () => {
  it('配置声明优先于 everything', () => {
    writeFileSync(filePath, JSON.stringify({ users: { u1: { role: 'member' } } }), 'utf8');
    const store = new UserPolicyStore(
      access({ users: { u1: { role: 'admin', commands: 'all', projects: ['D:/a'], preset: 'ptc' } } }),
      silentLogger,
      filePath,
    );
    const policy = store.resolve('u1');
    expect(policy).toMatchObject({ role: 'admin', allCommands: true, preset: 'ptc', source: 'config' });
    expect(policy?.projectsRaw).toEqual(['D:/a']);
  });

  it('配对登记次之，默认 role=member、只读命令', () => {
    writeFileSync(filePath, JSON.stringify({ users: { u2: { role: 'member', pairedAt: '2026-01-01' } } }), 'utf8');
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    expect(store.resolve('u2')).toMatchObject({ role: 'member', allCommands: false, source: 'registered' });
  });

  it('白名单兜底按全权处理（迁移兼容）', () => {
    const store = new UserPolicyStore(access({ c2cAllow: ['u3'] }), silentLogger, filePath);
    expect(store.resolve('u3')).toMatchObject({ role: 'admin', allCommands: true, source: 'allowlist' });
  });

  it('三处都没有 → undefined（未登记）', () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    expect(store.resolve('stranger')).toBeUndefined();
  });

  it('projects 为空数组表示不限（null），非空则归一化', () => {
    const store = new UserPolicyStore(
      access({ users: { u1: { role: 'member' }, u2: { role: 'member', projects: ['D:/p'] } } }),
      silentLogger,
      filePath,
    );
    expect(store.resolve('u1')?.projects).toBeNull();
    expect(store.resolve('u2')?.projects).toEqual([normalizeProjectPath('D:/p')]);
  });
});

describe('UserPolicyStore——命令与项目权限', () => {
  it('member 只能跑非管理员命令，commands: all 例外', () => {
    const store = new UserPolicyStore(
      access({
        users: {
          m: { role: 'member' },
          mAll: { role: 'member', commands: 'all' },
          a: { role: 'admin' },
        },
      }),
      silentLogger,
      filePath,
    );
    expect(store.canRun('m', false).ok).toBe(true);
    expect(store.canRun('m', true).ok).toBe(false);
    expect(store.canRun('mAll', true).ok).toBe(true);
    expect(store.canRun('a', true).ok).toBe(true);
    expect(store.canRun('nobody', false).ok).toBe(false);
  });

  it('projectAllowed 走该号 projects', () => {
    const store = new UserPolicyStore(
      access({ users: { u: { role: 'member', projects: ['D:/work'] } } }),
      silentLogger,
      filePath,
    );
    expect(store.projectAllowed('u', 'D:/work/alpha')).toBe(true);
    expect(store.projectAllowed('u', 'D:/other')).toBe(false);
    expect(store.projectAllowed('unregistered', 'D:/work')).toBe(false);
  });
});

describe('UserPolicyStore——登记与改角色', () => {
  it('register 幂等：重复登记不改已有角色', () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    const first = store.register('u9', 'admin');
    expect(first.role).toBe('admin');
    const second = store.register('u9', 'member');
    expect(second.role).toBe('admin');
  });

  it('register 落盘到 users.json，可被新实例读回', () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    store.register('u9', 'member');
    const reloaded = new UserPolicyStore(access(), silentLogger, filePath);
    expect(reloaded.resolve('u9')).toMatchObject({ role: 'member', source: 'registered' });
  });

  it('setRole 改已登记号生效；配置里显式声明的号拒绝被改', () => {
    const store = new UserPolicyStore(
      access({ users: { fixed: { role: 'admin' } } }),
      silentLogger,
      filePath,
    );
    store.register('u9', 'member');
    expect(store.setRole('u9', 'admin')?.role).toBe('admin');
    expect(store.setRole('fixed', 'member')).toBeUndefined();
    expect(store.resolve('fixed')?.role).toBe('admin');
  });

  it('写盘保留其他写者写入的条目（写前合并）', () => {
    writeFileSync(filePath, JSON.stringify({ users: { other: { role: 'member' } } }), 'utf8');
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    store.register('mine', 'admin');
    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as { users: Record<string, { role?: string }> };
    expect(Object.keys(disk.users).sort()).toEqual(['mine', 'other']);
    expect(disk.users.mine?.role).toBe('admin');
  });

  it('users.json 损坏时按空名单处理并告警', () => {
    writeFileSync(filePath, '{ not json', 'utf8');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const store = new UserPolicyStore(access(), logger, filePath);
    expect(store.resolve('anyone')).toBeUndefined();
  });

  it('list 合并配置 + 登记 + 白名单三源并去重', () => {
    writeFileSync(filePath, JSON.stringify({ users: { reg: { role: 'member' } } }), 'utf8');
    const store = new UserPolicyStore(
      access({ users: { cfg: { role: 'admin' } }, c2cAllow: ['cfg', 'legacy'] }),
      silentLogger,
      filePath,
    );
    expect(store.list().map((p) => p.openid).sort()).toEqual(['cfg', 'legacy', 'reg']);
  });
});

describe('userPolicyMiddleware——C2C 准入', () => {
  function ctx(senderId: string, kind = 'c2c'): { message: Record<string, unknown>; stop: ReturnType<typeof vi.fn> } {
    return { message: { senderId, kind }, stop: vi.fn() };
  }

  it('群聊走群分支：未声明的群按旧行为放行、不阻断', async () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    const next = vi.fn(async () => {});
    const c = ctx('g1', 'group');
    await userPolicyMiddleware(store, access(), silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    expect(c.stop).not.toHaveBeenCalled();
  });

  it('c2cMode=disabled 直接阻断', async () => {
    const cfg = access({ c2cMode: 'disabled' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const next = vi.fn(async () => {});
    const c = ctx('u1');
    await userPolicyMiddleware(store, cfg, silentLogger)(c, next);
    expect(next).not.toHaveBeenCalled();
    expect(c.stop).toHaveBeenCalledWith('access:c2c-disabled');
  });

  it('allowlist + 已登记 → 放行并附策略', async () => {
    const store = new UserPolicyStore(access({ users: { u1: { role: 'admin' } } }), silentLogger, filePath);
    const next = vi.fn(async () => {});
    const c = ctx('u1');
    await userPolicyMiddleware(store, access(), silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    expect((c.message as { qqbotPolicy?: { role: string } }).qqbotPolicy?.role).toBe('admin');
  });

  it('allowlist + 未登记 + pairing 开 → 登记并打标（不阻断）', async () => {
    const cfg = access({ pairing: true, pairingRole: 'member' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const next = vi.fn(async () => {});
    const c = ctx('newbie');
    await userPolicyMiddleware(store, cfg, silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    const paired = (c.message as { qqbotPairing?: { role: string; openid: string } }).qqbotPairing;
    expect(paired).toMatchObject({ role: 'member', openid: 'newbie' });
    expect(store.resolve('newbie')).toBeDefined();
  });

  it('allowlist + 未登记 + pairing 关 → 丢弃并留一条 warn（可排查）', async () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const next = vi.fn(async () => {});
    const c = ctx('AAAA0000000000000000000000000001');
    await userPolicyMiddleware(store, access(), logger)(c, next);
    expect(next).not.toHaveBeenCalled();
    expect(c.stop).toHaveBeenCalledWith('access:unregistered-c2c');
    const warn = (logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn;
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain('AAAA0000…');
  });

  it('未登记号只告警一次（不刷日志）', async () => {
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const mw = userPolicyMiddleware(store, access(), logger);
    await mw(ctx('repeat-1'), vi.fn(async () => {}));
    await mw(ctx('repeat-1'), vi.fn(async () => {}));
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledOnce();
  });

  it('c2cMode=open → 一律放行，已登记号附策略', async () => {
    const cfg = access({ c2cMode: 'open', users: { u1: { role: 'member' } } });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const next = vi.fn(async () => {});
    const c = ctx('stranger');
    await userPolicyMiddleware(store, cfg, silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    expect(c.stop).not.toHaveBeenCalled();
    expect((c.message as { qqbotPolicy?: unknown }).qqbotPolicy).toBeUndefined();
  });
});

// ══════════════════════════════════════════════════════════════
// 群聊：一群一议 + 群里一用户一议
// ══════════════════════════════════════════════════════════════

const GID = 'DDDD0000000000000000000000000001';
const MEMBER = 'EEEE0000000000000000000000000001';
const STRANGER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
/** 本 bot 的 appId：正文兜底识别 `<@!appId>` 要用（挂在 ctx.bot.appId 上） */
const APP = 'app-test';
const OTHER = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function groupAccess(
  decl: Partial<import('../config.ts').GroupPolicyConfig> = {},
  overrides: Partial<AccessControlConfig> = {},
): AccessControlConfig {
  return access({
    groups: {
      [GID]: {
        label: '内部群',
        memberGate: true,
        unregistered: 'receipt',
        users: {},
        ...decl,
      },
    },
    ...overrides,
  });
}

/**
 * 群消息 ctx。默认按「@ 了本 bot」构造（`GROUP_AT_MESSAGE_CREATE`）——
 * 回执只在真被 @ 时才发（见 `shared/mention-detect.ts`），没 @ 的用例自己覆盖 rawEventType。
 */
function groupCtx(senderId: string, groupOpenid = GID) {
  return {
    message: {
      senderId,
      kind: 'group',
      groupOpenid,
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    } as Record<string, unknown>,
    bot: { appId: APP },
    stop: vi.fn(),
  };
}

type GroupMsg = {
  qqbotPolicy?: { openid: string; role: string; groupOpenid?: string };
  qqbotPairing?: {
    scope: string;
    openid: string;
    role: string;
    registered: boolean;
    groupOpenid?: string;
    groupLabel?: string;
  };
};

describe('UserPolicyStore——群内策略解析', () => {
  it('本机登记过的号在群里沿用私聊侧的角色与命令档位', () => {
    const store = new UserPolicyStore(
      groupAccess(
        { users: { [MEMBER]: { role: 'admin', label: '副号', commands: 'all', projects: [], preset: 'ptc' } } },
        { users: { [MEMBER]: { role: 'admin', commands: 'all' } } },
      ),
      silentLogger,
      filePath,
    );
    const p = store.resolveInGroup(GID, MEMBER);
    expect(p).toMatchObject({
      openid: MEMBER, role: 'admin', allCommands: true, commandsBlocked: false,
      source: 'config', groupOpenid: GID, preset: 'ptc',
    });
  });

  it('群条目里写 commands: all 也不授予命令权限（本机没登记过这个号）', () => {
    const store = new UserPolicyStore(
      groupAccess({ users: { [MEMBER]: { role: 'admin', commands: 'all' } } }),
      silentLogger,
      filePath,
    );
    const p = store.resolveInGroup(GID, MEMBER);
    // role 只用于展示，命令判定看 adminCommands / commandsBlocked
    expect(p).toMatchObject({ role: 'admin', allCommands: false, adminCommands: false, commandsBlocked: true });
    expect(store.canRun(MEMBER, false).ok).toBe(false);
  });

  it('本机只是普通 member 时，群里自封 admin 也拿不到管理命令', () => {
    const store = new UserPolicyStore(
      groupAccess(
        { users: { [MEMBER]: { role: 'admin', commands: 'all' } } },
        { users: { [MEMBER]: { role: 'member', commands: 'role' } } },
      ),
      silentLogger,
      filePath,
    );
    const p = store.resolveInGroup(GID, MEMBER);
    expect(p).toMatchObject({ role: 'admin', allCommands: false, adminCommands: false, commandsBlocked: false });
  });

  // ── 群友（guest）：不用本机登记的低权角色，只放自助命令 ──
  it('群友不需要本机登记就能进群，但拿不到管理命令', () => {
    const store = new UserPolicyStore(
      groupAccess({ users: { [MEMBER]: { role: 'guest', commands: 'role' } } }),
      silentLogger,
      filePath,
    );
    const p = store.resolveInGroup(GID, MEMBER);
    expect(p).toMatchObject({
      role: 'guest', guestTier: true, allCommands: false, adminCommands: false, commandsBlocked: false,
    });
    // canRun 不知道命令名 → 对 guest 一律 fail-closed，真正的判定在 commandPolicyAuth
    expect(store.canRun(MEMBER, false).ok).toBe(false);
    expect(store.canRun(MEMBER, true).ok).toBe(false);
  });

  it('群友写成 commands: all 也不升权（guest 无视 all）', () => {
    const store = new UserPolicyStore(
      groupAccess({ users: { [MEMBER]: { role: 'guest', commands: 'all' } } }),
      silentLogger,
      filePath,
    );
    expect(store.resolveInGroup(GID, MEMBER)).toMatchObject({
      guestTier: true, allCommands: false, adminCommands: false, commandsBlocked: false,
    });
  });

  it('本机登记为群友的号，群里不会因群条目写 member 而升权', () => {
    const store = new UserPolicyStore(
      groupAccess(
        { users: { [MEMBER]: { role: 'member', commands: 'all' } } },
        { users: { [MEMBER]: { role: 'guest', commands: 'role' } } },
      ),
      silentLogger,
      filePath,
    );
    expect(store.resolveInGroup(GID, MEMBER)).toMatchObject({
      role: 'member', guestTier: true, allCommands: false, adminCommands: false,
    });
  });

  it('群条目写 guest 的号即使是本机 admin 也按群友判（群里显式降权）', () => {
    const store = new UserPolicyStore(
      groupAccess(
        { users: { [MEMBER]: { role: 'guest', commands: 'role' } } },
        { users: { [MEMBER]: { role: 'admin', commands: 'all' } } },
      ),
      silentLogger,
      filePath,
    );
    expect(store.resolveInGroup(GID, MEMBER)).toMatchObject({
      guestTier: true, adminCommands: false, commandsBlocked: false,
    });
  });

  it('未登记 → undefined；未声明的群也 → undefined', () => {
    const store = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    expect(store.resolveInGroup(GID, STRANGER)).toBeUndefined();
    expect(store.resolveInGroup('another-group', MEMBER)).toBeUndefined();
  });

  it('群内 openid 与私聊 openid 不互通', () => {
    const store = new UserPolicyStore(access({ users: { [MEMBER]: { role: 'admin' } } }), silentLogger, filePath);
    expect(store.resolve(MEMBER)).toBeDefined();
    // 同一个号在群里是另一串 openid，私聊策略不会误放行
    expect(store.resolveInGroup(GID, MEMBER)).toBeUndefined();
  });

  it('resolveFor 按 scope 分流', () => {
    const store = new UserPolicyStore(
      access({ users: { u1: { role: 'admin' } }, groups: { [GID]: { label: '', memberGate: true, unregistered: 'receipt', users: { [MEMBER]: { role: 'member' } } } } }) as AccessControlConfig,
      silentLogger,
      filePath,
    );
    expect(store.resolveFor('c2c', 'u1', 'u1')?.role).toBe('admin');
    expect(store.resolveFor('group', GID, MEMBER)?.role).toBe('member');
    expect(store.resolveFor('group', GID, 'u1')).toBeUndefined();
  });
});

describe('UserPolicyStore——群内登记持久化', () => {
  it('registerInGroup 落 groupUsers，且不影响 users 段', () => {
    writeFileSync(filePath, JSON.stringify({ users: { u1: { role: 'admin' } } }), 'utf8');
    const store = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    const created = store.registerInGroup(GID, STRANGER, 'member');
    expect(created?.role).toBe('member');

    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as {
      users: Record<string, { role?: string }>;
      groupUsers: Record<string, Record<string, { role?: string }>>;
    };
    expect(disk.users.u1?.role).toBe('admin');
    expect(disk.groupUsers[GID]?.[STRANGER]?.role).toBe('member');
  });

  it('新进程读同一文件仍能解析群内登记', () => {
    const store = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    store.registerInGroup(GID, STRANGER, 'admin');
    const reloaded = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    expect(reloaded.resolveInGroup(GID, STRANGER)).toMatchObject({ role: 'admin', source: 'registered' });
  });

  it('registerInGroup 幂等：不改已有角色', () => {
    const store = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    store.registerInGroup(GID, STRANGER, 'admin');
    const again = store.registerInGroup(GID, STRANGER, 'member');
    expect(again?.role).toBe('admin');
  });

  it('配置声明的成员 /setGroupRole 改不动（返回 undefined）', () => {
    const store = new UserPolicyStore(
      groupAccess({ users: { [MEMBER]: { role: 'admin' } } }),
      silentLogger,
      filePath,
    );
    expect(store.setGroupRole(GID, MEMBER, 'member')).toBeUndefined();
    expect(store.resolveInGroup(GID, MEMBER)?.role).toBe('admin');
  });

  it('登记成员可改角色，且只影响该群', () => {
    const store = new UserPolicyStore(groupAccess(), silentLogger, filePath);
    store.registerInGroup(GID, STRANGER, 'member');
    const updated = store.setGroupRole(GID, STRANGER, 'admin');
    expect(updated?.role).toBe('admin');
    expect(store.resolveInGroup('other-group', STRANGER)).toBeUndefined();
  });

  it('listGroup 合并配置 + 登记并去重；registeredGroups 只列有成员的群', () => {
    const store = new UserPolicyStore(
      groupAccess({ users: { [MEMBER]: { role: 'admin' } } }),
      silentLogger,
      filePath,
    );
    store.registerInGroup(GID, STRANGER, 'member');
    expect(store.listGroup(GID).map((p) => p.openid).sort()).toEqual([MEMBER, STRANGER].sort());
    expect(store.listGroup('empty-group')).toEqual([]);
    expect(store.registeredGroups()).toEqual([GID]);
  });
});

describe('userPolicyMiddleware——群内准入', () => {
  it('未声明的群：放行、不挂策略、留一条 info 日志（只一次）', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const store = new UserPolicyStore(access(), silentLogger, filePath);
    const mw = userPolicyMiddleware(store, access(), logger);
    const c1 = groupCtx(STRANGER);
    await mw(c1, vi.fn(async () => {}));
    expect(c1.stop).not.toHaveBeenCalled();
    expect((c1.message as GroupMsg).qqbotPolicy).toBeUndefined();
    await mw(groupCtx(STRANGER), vi.fn(async () => {}));
    expect((logger as unknown as { info: ReturnType<typeof vi.fn> }).info).toHaveBeenCalledOnce();
  });

  it('memberGate=true + 成员已登记 → 放行并挂群内策略', async () => {
    const cfg = groupAccess({ users: { [MEMBER]: { role: 'admin' } } });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const c = groupCtx(MEMBER);
    const next = vi.fn(async () => {});
    await userPolicyMiddleware(store, cfg, silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    expect((c.message as GroupMsg).qqbotPolicy).toMatchObject({ openid: MEMBER, role: 'admin', groupOpenid: GID });
  });

  it('memberGate=true + 未登记 + receipt → 放行给 inbound 发回执，且不登记、不建会话', async () => {
    const cfg = groupAccess({ unregistered: 'receipt' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const c = groupCtx(STRANGER);
    const next = vi.fn(async () => {});
    await userPolicyMiddleware(store, cfg, silentLogger)(c, next);
    expect(next).toHaveBeenCalledOnce();
    expect((c.message as GroupMsg).qqbotPairing).toMatchObject({
      scope: 'group',
      openid: STRANGER,
      registered: false,
      groupOpenid: GID,
      groupLabel: '内部群',
    });
    expect(store.resolveInGroup(GID, STRANGER)).toBeUndefined();
  });

  it('同一人 10 分钟内只回执一次（其余直接 stop，避免刷屏）', async () => {
    const cfg = groupAccess({ unregistered: 'receipt' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const mw = userPolicyMiddleware(store, cfg, silentLogger);
    const first = groupCtx(STRANGER);
    await mw(first, vi.fn(async () => {}));
    expect((first.message as GroupMsg).qqbotPairing).toBeDefined();

    const second = groupCtx(STRANGER);
    const next = vi.fn(async () => {});
    await mw(second, next);
    expect(next).not.toHaveBeenCalled();
    expect(second.stop).toHaveBeenCalledWith('access:unregistered-group-throttled');
  });

  it('unregistered=register → 回执同时把成员登记为群友（guest）', async () => {
    const cfg = groupAccess({ unregistered: 'register' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const c = groupCtx(STRANGER);
    await userPolicyMiddleware(store, cfg, silentLogger)(c, vi.fn(async () => {}));
    // 自动登记只给最低档：群友（只放自助命令），要提权由管理员 /grant 显式改
    expect((c.message as GroupMsg).qqbotPairing).toMatchObject({ registered: true, role: 'guest' });
    expect(store.resolveInGroup(GID, STRANGER)).toMatchObject({
      role: 'guest', guestTier: true, commandsBlocked: false, adminCommands: false,
    });
  });

  it('unregistered=drop → 静默丢弃并 warn（可排查）', async () => {
    const cfg = groupAccess({ unregistered: 'drop' });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const c = groupCtx(STRANGER);
    const next = vi.fn(async () => {});
    await userPolicyMiddleware(store, cfg, logger)(c, next);
    expect(next).not.toHaveBeenCalled();
    expect(c.stop).toHaveBeenCalledWith('access:unregistered-group');
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledOnce();
  });

  it('memberGate=false → 不校验发言者，但已登记成员仍挂策略', async () => {
    const cfg = groupAccess({ memberGate: false, users: { [MEMBER]: { role: 'admin' } } });
    const store = new UserPolicyStore(cfg, silentLogger, filePath);

    const stranger = groupCtx(STRANGER);
    const next1 = vi.fn(async () => {});
    await userPolicyMiddleware(store, cfg, silentLogger)(stranger, next1);
    expect(next1).toHaveBeenCalledOnce();
    expect((stranger.message as GroupMsg).qqbotPairing).toBeUndefined();

    const member = groupCtx(MEMBER);
    await userPolicyMiddleware(store, cfg, silentLogger)(member, vi.fn(async () => {}));
    expect((member.message as GroupMsg).qqbotPolicy).toMatchObject({ role: 'admin' });
  });

  // ── 开了「群内全部消息」权限后的关键行为：没 @ 就不发回执 ──
  //
  // 以前只有 @ 本 bot 的消息才进来，所以「未登记 → 发回执」等于「有人 @ 我 → 告诉他
  // openid」。现在群里每条消息都会到这一层，不判 @ 就是每有人说话我们插一句 —— 刷屏。
  describe('未登记成员：只有真被 @ 才发回执', () => {
    const noMention = (senderId: string, extra: Record<string, unknown> = {}) => {
      const c = groupCtx(senderId);
      Object.assign(c.message, { rawEventType: 'GROUP_MESSAGE_CREATE', content: '大家好', ...extra });
      return c;
    };

    it('GROUP_MESSAGE_CREATE + 没 @ → 不发回执、放行（历史照记，@ 门控会拦）', async () => {
      const cfg = groupAccess({ unregistered: 'receipt' });
      const store = new UserPolicyStore(cfg, silentLogger, filePath);
      const c = noMention(STRANGER, { mentions: [{ member_openid: OTHER, member_name: '别人' }] });
      const next = vi.fn(async () => {});
      await userPolicyMiddleware(store, cfg, silentLogger)(c, next);

      expect((c.message as GroupMsg).qqbotPairing).toBeUndefined();
      expect(next).toHaveBeenCalledOnce();
      expect(c.stop).not.toHaveBeenCalled();
    });

    it('GROUP_MESSAGE_CREATE + mentions 里 is_you → 照发回执', async () => {
      const cfg = groupAccess({ unregistered: 'receipt' });
      const store = new UserPolicyStore(cfg, silentLogger, filePath);
      const c = noMention(STRANGER, { mentions: [{ member_openid: APP, is_you: true }] });
      await userPolicyMiddleware(store, cfg, silentLogger)(c, vi.fn(async () => {}));

      expect((c.message as GroupMsg).qqbotPairing).toMatchObject({ scope: 'group', openid: STRANGER });
    });

    it('GROUP_MESSAGE_CREATE + 正文带 <@!appId> → 照发回执（全量权限下的兜底）', async () => {
      const cfg = groupAccess({ unregistered: 'receipt' });
      const store = new UserPolicyStore(cfg, silentLogger, filePath);
      const c = noMention(STRANGER, { content: `<@!${APP}> 在吗` });
      await userPolicyMiddleware(store, cfg, silentLogger)(c, vi.fn(async () => {}));

      expect((c.message as GroupMsg).qqbotPairing).toMatchObject({ scope: 'group', openid: STRANGER });
    });

    it('unregistered=drop + 没 @ → 仍然直接丢（drop 语义优先，不进历史）', async () => {
      const cfg = groupAccess({ unregistered: 'drop' });
      const store = new UserPolicyStore(cfg, silentLogger, filePath);
      const c = noMention(STRANGER);
      const next = vi.fn(async () => {});
      await userPolicyMiddleware(store, cfg, silentLogger)(c, next);

      expect(next).not.toHaveBeenCalled();
      expect(c.stop).toHaveBeenCalledWith('access:unregistered-group');
    });
  });
});
