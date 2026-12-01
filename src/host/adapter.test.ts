import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHostAdapter, _resetAdapterCache } from './adapter.ts';

/** 最小 ctx：可控的 get() */
function makeCtx(services: Record<string, unknown>) {
  return {
    get: (name: string) => {
      if (!(name in services)) throw new Error(`cannot get property "${name}" without inject`);
      return services[name];
    },
  } as never;
}

describe('host adapter', () => {
  beforeEach(() => {
    _resetAdapterCache();
    vi.unstubAllGlobals();
  });

  it('sessionEvents：新宿主 snapshotEvents() 优先', () => {
    const adapter = createHostAdapter(makeCtx({}));
    const events = [{ type: 'a', seq: 0 }];
    expect(adapter.sessionEvents({ snapshotEvents: () => events })).toBe(events);
  });

  it('sessionEvents：旧宿主 events getter 兜底', () => {
    const adapter = createHostAdapter(makeCtx({}));
    const events = [{ type: 'a', seq: 0 }];
    expect(adapter.sessionEvents({ events })).toEqual(events);
  });

  it('sessionEvents：两者皆无返回空数组（不抛）', () => {
    const adapter = createHostAdapter(makeCtx({}));
    expect(adapter.sessionEvents({})).toEqual([]);
  });

  it('serviceFor：旧宿主 presets 实例方法直接命中', async () => {
    const compaction = { compactNow: () => {} };
    const presets = { serviceFor: (agent: unknown, name: string) => (name === 'compaction' ? compaction : undefined) };
    const adapter = createHostAdapter(makeCtx({ agentPresets: presets }));
    expect(await adapter.serviceFor({ ctx: {} }, 'compaction')).toBe(compaction);
    expect(adapter.capabilities).toContain('serviceFor(presets实例方法)');
  });

  it('serviceFor：无实例方法时走动态模块函数', async () => {
    const compaction = { compactNow: () => {} };
    vi.doMock('@deepseek-ai/dsh-agent-presets', () => ({
      serviceForAgent: (_ctx: unknown, agent: unknown, name: string) =>
        name === 'compaction' ? compaction : undefined,
    }));
    const adapter = createHostAdapter(makeCtx({}));
    expect(await adapter.serviceFor({ ctx: {} }, 'compaction')).toBe(compaction);
  });

  it('globalService：未注册返回 undefined（不抛）', () => {
    const adapter = createHostAdapter(makeCtx({}));
    expect(adapter.globalService('compaction')).toBeUndefined();
  });

  it('globalService：已注册返回服务', () => {
    const compaction = { compactNow: () => {} };
    const adapter = createHostAdapter(makeCtx({ compaction }));
    expect(adapter.globalService('compaction')).toBe(compaction);
  });

  it('buildForkSeed：模块可解析时返回官方 seed（dsh 0.2.2 起 dsh-session/fork 存在）', async () => {
    const adapter = createHostAdapter(makeCtx({}));
    const seed = await adapter.buildForkSeed([{ seq: 0 }], 0);
    expect(Array.isArray(seed)).toBe(true);
    expect(seed).not.toBeUndefined();
  });

  it('buildForkSeed：模块不可解析时返回 undefined（不抛）', async () => {
    // 0.2.2 起 dsh-session/fork 真实存在，要让「不可解析」这条路可达只能把导入打坏
    vi.doMock('@deepseek-ai/dsh-session/fork', () => {
      throw new Error('module not available');
    });
    _resetAdapterCache();
    try {
      const adapter = createHostAdapter(makeCtx({}));
      await expect(adapter.buildForkSeed([{ seq: 0 }], 0)).resolves.toBeUndefined();
    } finally {
      vi.doUnmock('@deepseek-ai/dsh-session/fork');
      _resetAdapterCache();
    }
  });

  it('sessionHeader：取 stat().header（agentPreset 在 header 顶层）', async () => {
    const header = { id: 's1', agentPreset: 'coder' };
    const adapter = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => ({ header }) } }));
    expect(await adapter.sessionHeader('s1')).toBe(header);
  });

  it('sessionHeader：会话不存在（stat → undefined）或读取失败均返回 undefined（不抛）', async () => {
    const absent = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => undefined } }));
    expect(await absent.sessionHeader('s1')).toBeUndefined();

    const failing = createHostAdapter(makeCtx({
      sessionPersistence: { stat: async () => { throw new Error('EIO'); } },
    }));
    expect(await failing.sessionHeader('s1')).toBeUndefined();
  });

  it('sessionExists：stat 返回快照 → true，返回 undefined → false', async () => {
    const present = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => ({ header: { id: 's1' } }) } }));
    expect(await present.sessionExists('s1')).toBe(true);

    const absent = createHostAdapter(makeCtx({ sessionPersistence: { stat: async () => undefined } }));
    expect(await absent.sessionExists('s1')).toBe(false);
  });

  it('sessionExists：后端故障照常抛出（求证失败 ≠ 不存在）', async () => {
    const adapter = createHostAdapter(makeCtx({
      sessionPersistence: { stat: async () => { throw new Error('EIO: backend unavailable'); } },
    }));
    await expect(adapter.sessionExists('s1')).rejects.toThrow(/EIO/);
  });

  it('sessionExists：服务未注册 → undefined', async () => {
    const adapter = createHostAdapter(makeCtx({}));
    expect(await adapter.sessionExists('s1')).toBeUndefined();
    expect(adapter.capabilities).toContain('sessionPersistence.stat(不可用，会话存在性判定降级)');
  });

  it('sessionExists：服务形态不含 stat → undefined，不让 TypeError 冒出', async () => {
    // 回归：此前按不存在的 load() 调用，TypeError 被当成「后端故障」，
    // 全新会话被误判为「可能存在」而拒绝创建，用户侧表现为处理消息异常
    const adapter = createHostAdapter(makeCtx({ sessionPersistence: { open: async () => ({}) } }));
    expect(await adapter.sessionExists('s1')).toBeUndefined();
    expect(await adapter.sessionHeader('s1')).toBeUndefined();
  });
});


describe('host adapter: attachSessionToWorkspace', () => {
  beforeEach(() => {
    _resetAdapterCache();
  });

  it('workspaceRegistry 未注册：静默降级，不抛', async () => {
    const adapter = createHostAdapter(makeCtx({}));
    await expect(adapter.attachSessionToWorkspace('s1', 'C:/tmp')).resolves.toBeUndefined();
    expect(adapter.capabilities).toContain('workspaceRegistry.create(不可用，侧边栏工作区归属降级)');
  });

  it('registry.create 返回工作区：把 sessionId 挂上去', async () => {
    const attachSession = vi.fn(async () => {});
    const workspace = { path: 'C:/tmp', attachSession };
    const registry = { create: vi.fn(async () => workspace) };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }));

    await adapter.attachSessionToWorkspace('s1', 'C:/tmp');

    expect(registry.create).toHaveBeenCalledWith('C:/tmp', 'QQBot');
    expect(attachSession).toHaveBeenCalledWith('s1');
    expect(adapter.capabilities).toContain('workspaceRegistry.create(可用)');
  });

  it('registry.create 返回无 attachSession 的对象：warn 后跳过，不抛', async () => {
    const warn = vi.fn();
    const registry = { create: async () => ({ path: 'C:/tmp' }) };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), { info() {}, warn });

    await expect(adapter.attachSessionToWorkspace('s1', 'C:/tmp')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('无 attachSession'));
  });

  it('attachSession 抛错（cwd 不匹配等）：warn 留痕，绝不打断消息处理', async () => {
    const warn = vi.fn();
    const registry = {
      create: async () => ({ attachSession: async () => { throw new Error('cwd mismatch'); } }),
    };
    const adapter = createHostAdapter(makeCtx({ workspaceRegistry: registry }), { info() {}, warn });

    await expect(adapter.attachSessionToWorkspace('s1', 'C:/tmp')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cwd mismatch'));
  });
});
