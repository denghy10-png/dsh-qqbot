import { describe, expect, it } from 'vitest';
import { buildCrossSessionHint } from './inbound.ts';

describe('跨会话交办的等待纪律（2026-12-02：wait_agent 等不到 session_send 的回复）', () => {
  const hint = buildCrossSessionHint();

  it('有独立小节，且以空行结尾（与其它 hint 拼接时不粘连）', () => {
    expect(hint).toContain('[跨会话交办]');
    expect(hint.endsWith('\n\n')).toBe(true);
  });

  it('明确禁止拿 wait_agent 等跨会话回复，并说明它只覆盖本会话 agent 树', () => {
    expect(hint).toContain('wait_agent');
    expect(hint).toContain('session_send');
    expect(hint).toContain('不要用');
    expect(hint).toContain('子 agent');
  });

  it('写清回复是下一轮作为普通消息进来的，避免它阻塞本轮去等', () => {
    expect(hint).toContain('下一轮');
    expect(hint).toContain('普通消息');
  });

  it('给出两个不阻塞的确认手段：读对方 transcript、或用 schedule_create 定时查', () => {
    expect(hint).toContain('transcript');
    expect(hint).toContain('schedule_create');
  });

  it('不把本机路径写进上下文（这个仓是公开的）', () => {
    // 断言用「形状」而不是具体项目名：测试文件本身也会被发布，
    // 写死内部目录/项目名等于换个地方泄漏。
    expect(hint).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(hint).not.toContain('C:\\Users');
  });
});
