import { describe, it, expect } from 'vitest';
import { ConfigSchema } from './config.ts';

describe('ConfigSchema 默认值（内层外层默认必须对齐：#94-1 不变量）', () => {
  it('完全省略 access → c2cMode open（子 schema 默认生效）', () => {
    const cfg = ConfigSchema({});
    expect(cfg.access.c2cMode).toBe('open');
    expect(cfg.access.groupMode).toBe('open');
  });

  it('access: {} → 子字段默认填充 open', () => {
    const cfg = ConfigSchema({ access: {} });
    expect(cfg.access.c2cMode).toBe('open');
  });

  it('access 空值（YAML access: 后无内容）→ open', () => {
    const cfg = ConfigSchema({ access: null });
    expect(cfg.access.c2cMode).toBe('open');
  });

  it('显式配置不受默认影响', () => {
    const cfg = ConfigSchema({ access: { c2cMode: 'allowlist' } });
    expect(cfg.access.c2cMode).toBe('allowlist');
  });

  it('groups 默认空表；群策略的子字段有默认值', () => {
    expect(ConfigSchema({}).access.groups).toEqual({});
    const cfg = ConfigSchema({ access: { groups: { g1: { users: { m1: { role: 'admin' } } } } } });
    const gp = cfg.access.groups.g1;
    expect(gp?.memberGate).toBe(true);
    expect(gp?.unregistered).toBe('receipt');
    expect(gp?.users.m1?.role).toBe('admin');
    // 未写的成员子字段跟随 UserPolicySchema 的默认
    expect(gp?.users.m1?.commands).toBe('role');
  });

  it('群级覆盖字段不写 = 跟随全局（不留默认值，交给 resolveGroupPolicy 兜底）', () => {
    const cfg = ConfigSchema({ access: { groups: { g1: {} } } });
    expect(cfg.access.groups.g1?.requireMention).toBeUndefined();
    expect(cfg.access.groups.g1?.historyLimit).toBeUndefined();
    expect(cfg.access.groups.g1?.mentionReplyInGroup).toBeUndefined();

    const withOverride = ConfigSchema({
      access: { groups: { g1: { requireMention: false, historyLimit: 20, mentionReplyInGroup: false } } },
    });
    expect(withOverride.access.groups.g1?.requireMention).toBe(false);
    expect(withOverride.access.groups.g1?.historyLimit).toBe(20);
    expect(withOverride.access.groups.g1?.mentionReplyInGroup).toBe(false);
  });

  it('群回复自动 @ 提问者默认开启（对齐 qqbot 指南铁律）', () => {
    expect(ConfigSchema({}).mentionReplyInGroup).toBe(true);
    expect(ConfigSchema({ mentionReplyInGroup: false }).mentionReplyInGroup).toBe(false);
  });
});
