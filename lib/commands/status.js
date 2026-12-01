import { getScopePeer, formatRelativeTime } from "../shared/index.js";
/** /bot-status — 查看当前会话状态 */
export function statusCommand({ manager, config }) {
    return {
        name: 'bot-status',
        category: 'qqbot',
        scope: 'all',
        description: '查看当前会话状态',
        handler: (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            const status = manager.getStatus(scope, peerId);
            if (!status.active)
                return '当前无活跃会话';
            const modelInfo = status.model ? `${status.provider}/${status.model}` : '宿主默认';
            const qc = manager.questionChannel?.diagnostics();
            const qcInfo = qc === undefined
                ? '未装配'
                : [
                    qc.wired ? 'ask 已包装' : qc.retrying ? 'ask 未包装(重试中)' : 'ask 未包装',
                    qc.answerer ? 'answerer 已注册' : 'answerer 未注册',
                    `待答 ${qc.pending}`,
                ].join(' · ');
            const hb = manager.heartbeat?.snapshot();
            const hbInfo = config.heartbeatMs <= 0
                ? '已关闭'
                : hb === undefined
                    ? '未装配'
                    : [
                        `每 ${Math.round(config.heartbeatMs / 1000)}s`,
                        `在跑 ${hb.active} 个回合`,
                        `本会话已推 ${hb.counts[status.sessionId ?? ''] ?? 0} 条`,
                    ].join(' · ');
            return [
                '📊 会话状态',
                `会话: ${status.sessionId ? status.sessionId.slice(0, 8) : '—'}`,
                `模型: ${modelInfo}`,
                `Preset: ${status.preset ?? '无'}`,
                `消息数: ${status.messageCount ?? 0}`,
                `提问通道: ${qcInfo}`,
                `进度心跳: ${hbInfo}`,
                `最后活动: ${formatRelativeTime(status.lastActivity)}`,
            ].join('\n');
        },
    };
}
//# sourceMappingURL=status.js.map