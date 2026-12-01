import { describe, it, expect, beforeEach } from 'vitest';
import {
  GroupLimitHistoryStore,
  getHistoryStore,
  groupIdFromHistoryKey,
  historyGroupKey,
  resetHistoryStore,
} from './history-store.ts';

const entry = (id: string) => ({
  senderId: 'u',
  senderName: '甲',
  content: id,
  timestamp: 1,
  messageId: id,
});

beforeEach(() => {
  resetHistoryStore();
});

describe('historyGroupKey / groupIdFromHistoryKey', () => {
  it('加上 appId 前缀，且能反解回群 openid', () => {
    const key = historyGroupKey('app1', 'GROUP_OPENID');
    expect(key).toBe('app1:GROUP_OPENID');
    expect(groupIdFromHistoryKey(key)).toBe('GROUP_OPENID');
  });

  it('没有分隔符时原样返回（防御式）', () => {
    expect(groupIdFromHistoryKey('bare')).toBe('bare');
  });
});

describe('GroupLimitHistoryStore——按群裁剪条数', () => {
  it('append 用解析器给出的条数覆盖调用方传的 limit', () => {
    const store = new GroupLimitHistoryStore((key) => (key === 'g:small' ? 1 : undefined));
    for (const id of ['a', 'b', 'c']) store.append('g:small', entry(id), 50);
    expect(store.list('g:small', 50).map((e) => e.messageId)).toEqual(['c']);

    for (const id of ['a', 'b', 'c']) store.append('g:big', entry(id), 50);
    expect(store.list('g:big', 50)).toHaveLength(3);
  });

  it('没有解析器时沿用调用方 limit', () => {
    const store = new GroupLimitHistoryStore();
    for (const id of ['a', 'b', 'c']) store.append('g', entry(id), 2);
    expect(store.list('g', 10)).toHaveLength(2);
  });

  it('list 也按解析器裁剪（避免调用方传大 limit 时越界）', () => {
    const store = new GroupLimitHistoryStore(() => 2);
    for (const id of ['a', 'b', 'c']) store.append('g', entry(id), 10);
    expect(store.list('g', 10)).toHaveLength(2);
  });
});

describe('getHistoryStore', () => {
  it('单例；后注入的解析器仍然生效', () => {
    const store = getHistoryStore(() => 1);
    store.append('k', entry('a'), 10);
    store.append('k', entry('b'), 10);
    expect(store.list('k', 10)).toHaveLength(1);

    const same = getHistoryStore(() => 5);
    expect(same).toBe(store);
    same.append('k2', entry('c'), 10);
    same.append('k2', entry('d'), 10);
    expect(same.list('k2', 10)).toHaveLength(2);
  });
});
