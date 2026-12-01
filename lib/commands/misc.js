import { getScopePeer, PLUGIN_VERSION, resolveGroupPolicy, sendMarkdownChunked } from "../shared/index.js";
import { describeSelf } from "./policy.js";
/** /bot-ping — 测试当前 dsh 与 QQ 连接的网络延迟 */
export function pingCommand() {
    return {
        name: 'bot-ping',
        category: 'qqbot',
        scope: 'all',
        description: '测试当前 dsh 与 QQ 连接的网络延迟',
        usage: [
            '/bot-ping',
            '',
            '测试 dsh 主机与 QQ 服务器之间的网络延迟。',
            '返回网络传输耗时和插件处理耗时。',
        ].join('\n'),
        handler: (ctx) => {
            const now = Date.now();
            const ts = ctx.message.timestamp;
            const eventTime = ts ? new Date(ts).getTime() : NaN;
            if (Number.isNaN(eventTime)) {
                return '✅ pong!';
            }
            const totalMs = now - eventTime;
            const qqToPlugin = ctx.receivedAt - eventTime;
            const pluginProcess = now - ctx.receivedAt;
            return [
                '✅ pong！',
                `⏱ 延迟: ${totalMs}ms`,
                `  ├ 网络传输: ${qqToPlugin}ms`,
                `  └ 插件处理: ${pluginProcess}ms`,
            ].join('\n');
        },
    };
}
/** /bot-version — 查看版本信息 */
export function versionCommand({ manager }) {
    return {
        name: 'bot-version',
        category: 'qqbot',
        scope: 'all',
        description: '查看版本信息',
        handler: () => {
            const current = manager.getEffectiveModel('c2c', '');
            const modelInfo = current ? `${current.provider}/${current.model}` : '宿主默认';
            return `dsh-qqbot v${PLUGIN_VERSION} | model: ${modelInfo}`;
        },
    };
}
/**
 * /bot-me（别名 /whoami）— 查看发送者身份标识与在本会话里的权限
 *
 * 私聊返回 user openid、群聊返回群成员 openid 与群 openid
 * （分别对应 access.c2cAllow / groupAllow 的名单 key）。群聊额外给出：
 * 本群是否在 `access.groups` 声明、成员门控开关、你在本群的角色。
 *
 * 存在意义：配群白名单不需要再去翻日志找 openid —— 群里 @bot 发一条就够了。
 */
export function meCommand({ manager, config }) {
    return {
        name: ['bot-me', 'whoami'],
        category: 'qqbot',
        scope: 'all',
        description: '查看你的 OpenID 与本会话权限',
        handler: async (cmdCtx) => {
            const senderId = cmdCtx.message.senderId ?? 'unknown';
            const groupOpenid = cmdCtx.message.groupOpenid;
            const lines = [];
            if (groupOpenid) {
                const gp = resolveGroupPolicy(config, groupOpenid);
                const policy = manager.userPolicies?.resolveInGroup(groupOpenid, senderId);
                lines.push(`👥 本群 OpenID：**${groupOpenid}**${gp.label ? ` · ${gp.label}` : ''}`);
                lines.push(`🆔 你在本群的 OpenID：**${senderId}**`);
                lines.push(`🚪 本群门控：${gp.memberGate ? '**开启**（一群人一议）' : '关闭（不校验发言者）'}`
                    + `${gp.declared ? '' : ' · ⚠️ 未在 `access.groups` 声明'}`
                    + ` · 未登记成员：${gp.unregistered === 'drop' ? '静默丢弃' : gp.unregistered === 'register' ? '回执并登记' : '回执 openid'}`);
                lines.push(`🎭 你在本群：**${describeSelf(manager, cmdCtx)}**`);
                lines.push(`📣 别人要 @ 你：发 \`<qqbot-at-user id="${senderId}"/>\`（群内 @ 只能用这个标签，纯文本「@名字」无效）`);
                if (!policy) {
                    lines.push('', '· 想开权限：把上面这串群成员 openid 发给管理员，或由管理员在本群发 `/grant <openid> member`');
                    lines.push('· 注意群成员 openid 与私聊 openid 不是同一串，别混用');
                }
                lines.push('', '> 群里发 `/users` 看本群全部成员与门控设置。');
            }
            else {
                lines.push(`🆔 你的 OpenID：**${senderId}**`);
                lines.push(`🎭 你的权限：**${describeSelf(manager, cmdCtx)}**`);
                lines.push('', '> `/users` 看全部已接入的号；`/grant` 改角色。');
            }
            await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
            return { kind: 'noop' };
        },
    };
}
/** /stop — 中止当前生成（隐藏） */
export function stopCommand({ manager }) {
    return {
        name: 'stop',
        category: 'agent',
        scope: 'all',
        description: '中止当前生成',
        hidden: true,
        handler: (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            const record = manager.getSessionRecord(scope, peerId);
            // 会话存在不等于正在生成：只有 agent 处于 running 才算有进行中的回复
            if (record === undefined || record.agent.status !== 'running') {
                return '当前没有进行中的生成';
            }
            // cancel 会让当前轮以 turn/end (kind=interrupted) 收尾，
            // 出站侧据此 flush 已生成的文本并关闭流式会话。
            record.agent.cancel({ kind: 'user' });
            return '已中止 ⛔';
        },
    };
}
//# sourceMappingURL=misc.js.map