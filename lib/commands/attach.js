import { getScopePeer } from "../shared/index.js";
export function attachCommand({ manager }) {
    return {
        name: ['attach', 'att'],
        category: 'agent',
        scope: 'all',
        description: '接管一条已有会话（用法: /attach 看列表，/attach 3 选第 3 条）',
        handler: async (cmdCtx) => {
            const service = manager.attachService;
            if (!service)
                return '⚠️ 接管模块未初始化';
            const { scope, peerId } = getScopePeer(cmdCtx);
            const msg = cmdCtx.message;
            const request = {
                scope,
                peerId,
                senderId: msg.senderId ?? peerId,
                replyTarget: { scope, targetId: peerId, msgId: msg.messageId },
            };
            const arg = (cmdCtx.command?.raw ?? '').trim();
            // 无参数：列出来让用户点
            if (!arg) {
                await service.present(request);
                return { kind: 'noop' };
            }
            // 纯数字：按序号（文本兜底，按钮被挡时的退路）
            if (/^\d+$/.test(arg)) {
                const text = await service.attachByIndex(request, Number(arg));
                return text === null ? { kind: 'noop' } : text;
            }
            // 完整 id
            if (arg.startsWith('session-'))
                return service.attachById(request, arg);
            return [
                '用法：',
                '· `/attach` —— 列出可接管的会话',
                '· `/attach 3` —— 接管第 3 条',
                '· `/attach session-…` —— 按 id 直接接管',
            ].join('\n');
        },
    };
}
//# sourceMappingURL=attach.js.map