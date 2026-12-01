import { describe, expect, it, beforeEach } from 'vitest';
import { resolve } from 'node:path';
import { PLUGIN_ROOT } from '../shared/dirs.ts';
import {
  MAX_PENDING_ASKERS,
  MENTION_DEDUPE_WINDOW_MS,
  applyGroupMention,
  buildAtUserTag,
  groupMentionEnabled,
  installGroupMention,
  recordGroupSender,
  resetGroupMentionState,
  resolveGroupSender,
  type MentionableBot,
} from './group-mention.ts';
import type { GroupPolicyConfigSource } from '../shared/group-policy.ts';
import { buildGroupConfigHint, buildGroupMentionHint, buildGroupSendHint, buildGroupWorkHint } from '../transport/inbound.ts';

const GROUP = 'ABCD0000000000000000000000000000';
const SENDER = 'EF010000000000000000000000000000';
const SENDER2 = 'EF020000000000000000000000000000';

function config(overrides: Partial<GroupPolicyConfigSource> = {}): GroupPolicyConfigSource {
  return {
    requireMention: true,
    historyLimit: 10,
    mentionReplyInGroup: true,
    access: {
      c2cMode: 'allowlist',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
      pairing: false,
      pairingRole: 'member',
      users: {},
      groups: {},
    } as GroupPolicyConfigSource['access'],
    ...overrides,
  };
}

beforeEach(() => {
  resetGroupMentionState();
});

describe('记录提问者', () => {
  it('记录后可按群取回', () => {
    recordGroupSender(GROUP, SENDER);
    expect(resolveGroupSender(GROUP)).toBe(SENDER);
  });

  it('同群新提问者排在后面（先来先 @，不会把 A 的回复 @ 到 B 头上）', () => {
    recordGroupSender(GROUP, SENDER);
    recordGroupSender(GROUP, SENDER2);
    expect(resolveGroupSender(GROUP)).toBe(SENDER);
  });

  it('同一个人连着发只排一次', () => {
    recordGroupSender(GROUP, SENDER);
    recordGroupSender(GROUP, SENDER);
    recordGroupSender(GROUP, SENDER);
    expect(resolveGroupSender(GROUP)).toBe(SENDER);
    // 消费一次后就没人了
    applyGroupMention('回复', 'group', GROUP);
    expect(resolveGroupSender(GROUP)).toBeUndefined();
  });

  it('队列有上限，超出丢最旧的', () => {
    for (let i = 0; i < MAX_PENDING_ASKERS + 3; i++) recordGroupSender(GROUP, `id${i}`);
    expect(resolveGroupSender(GROUP)).toBe('id3');
  });

  it('空参数不写入', () => {
    recordGroupSender('', SENDER);
    recordGroupSender(GROUP, '');
    expect(resolveGroupSender(GROUP)).toBeUndefined();
  });
});

describe('群聊：自动 @ 提问者', () => {
  it('前置标签', () => {
    recordGroupSender(GROUP, SENDER);
    const out = applyGroupMention('收到', 'group', GROUP);
    expect(out).toBe(`${buildAtUserTag(SENDER)} 收到`);
    expect(out).toContain(`<qqbot-at-user id="${SENDER}"/>`);
  });

  it('没有提问者记录 → 原样返回', () => {
    expect(applyGroupMention('收到', 'group', GROUP)).toBe('收到');
  });

  it('两个人先后问：两条回复分别 @ 到各自', () => {
    recordGroupSender(GROUP, SENDER);
    recordGroupSender(GROUP, SENDER2);
    let now = 1_000;
    const opts = { now: () => now };
    expect(applyGroupMention('回 A', 'group', GROUP, opts)).toContain(buildAtUserTag(SENDER));
    now += MENTION_DEDUPE_WINDOW_MS + 1;
    expect(applyGroupMention('回 B', 'group', GROUP, opts)).toContain(buildAtUserTag(SENDER2));
  });

  it('正文里模型自己写了标签 → 不再前置', () => {
    recordGroupSender(GROUP, SENDER);
    const text = `<qqbot-at-user id="${SENDER2}"/> 我找他`;
    expect(applyGroupMention(text, 'group', GROUP)).toBe(text);
  });

  it('去重窗口内同一群只 @ 一次（长回复切块不重复提醒）', () => {
    recordGroupSender(GROUP, SENDER);
    let now = 1_000;
    const opts = { now: () => now };
    const first = applyGroupMention('第一块', 'group', GROUP, opts);
    now += 1_000;
    const second = applyGroupMention('第二块', 'group', GROUP, opts);
    expect(first).toContain(buildAtUserTag(SENDER));
    expect(second).toBe('第二块');
  });

  it('过了去重窗口、且又有新提问才重新 @', () => {
    recordGroupSender(GROUP, SENDER);
    let now = 1_000;
    const opts = { now: () => now };
    applyGroupMention('第一块', 'group', GROUP, opts);
    now += MENTION_DEDUPE_WINDOW_MS + 1;
    // 提问者已被上一条回复消费掉：没有新提问就不 @
    expect(applyGroupMention('无新提问', 'group', GROUP, opts)).toBe('无新提问');
    recordGroupSender(GROUP, SENDER);
    expect(applyGroupMention('新一轮回复', 'group', GROUP, opts)).toContain(buildAtUserTag(SENDER));
  });

  it('不同群的去重互不影响', () => {
    recordGroupSender(GROUP, SENDER);
    recordGroupSender('OTHER-GROUP', SENDER2);
    let now = 1_000;
    const opts = { now: () => now };
    expect(applyGroupMention('a', 'group', GROUP, opts)).toContain(buildAtUserTag(SENDER));
    now += 100;
    expect(applyGroupMention('b', 'group', 'OTHER-GROUP', opts)).toContain(buildAtUserTag(SENDER2));
  });

  it('开关关掉 → 不前置，但正文里的标签保留', () => {
    recordGroupSender(GROUP, SENDER);
    expect(applyGroupMention('收到', 'group', GROUP, { enabled: false })).toBe('收到');
    const text = `<qqbot-at-user id="${SENDER2}"/> 收到`;
    expect(applyGroupMention(text, 'group', GROUP, { enabled: false })).toBe(text);
  });
});

describe('群聊：群级开关覆盖全局', () => {
  it('未声明群跟随全局（默认开）', () => {
    expect(groupMentionEnabled(config(), GROUP)).toBe(true);
  });

  it('全局关 → 未声明群不 @', () => {
    expect(groupMentionEnabled(config({ mentionReplyInGroup: false }), GROUP)).toBe(false);
  });

  it('群级声明可开可关，优先于全局', () => {
    const off = config();
    off.access!.groups = { [GROUP]: { label: 'x', memberGate: true, unregistered: 'receipt', mentionReplyInGroup: false, users: {} } };
    expect(groupMentionEnabled(off, GROUP)).toBe(false);
    expect(groupMentionEnabled(off, 'OTHER')).toBe(true);

    const on = config({ mentionReplyInGroup: false });
    on.access!.groups = { [GROUP]: { label: 'x', memberGate: true, unregistered: 'receipt', mentionReplyInGroup: true, users: {} } };
    expect(groupMentionEnabled(on, GROUP)).toBe(true);
    expect(groupMentionEnabled(on, 'OTHER')).toBe(false);
  });
});

describe('私聊：剥掉群标签', () => {
  it('标签在 C2C 里被剥掉（否则是一串字面文字）', () => {
    expect(applyGroupMention(`<qqbot-at-user id="${SENDER}"/> 你好`, 'c2c', SENDER)).toBe('你好');
  });

  it('没有标签时原样返回（不动正文格式）', () => {
    expect(applyGroupMention('  缩进保留\n第二行', 'c2c', SENDER)).toBe('  缩进保留\n第二行');
  });
});

describe('教模型怎么 @ 人（注入群上下文）', () => {
  it('给出标签语法、提问者 openid、已登记成员', () => {
    const hint = buildGroupMentionHint(SENDER, [
      { openid: SENDER2, label: '张三' },
      { openid: 'FF03', label: '' },
    ]);
    expect(hint).toContain('[群内 @ 人]');
    expect(hint).toContain('<qqbot-at-user id="对方群内 member_openid"/>');
    expect(hint).toContain(`提问者（本群 openid）：${SENDER}`);
    expect(hint).toContain(`张三=${SENDER2}`);
    expect(hint).toContain('未命名=FF03');
    expect(hint.endsWith('\n\n')).toBe(true);
  });

  it('没有已登记成员时不留空行，但仍给出玩法与求助路径', () => {
    const hint = buildGroupMentionHint(SENDER, []);
    expect(hint).not.toContain('本群已登记成员');
    expect(hint).toContain('/whoami');
  });

  it('成员再多也只带 20 个（控制 token）', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ openid: `id${i}`, label: `m${i}` }));
    const hint = buildGroupMentionHint(SENDER, many);
    expect(hint).toContain('m19=id19');
    expect(hint).not.toContain('m20=id20');
  });
});

describe('群聊工具习惯（防全盘扫描超时）', () => {
  it('明确禁止对 C 盘用户目录做全盘 glob/grep', () => {
    const hint = buildGroupWorkHint();
    expect(hint).toContain('[群聊工具习惯]');
    expect(hint).toContain('glob/grep');
    expect(hint).toContain('30 秒');
    expect(hint.endsWith('\n\n')).toBe(true);
  });

  it('要求产物落在当前工作目录（本群专属目录）', () => {
    expect(buildGroupWorkHint()).toContain('当前工作目录');
  });
});

describe('群里主动发消息（2026-12-02：它说「我没有群通道」）', () => {
  it('给出本插件推送脚本 + 本群 target，并强调先 --dry', () => {
    const hint = buildGroupSendHint(GROUP);
    expect(hint).toContain('[群里主动发消息]');
    expect(hint).toContain('tools');
    expect(hint).toContain('push.js');
    expect(hint).toContain(`--target group:${GROUP}`);
    expect(hint).toContain('--dry');
    expect(hint.endsWith('\n\n')).toBe(true);
  });

  it('脚本路径按 PLUGIN_ROOT 现算，源码里不出现本机目录（这个仓是公开的）', () => {
    const hint = buildGroupSendHint(GROUP);
    // 必须是「运行时算出来的真实绝对路径」：仓里不写死，跑起来才对得上
    expect(hint).toContain(resolve(PLUGIN_ROOT, 'tools', 'push.js'));
  });

  it('拿不到群 openid 时降级为占位符，而不是拼出 group:undefined', () => {
    expect(buildGroupSendHint()).toContain('group:<群 openid>');
    expect(buildGroupSendHint()).not.toContain('undefined');
  });

  it('写清「已发送 ≠ 已送达」与配额，避免它拿 push 结果冒充送达', () => {
    const hint = buildGroupSendHint(GROUP);
    expect(hint).toContain('不等于群里真出现了');
    expect(hint).toContain('配额');
    expect(hint).toContain('qqbot_send_file');
    expect(hint).toContain('send 脚本');
  });
});

describe('本机配置在哪（防满盘找别的系统的配置）', () => {
  it('给出 users.json 与 profile 配置的真实位置', () => {
    const hint = buildGroupConfigHint();
    expect(hint).toContain('[本机配置在哪]');
    expect(hint).toContain('~/.dsh-qqbot/users.json');
    expect(hint).toContain('cordis.patch.yml');
    expect(hint.endsWith('\n\n')).toBe(true);
  });

  it('明确禁止群聊里自己去改 profile 配置', () => {
    const hint = buildGroupConfigHint();
    expect(hint).toContain('群聊里不要自己改它');
    expect(hint).toContain('热重载');
    expect(hint).toContain('请用户退出 Desktop 后自己改');
  });

  it('点明本插件没有 allowFrom/groupAllowFrom 这两个键', () => {
    const hint = buildGroupConfigHint();
    expect(hint).toContain('access.groups');
    expect(hint).toContain('access.c2c');
    expect(hint).toContain('`allowFrom` / `groupAllowFrom` 是别的机器人框架的说法');
    expect(hint).toContain('别去翻它们的配置文件');
  });
});

describe('installGroupMention：两条出站路径都覆盖', () => {
  function fakeBot(): MentionableBot & { calls: Array<[string, unknown]> } {
    const calls: Array<[string, unknown]> = [];
    return {
      calls,
      async sendMarkdown(target, content) {
        calls.push(['sendMarkdown', { target, content }]);
        return {};
      },
      async send(request) {
        calls.push(['send', request]);
        return {};
      },
    };
  }

  it('sendMarkdown 路径：群里前置 @', async () => {
    recordGroupSender(GROUP, SENDER);
    const bot = fakeBot();
    installGroupMention(bot, config());
    await bot.sendMarkdown({ scope: 'group', targetId: GROUP }, '收到');
    expect(bot.calls[0][1]).toEqual({ target: { scope: 'group', targetId: GROUP }, content: `${buildAtUserTag(SENDER)} 收到` });
  });

  it('send({msgType:2}) 路径（event_id 回复）也前置 @', async () => {
    recordGroupSender(GROUP, SENDER);
    const bot = fakeBot();
    installGroupMention(bot, config());
    await bot.send({ msgType: 2, target: { scope: 'group', targetId: GROUP }, markdown: { content: '收到' } });
    const request = bot.calls[0][1] as { markdown: { content: string } };
    expect(request.markdown.content).toBe(`${buildAtUserTag(SENDER)} 收到`);
  });

  it('非 markdown 的 send 不动', async () => {
    recordGroupSender(GROUP, SENDER);
    const bot = fakeBot();
    installGroupMention(bot, config());
    await bot.send({ msgType: 0, target: { scope: 'group', targetId: GROUP }, content: 'raw' } as never);
    expect(bot.calls[0][1]).toEqual({ msgType: 0, target: { scope: 'group', targetId: GROUP }, content: 'raw' });
  });

  it('C2C 走同一条包装也会剥标签', async () => {
    const bot = fakeBot();
    installGroupMention(bot, config());
    await bot.sendMarkdown({ scope: 'c2c', targetId: SENDER }, `<qqbot-at-user id="${SENDER2}"/> 你好`);
    expect((bot.calls[0][1] as { content: string }).content).toBe('你好');
  });

  it('变换出错不吞消息（返回原文）', async () => {
    const bot = fakeBot();
    installGroupMention(bot, config());
    // 用极端的 targetId 制造异常：enabled 解析时 config.access 被替换成会抛错的 getter
    const boom = config();
    Object.defineProperty(boom, 'access', { get() { throw new Error('boom'); } });
    const bot2 = fakeBot();
    installGroupMention(bot2, boom);
    await bot2.sendMarkdown({ scope: 'group', targetId: GROUP }, '原文');
    expect((bot2.calls[0][1] as { content: string }).content).toBe('原文');
  });
});
