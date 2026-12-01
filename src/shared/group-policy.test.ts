import { describe, it, expect } from 'vitest';
import { groupAccessOf, resolveGroupPolicy } from './group-policy.ts';
import type { ImQQBotConfig } from '../config.ts';

const GID = 'DDDD0000000000000000000000000001';
const MEMBER = 'EEEE0000000000000000000000000001';

/** 最小配置投影：只给群策略解析用到的三个字段 */
function cfg(overrides: Partial<ImQQBotConfig> = {}): ImQQBotConfig {
  return {
    requireMention: true,
    historyLimit: 10,
    access: {
      c2cMode: 'open',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
      pairing: false,
      pairingRole: 'member',
      users: {},
      groups: {},
    },
    ...overrides,
  } as ImQQBotConfig;
}

describe('resolveGroupPolicy — 全局默认与群级覆盖', () => {
  it('未声明的群：跟随全局，且不校验群内发言者', () => {
    const gp = resolveGroupPolicy(cfg(), GID);
    expect(gp.declared).toBe(false);
    expect(gp.memberGate).toBe(false);
    expect(gp.requireMention).toBe(true);
    expect(gp.historyLimit).toBe(10);
    expect(gp.unregistered).toBe('receipt');
    expect(gp.users).toEqual({});
  });

  it('全局 requireMention=false 时未声明群也跟随', () => {
    const gp = resolveGroupPolicy(cfg({ requireMention: false }), GID);
    expect(gp.requireMention).toBe(false);
  });

  it('声明的群：读群级覆盖（requireMention / historyLimit）', () => {
    const config = cfg({
      access: {
        ...cfg().access,
        groups: {
          [GID]: {
            label: '内部群',
            memberGate: true,
            unregistered: 'drop',
            requireMention: false,
            historyLimit: 20,
            users: { [MEMBER]: { role: 'admin', label: '', commands: 'all', projects: [], preset: '' } },
          },
        },
      },
    });
    const gp = resolveGroupPolicy(config, GID);
    expect(gp).toMatchObject({
      declared: true,
      label: '内部群',
      memberGate: true,
      unregistered: 'drop',
      requireMention: false,
      historyLimit: 20,
    });
    expect(Object.keys(gp.users)).toEqual([MEMBER]);
  });

  it('只覆盖一项时其余跟随全局', () => {
    const config = cfg({
      access: {
        ...cfg().access,
        groups: {
          [GID]: {
            label: '',
            memberGate: true,
            unregistered: 'receipt',
            historyLimit: 3,
            users: {},
          },
        },
      },
    });
    const gp = resolveGroupPolicy(config, GID);
    expect(gp.historyLimit).toBe(3);
    expect(gp.requireMention).toBe(true);
  });

  it('memberGate 显式 false 时不被默认值改写', () => {
    const config = cfg({
      access: {
        ...cfg().access,
        groups: {
          [GID]: {
            label: '',
            memberGate: false,
            unregistered: 'receipt',
            users: {},
          },
        },
      },
    });
    expect(resolveGroupPolicy(config, GID).memberGate).toBe(false);
  });

  it('mentionReplyInGroup：未写跟随全局，写了按群覆盖', () => {
    // 全局默认开（不写 = 视为 true，与 ConfigSchema 默认值一致）
    expect(resolveGroupPolicy(cfg(), GID).mentionReplyInGroup).toBe(true);
    expect(resolveGroupPolicy(cfg({ mentionReplyInGroup: false }), GID).mentionReplyInGroup).toBe(false);

    const off = cfg({
      access: {
        ...cfg().access,
        groups: {
          [GID]: { label: '', memberGate: true, unregistered: 'receipt', mentionReplyInGroup: false, users: {} },
        },
      },
    });
    expect(resolveGroupPolicy(off, GID).mentionReplyInGroup).toBe(false);

    const on = cfg({
      mentionReplyInGroup: false,
      access: {
        ...cfg().access,
        groups: {
          [GID]: { label: '', memberGate: true, unregistered: 'receipt', mentionReplyInGroup: true, users: {} },
        },
      },
    });
    expect(resolveGroupPolicy(on, GID).mentionReplyInGroup).toBe(true);
    expect(resolveGroupPolicy(on, 'OTHER').mentionReplyInGroup).toBe(false);
  });
});

describe('groupAccessOf', () => {
  it('空 access / 空群号 / 未声明都返回 undefined', () => {
    expect(groupAccessOf(undefined, GID)).toBeUndefined();
    expect(groupAccessOf(cfg().access, '')).toBeUndefined();
    expect(groupAccessOf(cfg().access, GID)).toBeUndefined();
  });
});
