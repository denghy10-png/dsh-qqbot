import { describe, it, expect } from 'vitest';
import {
  detectMentionInContent,
  isAddressedToBot,
  normalizeMentions,
} from './mention-detect.ts';

const APP = '1234567890';
const OTHER = 'B'.repeat(32);

describe('normalizeMentions', () => {
  it('认 member_openid + member_name', () => {
    expect(normalizeMentions([{ member_openid: OTHER, member_name: '测试成员甲' }])).toEqual([
      { openid: OTHER, name: '测试成员甲', isYou: false },
    ]);
  });

  it('字段名不统一也能认（openid / id / username）', () => {
    expect(normalizeMentions([{ openid: 'X'.repeat(32), username: '甲' }])[0]).toMatchObject({
      openid: 'X'.repeat(32),
      name: '甲',
    });
    expect(normalizeMentions([{ id: 'Y'.repeat(32) }])[0]).toMatchObject({ openid: 'Y'.repeat(32) });
  });

  it('嵌套一层（member / user）也能认', () => {
    expect(normalizeMentions([{ member: { member_openid: OTHER }, member_name: '乙' }])[0]).toMatchObject({
      openid: OTHER,
      name: '乙',
    });
  });

  it('is_you / isYou / 1 / "1" 都当成「@ 的是本 bot」', () => {
    for (const flag of [true, 1, '1', 'true']) {
      expect(normalizeMentions([{ openid: OTHER, is_you: flag }])[0]?.isYou).toBe(true);
    }
    expect(normalizeMentions([{ openid: OTHER, isYou: true }])[0]?.isYou).toBe(true);
  });

  it('`bot: true` 是「被 @ 的是机器人」，不是「@ 的是本 bot」', () => {
    // 2026-11-26 实测：一条消息 @ 了 4 个 bot + 1 个人，只有 `bot` 字段能区分，
    // 早先把它当 is_you 读 → 未登记回执会对着别人的 @ 也发出去
    const [m] = normalizeMentions([{ member_openid: OTHER, member_name: '测试成员乙', bot: true }]);
    expect(m).toMatchObject({ openid: OTHER, name: '测试成员乙', isYou: false, isBot: true });
    // 人类被 @ 时没有 bot 字段
    expect(normalizeMentions([{ member_openid: OTHER, bot: false }])[0]?.isBot).toBeUndefined();
  });

  it('非数组 / 垃圾项返回空，不做猜测', () => {
    expect(normalizeMentions(undefined)).toEqual([]);
    expect(normalizeMentions('nope')).toEqual([]);
    expect(normalizeMentions([null, 42, {}, 'x'])).toEqual([]);
  });
});

describe('detectMentionInContent', () => {
  it('认 <@!appId> 与 <@appId>', () => {
    expect(detectMentionInContent(`<@!${APP}> 你好`, APP)).toBe(true);
    expect(detectMentionInContent(`<@${APP}> 你好`, APP)).toBe(true);
  });

  it('别的 appId / 空值不算', () => {
    expect(detectMentionInContent('<@!9999999999> 你好', APP)).toBe(false);
    expect(detectMentionInContent('', APP)).toBe(false);
    expect(detectMentionInContent('你好', undefined)).toBe(false);
  });
});

describe('isAddressedToBot', () => {
  it('GROUP_AT_MESSAGE_CREATE 最权威：正文里啥都没有也算被 @', () => {
    expect(isAddressedToBot({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE' }, APP)).toBe(true);
  });

  it('GROUP_MESSAGE_CREATE + mentions 里 is_you → 被 @', () => {
    expect(
      isAddressedToBot(
        { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [{ openid: APP, is_you: true }] },
        APP,
      ),
    ).toBe(true);
  });

  it('GROUP_MESSAGE_CREATE + 只 @ 了别人 → 没冲本 bot 说', () => {
    expect(
      isAddressedToBot(
        { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [{ openid: OTHER }] },
        APP,
      ),
    ).toBe(false);
    // @ 的是**别的机器人**（bot: true）也不算冲本 bot 说
    expect(
      isAddressedToBot(
        { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [{ openid: OTHER, isBot: true }] },
        APP,
      ),
    ).toBe(false);
  });

  it('GROUP_MESSAGE_CREATE + 正文带 <@!appId> → 被 @（全量权限下的兜底）', () => {
    expect(
      isAddressedToBot({ kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', content: `<@!${APP}> 在吗` }, APP),
    ).toBe(true);
  });

  it('非群聊一律算「冲着本 bot」（私聊没有 @ 概念）', () => {
    expect(isAddressedToBot({ kind: 'c2c' }, APP)).toBe(true);
  });

  it('没有消息对象 → false', () => {
    expect(isAddressedToBot(undefined, APP)).toBe(false);
  });
});
