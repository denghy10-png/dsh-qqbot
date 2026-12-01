/**
 * 群历史存储共享模块
 *
 * historyBuffer 中间件需要一个跨调用可访问的 HistoryStore 实例，
 * 以便在回复完成后清空某群的历史缓存（避免下次 @ 时重复组包）。
 *
 * ## 为什么自带一个 store 子类
 *
 * `historyBuffer` 的条数解析是 `resolvePolicy(ctx, 'group.historyLimit', limit, 50)`，
 * 而它把 `limit` 初始化成 `options.limit ?? 50` —— 于是「explicit 优先」这条规则
 * 永远命中 50，`ctx.state.policy.group.historyLimit` 实际上传不进去（SDK 1.0.5 实测）。
 * 想在「一群一议」的粒度上控制条数，唯一的着手点是 store：中间件传进来的 limit
 * 只是上限，真实上限由这里按 groupKey 再判一次。
 */
import { MemoryHistoryStore } from '@tencent-connect/qqbot-nodejs';
import type { HistoryEntry, HistoryStore } from '@tencent-connect/qqbot-nodejs';

/** 按 groupKey 解析该群的条数上限；返回 undefined = 用调用方给的值 */
export type HistoryLimitResolver = (groupKey: string) => number | undefined;

/**
 * 按群限流的 store：append / list 都先按 groupKey 换算出真实上限。
 *
 * 只覆盖这两个方法，其余（clear / size）沿用基类实现。
 */
export class GroupLimitHistoryStore extends MemoryHistoryStore {
  constructor(private readonly resolveLimit?: HistoryLimitResolver) {
    super();
  }

  override append(groupKey: string, entry: HistoryEntry, limit: number): void {
    super.append(groupKey, entry, this.resolveLimit?.(groupKey) ?? limit);
  }

  override list(groupKey: string, limit: number): HistoryEntry[] {
    return super.list(groupKey, this.resolveLimit?.(groupKey) ?? limit);
  }
}

let _store: HistoryStore | null = null;
let _resolver: HistoryLimitResolver | undefined;

/**
 * 获取共享历史存储（单例）。
 *
 * 第一次调用时可以用 `resolveLimit` 注入「按群取条数」的解析器；
 * 之后重复调用会复用同一实例（后传的解析器会被记住，便于测试重置）。
 */
export function getHistoryStore(resolveLimit?: HistoryLimitResolver): HistoryStore {
  if (resolveLimit) _resolver = resolveLimit;
  if (!_store) _store = new GroupLimitHistoryStore((key) => _resolver?.(key));
  return _store;
}

/** 重置单例（单测隔离用） */
export function resetHistoryStore(): void {
  _store = null;
  _resolver = undefined;
}

/** 用 appId 前缀隔离群历史（单账号下等价于 groupOpenid，保留多账号扩展） */
export function historyGroupKey(appId: string, groupId: string): string {
  return `${appId}:${groupId}`;
}

/** 从 groupKey（`appId:groupOpenid`）取回群 openid */
export function groupIdFromHistoryKey(groupKey: string): string {
  const idx = groupKey.indexOf(':');
  return idx < 0 ? groupKey : groupKey.slice(idx + 1);
}

/** 清空群历史（回复后调用，避免下次 @ 时重复组包） */
export function clearGroupHistory(appId: string, groupId: string): void {
  _store?.clear?.(historyGroupKey(appId, groupId));
}
