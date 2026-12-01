import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import { grantCommand, renderGroupUsers } from './policy.ts';
import { UserPolicyStore, resetUserPolicyRuntimeState } from '../middleware/user-policy.ts';
import { configureMemberRoster, recordSeenMember, resetMemberRoster } from '../features/member-roster.ts';
import type { ImQQBotConfig } from '../config.ts';

const APP = 'app-test';
const GID = 'BBBB0000000000000000000000000001';
const MEMBER = 'EEEE0000000000000000000000000001';
const STRANGER = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function makeConfig(): ImQQBotConfig {
  return {
    appId: APP,
    access: {
      c2cMode: 'open',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
      pairing: false,
      pairingRole: 'member',
      users: {},
      groups: {
        [GID]: {
          label: '内部群',
          memberGate: true,
          unregistered: 'receipt',
          users: { [MEMBER]: { role: 'admin', label: '甲' } },
        },
      },
    },
    textChunkLimit: 4500,
  } as unknown as ImQQBotConfig;
}

/** SDK 的 `command.raw` 是「命令名之后的参数串」（slash-command.js: `raw: rest`） */
function groupCtx(args: string): SlashCommandHandlerContext {
  return {
    message: { kind: 'group', groupOpenid: GID, senderId: MEMBER },
    command: { name: 'grant', args: args.split(/\s+/), raw: args },
  } as unknown as SlashCommandHandlerContext;
}

let dir = '';
let store: UserPolicyStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'policy-'));
  configureMemberRoster(join(dir, 'seen-members.json'));
  resetUserPolicyRuntimeState();
  store = new UserPolicyStore(makeConfig().access, silentLogger, join(dir, 'users.json'));
});

afterEach(() => {
  resetMemberRoster();
  configureMemberRoster(undefined);
});

describe('renderGroupUsers：名册里的「见过但未登记」', () => {
  it('列出未登记者的整串 openid、出现次数与最近一句', () => {
    recordSeenMember(APP, GID, STRANGER, { name: '路人', text: '我来看看' });
    recordSeenMember(APP, GID, STRANGER, { text: '还在' });
    const text = renderGroupUsers(store, makeConfig(), GID);

    expect(text).toContain('本群见过但未登记（1）');
    expect(text).toContain(STRANGER);
    expect(text).toContain('见 2 次');
    expect(text).toContain('“还在”');
    expect(text).toContain('/grant');
  });

  it('已登记的成员不会重复出现在名册段', () => {
    recordSeenMember(APP, GID, MEMBER, { name: '甲' });
    const text = renderGroupUsers(store, makeConfig(), GID);
    expect(text).not.toContain('本群见过但未登记');
    expect(text).toContain(MEMBER);
  });

  it('名册为空时不渲染该段', () => {
    const text = renderGroupUsers(store, makeConfig(), GID);
    expect(text).not.toContain('本群见过但未登记');
  });
});

describe('群内 /grant：名册兜底', () => {
  it('只给前缀时明确报候选，不把前缀写成 openid', async () => {
    recordSeenMember(APP, GID, STRANGER, { name: '路人' });
    const cmd = grantCommand({ manager: { userPolicies: store } as never, config: makeConfig(), logger: silentLogger });
    const out = await cmd.handler!(groupCtx(`${STRANGER.slice(0, 8)} guest`), {} as never);

    expect(typeof out).toBe('string');
    expect(out as string).toContain('只是前缀');
    expect(out as string).toContain(STRANGER);
    expect(store.listGroup(GID).map((p) => p.openid)).toEqual([MEMBER]);
  });

  it('粘贴整串时正常登记成本群成员', async () => {
    recordSeenMember(APP, GID, STRANGER, { name: '路人' });
    const cmd = grantCommand({ manager: { userPolicies: store } as never, config: makeConfig(), logger: silentLogger });
    const out = await cmd.handler!(groupCtx(`${STRANGER} guest`), {} as never);

    expect(out as string).toContain('已把');
    expect(store.listGroup(GID).map((p) => p.openid).sort()).toEqual([MEMBER, STRANGER].sort());
    const registered = store.listGroup(GID).find((p) => p.openid === STRANGER);
    expect(registered?.role).toBe('guest');
    expect(registered?.guestTier).toBe(true);
  });
});
