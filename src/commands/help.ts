/**
 * /bot-help — 查看所有指令，按「通用能力 / QQ 机器人特有」分组展示
 *
 * 通用能力：对应底层 dsh agent 能力（new/compact/model/stop），无前缀
 * QQBot 特有：插件自身封装（bot-ping/bot-version/bot-status/bot-help），带 bot- 前缀
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { sendMarkdownChunked, PLUGIN_VERSION } from '../shared/index.ts';

/**
 * 问答与进度这一段（纯函数，便于单测）。
 *
 * 全部按当前配置实时算，免得配置改了文档还写着旧数字。
 */
export function questionBehaviorLines(config: { heartbeatMs: number; askTimeoutMs: number }): string[] {
  const lines: string[] = ['**问答与进度**', ''];
  lines.push('- 点序号按钮＝作答，点完立刻收到「✅ 已选 N」回执，随后模型继续干活');
  lines.push('- 多选题给的是编号作答：直接回 `1,3` 这样的编号，或直接说你的想法');
  lines.push('- 「跳过本题」略过这题；「取消」会真的停掉当前回合（不是只关掉卡片）');
  if (config.heartbeatMs > 0) {
    const hbMin = Math.round(config.heartbeatMs / 60_000);
    lines.push(
      `- 回合超过 ${hbMin} 分钟：每 ${hbMin} 分钟推一条「⏳ 任务仍在处理（已 N 分钟）」，带上当前动作；被动回复额度不够时自动改主动推送`,
    );
    lines.push('- 发卡片等你作答期间心跳静默（不催你），你一作答就自动恢复');
  } else {
    lines.push('- 进度心跳已关闭（heartbeatMs = 0），长回合不会收到「任务仍在处理」');
  }
  lines.push(
    `- 提问卡片 ${Math.round(config.askTimeoutMs / 60_000)} 分钟没答才判超时（超时后模型接着收尾，不会白等）`,
  );
  lines.push(
    '- 排查日志：`~/.dsh-qqbot/question-diag.log`，阶段 `wire`/`route`/`send`/`click`/`interaction`/`answer`/`notify`/`heartbeat`',
  );
  return lines;
}

/** /bot-help — 分组查看所有指令 */
export function helpCommand(
  { config }: CommandDeps,
  allCommands: () => CategorizedCommand[],
): CategorizedCommand {
  return {
    name: 'bot-help',
    category: 'qqbot',
    scope: 'all',
    description: '查看所有指令',
    handler: async (cmdCtx) => {
      const agentCmds: CategorizedCommand[] = [];
      const qqbotCmds: CategorizedCommand[] = [];
      for (const cmd of allCommands()) {
        if (cmd.hidden) continue;
        (cmd.category === 'agent' ? agentCmds : qqbotCmds).push(cmd);
      }

      const render = (cmds: CategorizedCommand[]): string[] => {
        const out: string[] = [];
        for (const cmd of cmds) {
          const name = Array.isArray(cmd.name) ? cmd.name[0] : cmd.name;
          const scopeTag = cmd.scope === 'c2c' ? ' 💬私聊' : cmd.scope === 'group' ? ' 👥群聊' : '';
          out.push(`<qqbot-cmd-input text="/${name}" show="/${name}"/>${scopeTag} ${cmd.description ?? ''}`);
        }
        return out;
      };

      const lines: string[] = ['### 🤖 QQ 机器人指令', ''];

      if (agentCmds.length > 0) {
        lines.push('**通用能力**', '', ...render(agentCmds), '');
      }
      if (qqbotCmds.length > 0) {
        lines.push('**插件内置指令**', '', ...render(qqbotCmds), '');
      }

      // 行为约定不体现在指令列表里，但用户最需要知道：点按钮之后会发生什么、
      // 长时间没消息到底是死了还是在干活、超时前能等多久。
      lines.push(...questionBehaviorLines(config));

      lines.push('', `> dsh-qqbot v${PLUGIN_VERSION}`);
      await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
      return { kind: 'noop' as const };
    },
  };
}
