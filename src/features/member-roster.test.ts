import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import {
  MAX_MEMBERS_PER_GROUP,
  MAX_TEXT,
  configureMemberRoster,
  findSeenByPrefix,
  flushMemberRoster,
  listSeenMembers,
  memberRosterPath,
  memberRosterRecorder,
  recordSeenMember,
  resetMemberRoster,
} from './member-roster.ts';

const APP = 'app1';
const GID = 'GID1';
const M1 = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const M2 = 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF';

const logger = { info() {}, warn() {}, error() {}, debug() {} };

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roster-'));
  configureMemberRoster(join(dir, 'seen-members.json'));
});

afterEach(() => {
  resetMemberRoster();
  configureMemberRoster(undefined);
});

describe('recordSeenMember / listSeenMembers', () => {
  it('第一次见到就建条目，带名字与截断正文', () => {
    const at = Date.parse('2026-11-26T01:00:00.000Z');
    recordSeenMember(APP, GID, M1, { name: '甲', text: '  大家好\n我是甲  ', at });
    const [m] = listSeenMembers(APP, GID);
    expect(m).toMatchObject({ openid: M1, name: '甲', count: 1, lastText: '大家好 我是甲' });
    expect(m?.firstSeen).toBe('2026-11-26T01:00:00.000Z');
    expect(m?.lastSeen).toBe('2026-11-26T01:00:00.000Z');
  });

  it('重复出现累加次数、firstSeen 不变、名字缺省时保留旧的', () => {
    recordSeenMember(APP, GID, M1, { name: '甲', text: '一', at: Date.parse('2026-11-26T01:00:00.000Z') });
    recordSeenMember(APP, GID, M1, { text: '二', at: Date.parse('2026-11-26T02:00:00.000Z') });
    const [m] = listSeenMembers(APP, GID);
    expect(m).toMatchObject({ name: '甲', count: 2, lastText: '二' });
    expect(m?.firstSeen).toBe('2026-11-26T01:00:00.000Z');
    expect(m?.lastSeen).toBe('2026-11-26T02:00:00.000Z');
  });

  it('正文截断到 MAX_TEXT', () => {
    recordSeenMember(APP, GID, M1, { text: 'x'.repeat(200) });
    expect(listSeenMembers(APP, GID)[0]?.lastText?.length).toBe(MAX_TEXT);
  });

  it('按最近出现倒序', () => {
    recordSeenMember(APP, GID, M1, { at: Date.parse('2026-11-26T01:00:00.000Z') });
    recordSeenMember(APP, GID, M2, { at: Date.parse('2026-11-26T02:00:00.000Z') });
    expect(listSeenMembers(APP, GID).map((m) => m.openid)).toEqual([M2, M1]);
  });

  it('appId 不同不混用（群 openid 是 bot 视角的）', () => {
    recordSeenMember(APP, GID, M1);
    expect(listSeenMembers('other-app', GID)).toEqual([]);
  });

  it('空 openid 直接忽略', () => {
    expect(recordSeenMember(APP, GID, '')).toBeUndefined();
    expect(recordSeenMember(APP, '', M1)).toBeUndefined();
  });

  it('单群人数有上限，超出丢最旧的', () => {
    const base = Date.parse('2026-11-26T00:00:00.000Z');
    for (let i = 0; i < MAX_MEMBERS_PER_GROUP + 5; i++) {
      recordSeenMember(APP, GID, `OPENID${String(i).padStart(26, '0')}`, { at: base + i * 1000 });
    }
    const list = listSeenMembers(APP, GID);
    expect(list.length).toBe(MAX_MEMBERS_PER_GROUP);
    // 最旧的 5 个被挤掉
    expect(list.some((m) => m.openid === 'OPENID' + String(0).padStart(26, '0'))).toBe(false);
    expect(list.some((m) => m.openid === `OPENID${String(MAX_MEMBERS_PER_GROUP + 4).padStart(26, '0')}`)).toBe(true);
  });
});

describe('落盘与读回', () => {
  it('flush 后写文件，新实例能读回', () => {
    recordSeenMember(APP, GID, M1, { name: '甲', text: '你好' });
    flushMemberRoster();
    const raw = JSON.parse(readFileSync(memberRosterPath(), 'utf8')) as { groups: Record<string, unknown> };
    expect(Object.keys(raw.groups)).toEqual([GID]);

    resetMemberRoster(); // 模拟进程重启
    expect(listSeenMembers(APP, GID)[0]).toMatchObject({ openid: M1, name: '甲', lastText: '你好' });
  });

  it('写前合并：磁盘上别人的条目不会被我覆盖', () => {
    const file = memberRosterPath();
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        groups: { [GID]: { appId: APP, members: { [M2]: { openid: M2, firstSeen: '2026-11-25T00:00:00.000Z', lastSeen: '2026-11-25T00:00:00.000Z', count: 3 } } } },
      }),
      'utf8',
    );
    resetMemberRoster();
    recordSeenMember(APP, GID, M1, { at: Date.parse('2026-11-26T00:00:00.000Z') });
    flushMemberRoster();

    resetMemberRoster();
    const list = listSeenMembers(APP, GID);
    expect(list.map((m) => m.openid).sort()).toEqual([M1, M2].sort());
  });

  it('文件损坏按空名册处理，不抛错', () => {
    writeFileSync(memberRosterPath(), '{ not json', 'utf8');
    resetMemberRoster();
    expect(listSeenMembers(APP, GID)).toEqual([]);
    recordSeenMember(APP, GID, M1);
    expect(listSeenMembers(APP, GID)).toHaveLength(1);
  });
});

describe('findSeenByPrefix', () => {
  it('按前缀匹配名册成员', () => {
    recordSeenMember(APP, GID, M1);
    expect(findSeenByPrefix(APP, GID, 'a1b2')?.map((m) => m.openid)).toEqual([M1]);
    expect(findSeenByPrefix(APP, GID, 'zzzz')).toEqual([]);
    expect(findSeenByPrefix(APP, GID, '  ')).toEqual([]);
  });
});

describe('memberRosterRecorder', () => {
  function ctx(message: Record<string, unknown>) {
    return { message } as unknown as MiddlewareContext;
  }

  it('群消息记名册，并继续走下一个中间件', async () => {
    let called = 0;
    const mw = memberRosterRecorder(APP, logger);
    await mw(
      ctx({ kind: 'group', groupOpenid: GID, senderId: M1, senderName: '甲', content: '在吗', timestamp: '2026-11-26T01:00:00.000Z' }),
      async () => {
        called += 1;
      },
    );
    expect(called).toBe(1);
    expect(listSeenMembers(APP, GID)[0]).toMatchObject({ openid: M1, name: '甲', lastText: '在吗' });
  });

  it('私聊消息不记（名册只服务群）', async () => {
    let called = 0;
    const mw = memberRosterRecorder(APP, logger);
    await mw(ctx({ kind: 'c2c', senderId: M1, content: 'hi' }), async () => {
      called += 1;
    });
    expect(called).toBe(1);
    expect(listSeenMembers(APP, GID)).toEqual([]);
  });

  it('缺 groupOpenid / senderId 时跳过，不抛错', async () => {
    const mw = memberRosterRecorder(APP, logger);
    await mw(ctx({ kind: 'group', senderId: M1 }), async () => {});
    await mw(ctx({ kind: 'group', groupOpenid: GID }), async () => {});
    expect(listSeenMembers(APP, GID)).toEqual([]);
  });

  it('被 @ 到的第三方也记（via=mention），但自己说话的记成 sender', async () => {
    const mw = memberRosterRecorder(APP, logger);
    await mw(
      ctx({
        kind: 'group',
        groupOpenid: GID,
        senderId: M1,
        senderName: '甲',
        content: `<@!1234567890> 你去叫一下 ${M2}`,
        timestamp: '2026-03-15T02:19:28.000Z',
        mentions: [
          { member_openid: M1, member_name: '甲', is_you: false }, // 发送者自己，跳过
          { member_openid: M2, member_name: '测试成员甲', is_you: false },
          { member_openid: 'SELF', is_you: true }, // @ 的是本 bot，跳过
        ],
      }),
      async () => {},
    );

    const members = listSeenMembers(APP, GID);
    expect(members.map((m) => [m.openid, m.via]).sort()).toEqual([
      [M1, 'sender'],
      [M2, 'mention'],
    ]);
    const mentioned = members.find((m) => m.openid === M2);
    expect(mentioned?.name).toBe('测试成员甲');
    expect(mentioned?.lastText).toContain('被 甲 @ 到');
  });

  it('先被 @ 见到、后来自己开口 → via 升级为 sender', async () => {
    const mw = memberRosterRecorder(APP, logger);
    await mw(
      ctx({
        kind: 'group',
        groupOpenid: GID,
        senderId: M1,
        content: '叫一下它',
        mentions: [{ member_openid: M2, member_name: '测试成员甲' }],
      }),
      async () => {},
    );
    expect(listSeenMembers(APP, GID).find((m) => m.openid === M2)?.via).toBe('mention');

    await mw(
      ctx({ kind: 'group', groupOpenid: GID, senderId: M2, senderName: '测试成员甲', content: '到' }),
      async () => {},
    );
    const second = listSeenMembers(APP, GID).find((m) => m.openid === M2);
    expect(second).toMatchObject({ via: 'sender', lastText: '到', count: 2 });
  });
});
