import { describe, it, expect, vi } from 'vitest';
import { commandAllowlistAuth, commandPolicyAuth, authorizeInteraction } from './auth.ts';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { UserPolicyStore } from '../middleware/user-policy.ts';

function makeCtx(senderId: string | undefined): SlashCommandHandlerContext {
  return {
    message: { senderId, kind: 'c2c' },
  } as unknown as SlashCommandHandlerContext;
}

/** 群消息上下文（senderId 是群内 member_openid） */
function makeGroupCtx(groupOpenid: string, senderId: string): SlashCommandHandlerContext {
  return {
    message: { senderId, kind: 'group', groupOpenid },
  } as unknown as SlashCommandHandlerContext;
}

/** 只实现鉴权用到的两个方法的策略库替身 */
function fakeStore(map: Record<string, 'admin' | 'member' | 'guest'>): UserPolicyStore {
  return {
    resolve: (openid: string) => (map[openid]
      ? {
        openid,
        role: map[openid],
        allCommands: false,
        adminCommands: map[openid] === 'admin',
        commandsBlocked: false,
        guestTier: map[openid] === 'guest',
      }
      : undefined),
    resolveInGroup: (gid: string, sid: string) => (map[`${gid}:${sid}`]
      ? {
        openid: sid,
        role: map[`${gid}:${sid}`],
        allCommands: false,
        adminCommands: map[`${gid}:${sid}`] === 'admin',
        commandsBlocked: false,
        guestTier: map[`${gid}:${sid}`] === 'guest',
        groupOpenid: gid,
      }
      : undefined),
  } as unknown as UserPolicyStore;
}

const allowlist = { access: { c2cMode: 'allowlist' as const, c2cAllow: ['u1', 'u2'] } };

describe('commandAllowlistAuth（#5：命令白名单鉴权，复用审批名单语义）', () => {
  it('allowlist 模式：名单内用户放行', () => {
    expect(commandAllowlistAuth(allowlist)(makeCtx('u1'))).toBe(true);
  });

  it('allowlist 模式：名单外用户拒绝并返回提示', () => {
    const auth = commandAllowlistAuth(allowlist);
    const result = auth(makeCtx('stranger'));
    expect(result).not.toBe(true);
    expect(typeof result).toBe('string');
  });

  it('allowlist 模式：身份缺失 fail-closed', () => {
    const auth = commandAllowlistAuth(allowlist);
    const result = auth(makeCtx(undefined));
    expect(result).not.toBe(true);
  });

  it('open 模式：直接放行（名单不参与）', () => {
    const open = { access: { c2cMode: 'open' as const, c2cAllow: [] } };
    expect(commandAllowlistAuth(open)(makeCtx('anyone'))).toBe(true);
  });

  it('拒绝时记录 warn 日志', () => {
    const logger = { warn: vi.fn() };
    commandAllowlistAuth(allowlist, logger)(makeCtx('stranger'));
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]?.[0]).toContain('stranger');
  });
});

describe('commandPolicyAuth——群内按群策略鉴权', () => {
  const GID = 'DDDD0000000000000000000000000001';
  const MEMBER = 'EEEE0000000000000000000000000001';
  const STRANGER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

  const gatedAccess = {
    c2cMode: 'open' as const,
    c2cAllow: [] as string[],
    groups: { [GID]: { memberGate: true } },
  };

  it('门控开启：未登记成员一律拒绝（即使 c2cMode=open）', () => {
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: fakeStore({}) }, false);
    const result = auth(makeGroupCtx(GID, STRANGER));
    expect(result).not.toBe(true);
    expect(typeof result).toBe('string');
  });

  it('门控开启：已登记成员可跑只读命令', () => {
    const store = fakeStore({ [`${GID}:${MEMBER}`]: 'member' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false);
    expect(auth(makeGroupCtx(GID, MEMBER))).toBe(true);
  });

  it('门控开启：普通成员不能跑管理命令，管理员可以', () => {
    const store = fakeStore({ [`${GID}:${MEMBER}`]: 'member', [`${GID}:${STRANGER}`]: 'admin' });
    const memberAuth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, true);
    expect(memberAuth(makeGroupCtx(GID, MEMBER))).not.toBe(true);
    expect(memberAuth(makeGroupCtx(GID, STRANGER))).toBe(true);
  });

  it('群内 openid 不会串到私聊策略上', () => {
    // 私聊里 MEMBER 是 admin，但群里没登记 → 门控下仍然拒绝
    const store = fakeStore({ [MEMBER]: 'admin' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false);
    expect(auth(makeGroupCtx(GID, MEMBER))).not.toBe(true);
  });

  it('未声明的群：open 模式只放非管理命令，管理命令 fail-closed（2026-12-01 修）', () => {
    const open = { c2cMode: 'open' as const, c2cAllow: [] as string[], groups: {} };
    const deps = { access: open, userPolicies: fakeStore({}) };
    // 只读命令：保持修复前的「不设限」语义
    expect(commandPolicyAuth(deps, false)(makeGroupCtx('undeclared-group', STRANGER))).toBe(true);
    // 管理命令：陌生号拿不到（修复前这里会放行，等于把 /attach 交给任何人）
    const adminResult = commandPolicyAuth(deps, true)(makeGroupCtx('undeclared-group', STRANGER));
    expect(adminResult).not.toBe(true);
    expect(String(adminResult)).toContain('需要管理员');
  });

  it('memberGate=false 的群：同样只放非管理命令', () => {
    const access = { c2cMode: 'open' as const, c2cAllow: [] as string[], groups: { [GID]: { memberGate: false } } };
    const deps = { access, userPolicies: fakeStore({}) };
    expect(commandPolicyAuth(deps, false)(makeGroupCtx(GID, STRANGER))).toBe(true);
    expect(commandPolicyAuth(deps, true)(makeGroupCtx(GID, STRANGER))).not.toBe(true);
  });

  it('群内成员没在本机登记 → 连只读命令都不给（用户裁定：群里只协作，不给命令权限）', () => {
    const store = {
      resolve: () => undefined,
      resolveInGroup: (gid: string, sid: string) => ({
        openid: sid, role: 'member' as const, allCommands: false, commandsBlocked: true, groupOpenid: gid,
      }),
    } as unknown as UserPolicyStore;
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false);
    const result = auth(makeGroupCtx(GID, MEMBER));
    expect(result).not.toBe(true);
    expect(String(result)).toContain('本群内你没有命令权限');
  });

  it('群内成员没在本机登记 → 管理命令同样拒绝', () => {
    const store = {
      resolve: () => undefined,
      resolveInGroup: (gid: string, sid: string) => ({
        openid: sid, role: 'member' as const, allCommands: false, commandsBlocked: true, groupOpenid: gid,
      }),
    } as unknown as UserPolicyStore;
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, true);
    expect(auth(makeGroupCtx(GID, MEMBER))).not.toBe(true);
  });

  // ── 群友（guest）：只放自助只读命令 ──
  it('群友：自助命令放行', () => {
    const store = fakeStore({ [`${GID}:${MEMBER}`]: 'guest' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false, true);
    expect(auth(makeGroupCtx(GID, MEMBER))).toBe(true);
  });

  it('群友：非自助的普通命令（如 /attach、/users）也拒绝', () => {
    const store = fakeStore({ [`${GID}:${MEMBER}`]: 'guest' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false, false);
    const result = auth(makeGroupCtx(GID, MEMBER));
    expect(result).not.toBe(true);
    expect(String(result)).toContain('群友身份');
  });

  it('群友：管理命令永远拒绝（即使 guestAllowed 为误配的 true）', () => {
    const store = fakeStore({ [`${GID}:${MEMBER}`]: 'guest' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, true, true);
    expect(auth(makeGroupCtx(GID, MEMBER))).not.toBe(true);
  });

  it('群友：私聊侧同样受限（防 c2c 拿 /attach）', () => {
    const store = fakeStore({ [MEMBER]: 'guest' });
    const auth = commandPolicyAuth({ access: gatedAccess, userPolicies: store }, false, false);
    expect(auth(makeCtx(MEMBER))).not.toBe(true);
  });
});

describe('authorizeInteraction——按钮点击与文字命令同一套鉴权（2026-12-01 修）', () => {
  const GID = 'DDDD0000000000000000000000000001';
  const ADMIN = 'EEEE0000000000000000000000000001';
  const MEMBER = 'EEEE0000000000000000000000000002';
  const GUEST = 'EEEE0000000000000000000000000003';
  const STRANGER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

  const openAccess = { c2cMode: 'open' as const, c2cAllow: [] as string[], groups: {} };
  const gatedAccess = { c2cMode: 'open' as const, c2cAllow: [] as string[], groups: { [GID]: { memberGate: true } } };

  it('私聊：管理员可点接管/审批按钮', () => {
    const deps = { access: openAccess, userPolicies: fakeStore({ [ADMIN]: 'admin' }) };
    expect(authorizeInteraction(deps, { senderId: ADMIN, isGroup: false }, 'admin').ok).toBe(true);
    expect(authorizeInteraction(deps, { senderId: ADMIN, isGroup: false }, 'collaborate').ok).toBe(true);
  });

  it('私聊：普通 member 能答题，但不能点接管/审批（文字命令同样被拒）', () => {
    const deps = { access: openAccess, userPolicies: fakeStore({ [MEMBER]: 'member' }) };
    expect(authorizeInteraction(deps, { senderId: MEMBER, isGroup: false }, 'collaborate').ok).toBe(true);
    const attach = authorizeInteraction(deps, { senderId: MEMBER, isGroup: false }, 'admin');
    expect(attach.ok).toBe(false);
    expect(attach.reason).toBe('role');
  });

  it('私聊：未登记号在 open 模式下也点不动任何按钮（文字命令的非管理档位才放行）', () => {
    const deps = { access: openAccess, userPolicies: fakeStore({}) };
    expect(authorizeInteraction(deps, { senderId: STRANGER, isGroup: false }, 'admin').ok).toBe(false);
    expect(authorizeInteraction(deps, { senderId: STRANGER, isGroup: false }, 'collaborate').ok).toBe(false);
  });

  it('私聊：群友点不动按钮（自助只读命令的例外不延伸到按钮）', () => {
    const deps = { access: openAccess, userPolicies: fakeStore({ [GUEST]: 'guest' }) };
    expect(authorizeInteraction(deps, { senderId: GUEST, isGroup: false }, 'collaborate').ok).toBe(false);
  });

  it('群聊：门控群里未登记成员点不动按钮', () => {
    const deps = { access: gatedAccess, userPolicies: fakeStore({}) };
    const verdict = authorizeInteraction(
      deps,
      { senderId: STRANGER, isGroup: true, groupOpenid: GID },
      'collaborate',
    );
    expect(verdict.ok).toBe(false);
  });

  it('群聊：门控群里登记为 admin 的成员可点接管按钮', () => {
    const deps = { access: gatedAccess, userPolicies: fakeStore({ [`${GID}:${ADMIN}`]: 'admin' }) };
    expect(authorizeInteraction(deps, { senderId: ADMIN, isGroup: true, groupOpenid: GID }, 'admin').ok).toBe(true);
  });

  it('身份缺失一律拒绝（fail-closed）', () => {
    const deps = { access: openAccess, userPolicies: fakeStore({ [ADMIN]: 'admin' }) };
    expect(authorizeInteraction(deps, { senderId: undefined, isGroup: false }, 'collaborate').ok).toBe(false);
  });
});
