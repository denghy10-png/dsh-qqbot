/** 取某群的显式声明（未声明 → undefined） */
export function groupAccessOf(access, groupOpenid) {
    if (!access || !groupOpenid)
        return undefined;
    return access.groups?.[groupOpenid];
}
/** 合并全局默认与群级覆盖 */
export function resolveGroupPolicy(config, groupOpenid) {
    const decl = groupAccessOf(config.access, groupOpenid);
    if (!decl) {
        return {
            groupOpenid,
            declared: false,
            label: '',
            memberGate: false,
            unregistered: 'receipt',
            requireMention: config.requireMention,
            historyLimit: config.historyLimit,
            mentionReplyInGroup: config.mentionReplyInGroup !== false,
            users: {},
        };
    }
    return {
        groupOpenid,
        declared: true,
        label: decl.label ?? '',
        memberGate: decl.memberGate !== false,
        unregistered: decl.unregistered ?? 'receipt',
        requireMention: decl.requireMention ?? config.requireMention,
        historyLimit: decl.historyLimit ?? config.historyLimit,
        mentionReplyInGroup: decl.mentionReplyInGroup ?? config.mentionReplyInGroup !== false,
        users: decl.users ?? {},
    };
}
//# sourceMappingURL=group-policy.js.map