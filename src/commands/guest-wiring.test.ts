/**
 * 群友（guest）命令白名单的**接线**测试。
 *
 * 只测 `buildCommandList` 末尾那段统一鉴权：命令名 → guestAllowed 的映射有没有
 * 接错（命令名是 `bot-help` / `bot-ping` 这种带前缀的原始拼写，写错就静默把
 * 自助命令挡掉）。不断言具体命令的业务逻辑。
 */
import { describe, it, expect } from 'vitest';
import { buildCommandList } from './index.ts';
import type { CommandDeps } from './types.ts';
import type { UserPolicyStore } from '../middleware/user-policy.ts';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';

const GID = 'BBBB0000000000000000000000000001';
const GUEST = 'AAAA0000000000000000000000000004';

/** 群友策略替身：只实现鉴权读到的三个字段 */
const guestPolicy = {
  openid: GUEST,
  role: 'guest' as const,
  allCommands: false,
  adminCommands: false,
  commandsBlocked: false,
  guestTier: true,
  groupOpenid: GID,
};

const manager = {
  userPolicies: {
    resolve: () => ({ ...guestPolicy, groupOpenid: undefined }),
    resolveInGroup: () => guestPolicy,
  } as unknown as UserPolicyStore,
} as unknown as CommandDeps['manager'];

const deps = {
  manager,
  config: {
    access: { c2cMode: 'open', c2cAllow: [], groups: { [GID]: { memberGate: true } } },
    textChunkLimit: 4500,
  },
} as unknown as CommandDeps;

function guestCtx(): SlashCommandHandlerContext {
  return { message: { senderId: GUEST, kind: 'group', groupOpenid: GID } } as unknown as SlashCommandHandlerContext;
}

function findCommand(name: string) {
  const cmd = buildCommandList(deps).find((c) => {
    const names = Array.isArray(c.name) ? c.name : [c.name];
    return names.includes(name);
  });
  if (!cmd) throw new Error(`命令 ${name} 没注册`);
  return cmd;
}

describe('群友（guest）命令接线', () => {
  it('自助命令放行', () => {
    for (const name of ['bot-help', 'bot-ping', 'bot-version', 'bot-me']) {
      expect(findCommand(name).authorized?.(guestCtx()), `${name} 应放行`).toBe(true);
    }
  });

  it('接管 / 权限 / 管理类命令一律拒绝', () => {
    for (const name of ['attach', 'users', 'bot-status', 'new', 'model', 'grant', 'compact', 'preset', 'stop']) {
      expect(findCommand(name).authorized?.(guestCtx()), `${name} 应拒绝`).not.toBe(true);
    }
  });
});
