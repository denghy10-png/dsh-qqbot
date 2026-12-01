/**
 * /attach — 把当前 QQ 会话接到一条**已存在**的 dsh 会话上。
 *
 * 为什么需要它：插件默认给每个 QQ peer 在 `~/.dsh-qqbot/workspace` 里铸新会话，
 * 于是桌面端会话列表里堆出一串「未分类」。接管的语义是「先选一条已有会话，
 * 以后就在这条里聊」，从而沿用该会话原有的项目目录、历史与预设。
 *
 * 用法：
 *   `/attach`            → 列出候选（带序号按钮）
 *   `/attach 3`          → 接管列表里第 3 条（10 分钟内有效）
 *   `/attach session-…`  → 直接按 id 接管
 *
 * 命令本身**不建会话**：没有绑定关系时会话层抛 `AttachRequiredError`，
 * 入站层接住后调用同一个 AttachService 渲染列表，两条入口行为一致。
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer } from '../shared/index.ts';
import type { AttachRequest } from '../features/attach-channel.ts';

export function attachCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: ['attach', 'att'],
    category: 'agent',
    scope: 'all',
    description: '接管一条已有会话（用法: /attach 看列表，/attach 3 选第 3 条）',
    handler: async (cmdCtx) => {
      const service = manager.attachService;
      if (!service) return '⚠️ 接管模块未初始化';

      const { scope, peerId } = getScopePeer(cmdCtx);
      const msg = cmdCtx.message;
      const request: AttachRequest = {
        scope,
        peerId,
        senderId: msg.senderId ?? peerId,
        replyTarget: { scope, targetId: peerId, msgId: msg.messageId },
      };

      const arg = (cmdCtx.command?.raw ?? '').trim();

      // 无参数：列出来让用户点
      if (!arg) {
        await service.present(request);
        return { kind: 'noop' as const };
      }

      // 纯数字：按序号（文本兜底，按钮被挡时的退路）
      if (/^\d+$/.test(arg)) {
        const text = await service.attachByIndex(request, Number(arg));
        return text === null ? { kind: 'noop' as const } : text;
      }

      // 完整 id
      if (arg.startsWith('session-')) return service.attachById(request, arg);

      return [
        '用法：',
        '· `/attach` —— 列出可接管的会话',
        '· `/attach 3` —— 接管第 3 条',
        '· `/attach session-…` —— 按 id 直接接管',
      ].join('\n');
    },
  };
}
