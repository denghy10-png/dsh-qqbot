/**
 * /bot-help 的「问答与进度」段落单测。
 *
 * 这段是用户理解「点了按钮之后会发生什么」的唯一入口，数字又依赖配置，
 * 所以断言要盯住：默认值下的文案、心跳关闭时的降级、以及不存在陈旧的硬编码分钟数。
 */
import { describe, it, expect } from 'vitest';
import { questionBehaviorLines } from './help.ts';

const DEFAULT_CFG = { heartbeatMs: 2 * 60 * 1000, askTimeoutMs: 30 * 60 * 1000 };

describe('questionBehaviorLines', () => {
  it('默认配置：讲清回执、多选编号、跳过/取消', () => {
    const text = questionBehaviorLines(DEFAULT_CFG).join('\n');
    expect(text).toContain('问答与进度');
    // 2026-11-29 用户反馈的核心：点完必须有回执
    expect(text).toContain('回执');
    expect(text).toContain('多选题');
    expect(text).toContain('跳过本题');
    expect(text).toContain('取消');
  });

  it('分钟数跟着配置走，不是写死的', () => {
    const text = questionBehaviorLines(DEFAULT_CFG).join('\n');
    expect(text).toContain('回合超过 2 分钟');
    expect(text).toContain('提问卡片 30 分钟没答');
    // 旧的 5 分钟口径不该再出现
    expect(text).not.toContain('5 分钟没答');

    const custom = questionBehaviorLines({ heartbeatMs: 5 * 60 * 1000, askTimeoutMs: 10 * 60 * 1000 }).join('\n');
    expect(custom).toContain('回合超过 5 分钟');
    expect(custom).toContain('提问卡片 10 分钟没答');
  });

  it('心跳关闭时说明「不会收到」，而不是宣称每 N 分钟一条', () => {
    const text = questionBehaviorLines({ heartbeatMs: 0, askTimeoutMs: 30 * 60 * 1000 }).join('\n');
    expect(text).toContain('进度心跳已关闭');
    // 不能再宣传「每 N 分钟推一条」（关闭档位里提到「任务仍在处理」是为了说明不会收到）
    expect(text).not.toContain('推一条「⏳');
  });

  it('给出排查日志路径，便于事后定位', () => {
    const text = questionBehaviorLines(DEFAULT_CFG).join('\n');
    expect(text).toContain('question-diag.log');
    expect(text).toContain('heartbeat');
  });
});
