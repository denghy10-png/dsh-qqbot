/**
 * dsh-im-qqbot 插件配置 Schema
 */
import Schema from '@deepseek-ai/schemastery';
/** 单号策略子 Schema（配置路由的服务端校验与 AccessControlSchema 复用） */
export const UserPolicySchema = Schema.object({
    role: Schema.union(['admin', 'member', 'guest']).default('member')
        .description('角色：admin 全命令；member 默认只读命令（须本机登记）；guest 群友只放自助命令，管理命令不给'),
    label: Schema.string().default('').description('备注名（仅用于 /users 展示）'),
    commands: Schema.union(['role', 'all']).default('role').description("命令档位：'role' 跟随角色默认，'all' 全开"),
    projects: Schema.array(Schema.string()).default([]).description('允许接管的项目目录（绝对路径；空 = 不限）'),
    preset: Schema.string().default('').description('该号固定 agent preset（空 = 跟随全局）'),
});
/** 群策略子 Schema（配置路由的服务端校验复用） */
export const GroupPolicySchema = Schema.object({
    label: Schema.string().default('').description('群备注名（仅用于 /users 展示）'),
    memberGate: Schema.boolean().default(true).description('是否校验群内发言者（一群一议：只有 users 里登记过的成员能用）'),
    unregistered: Schema.union(['receipt', 'register', 'drop']).default('receipt')
        .description('未登记成员 @bot 时的处理：receipt 只回执 openid / register 回执并登记为 guest（群友，只有自助命令）/ drop 静默丢弃'),
    // 这两个字段刻意不给默认值：schemastery 对「union + null 默认」不会填充缺省键，
    // 而语义上「不写」就是跟随全局 —— 让 resolveGroupPolicy 用 `??` 兜底即可。
    requireMention: Schema.boolean()
        .description('本群是否要求 @bot 触发（不写 = 跟随全局 requireMention）'),
    historyLimit: Schema.number()
        .description('本群历史缓冲条数（不写 = 跟随全局 historyLimit）'),
    mentionReplyInGroup: Schema.boolean()
        .description('本群回复是否自动 @ 提问者（不写 = 跟随全局 mentionReplyInGroup）'),
    users: Schema.dict(UserPolicySchema).default({}).description('群内成员策略（key = 该群内 member_openid）：role / commands / projects / preset'),
});
/** 访问控制子 Schema（独立导出：config 路由的服务端校验复用） */
export const AccessControlSchema = Schema.object({
    c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('C2C访问模式（默认开放）'),
    c2cAllow: Schema.array(Schema.string()).default([]).description('C2C白名单（QQ OpenID）'),
    groupMode: Schema.union(['open', 'allowlist', 'disabled']).default('open').description('群聊访问模式（默认开放：群自带进群门槛 + @bot 触发）'),
    groupAllow: Schema.array(Schema.string()).default([]).description('群聊白名单（群 OpenID）'),
    pairing: Schema.boolean().default(false).description('配对开关（按需开）：未登记私聊号发消息时只登记并回执 openid，不建会话不调模型'),
    pairingRole: Schema.union(['admin', 'member', 'guest']).default('guest')
        .description('配对登记时的初始角色（默认 guest：配对只解决「拿到你的 openid」，不等于授予桌面会话权限；要授权请手写进 users）'),
    users: Schema.dict(UserPolicySchema).default({}).description('每号策略（key = QQ openid）：role / commands / projects / preset'),
    groups: Schema.dict(GroupPolicySchema).default({}).description('每群策略（key = 群 openid）：群内成员白名单 / 门控 / 群级覆盖'),
});
export const ConfigSchema = Schema.object({
    appId: Schema.string().default('').description('QQ 机器人 AppID'),
    appSecret: Schema.string().default('').description('QQ 机器人 AppSecret'),
    provider: Schema.string().description('LLM provider name'),
    model: Schema.string().description('Model name'),
    preset: Schema.string().description('Agent preset id'),
    cwd: Schema.string().description('Agent working directory (default ~/.dsh-qqbot/workspace)'),
    groupWorkspaceRoot: Schema.string()
        .description('群会话工作区根目录（不写 = <插件仓库>/workspace，每个群一个子目录 <群名>-<群openid前8位>）'),
    requireMention: Schema.boolean().default(true).description('群聊是否需要@bot触发'),
    groupPrompt: Schema.string().description('群聊额外system prompt'),
    directPrompt: Schema.string().description('私聊额外system prompt'),
    textChunkLimit: Schema.number().default(4500).description('单条消息最大字符数'),
    streaming: Schema.boolean().default(true).description('是否启用流式输出（群聊始终不启用）'),
    sessionIdleTimeout: Schema.number().default(30 * 60 * 1000).description('会话闲置超时(ms)'),
    maxQueue: Schema.number().default(20).description('并发队列最大长度'),
    processingTimeoutMs: Schema.number().default(30 * 60 * 1000).description('处理超时(ms)，超时中断当前 LLM 调用'),
    askTimeoutMs: Schema.number().default(30 * 60 * 1000).description('待答问题超时(ms)，超时自动拒绝并提示'),
    // 默认给 30 分钟（原为 5 分钟）：QQ 是手机上的异步通道，用户几分钟不回很常见，
    // 5 分钟一到整轮工作就被「提问已超时」中止，代价太大。与 processingTimeoutMs 对齐，
    // 需要更快失败可以在这里或 profile 里调小。
    heartbeatMs: Schema.number().default(2 * 60 * 1000)
        .description('回合进度心跳间隔(ms)：回合超过该时长仍在跑时，每 N 毫秒推一条「任务仍在处理」提示（0 = 关闭）'),
    heartbeatQuietMs: Schema.number().default(10 * 60 * 1000)
        .description('被 /attach 换下的会话的心跳间隔(ms)：会话继续跑，但提醒降频（默认 10 分钟）'),
    historyLimit: Schema.number().default(10).description('群历史缓冲条数'),
    mentionReplyInGroup: Schema.boolean().default(true)
        .description('群回复自动 @ 提问者：出站 markdown 前置 <qqbot-at-user id="提问者群内openid"/>（对齐 qqbot 指南铁律，机器人互通必须）'),
    access: AccessControlSchema.default({
        c2cMode: 'open',
        c2cAllow: [],
        groupMode: 'open',
        groupAllow: [],
        pairing: false,
        pairingRole: 'member',
        users: {},
        groups: {},
    }).description('访问控制'),
    showToolResults: Schema.boolean().default(false).description('是否展示工具调用成功结果（错误始终展示）'),
    debug: Schema.boolean().default(false),
    media: Schema.object({
        enabled: Schema.boolean().default(true).description('是否启用富媒体理解（图片/视频下载 + 工具分析）'),
        maxMB: Schema.number().default(200).description('富媒体下载大小上限(MB)'),
        ttlHours: Schema.number().default(24).description('富媒体存活时长(小时)，0=永不过期'),
    }).default({
        enabled: true,
        maxMB: 200,
        ttlHours: 24,
    }).description('富媒体理解配置'),
    vision: Schema.object({
        enabled: Schema.boolean().default(false).description('是否启用视觉理解（qqbot_describe_image 工具）'),
        provider: Schema.string().default('').description('视觉模型 provider（dsh 注册的 llm adapter，如 pi-ai）'),
        model: Schema.string().default('').description('视觉模型 id（如 qwen-vl-max）'),
        defaultPrompt: Schema.string().default('Describe this image in detail.').description('默认描述 prompt'),
        maxBytes: Schema.number().default(10 * 1024 * 1024).description('图片字节上限'),
        maxTokens: Schema.number().default(1024).description('输出 token 上限'),
        timeoutMs: Schema.number().default(120000).description('视觉调用超时(ms)'),
    }).default({
        enabled: false,
        provider: '',
        model: '',
        defaultPrompt: 'Describe this image in detail.',
        maxBytes: 10 * 1024 * 1024,
        maxTokens: 1024,
        timeoutMs: 120000,
    }).description('视觉理解配置'),
    sendFile: Schema.object({
        restrictPaths: Schema.boolean().default(true).description('是否启用路径白名单（默认 true，仅允许 media + cwd + extraRoots）'),
        extraRoots: Schema.array(Schema.string()).default([]).description('额外允许访问的根目录'),
        sendPresentedFiles: Schema.boolean().default(true).description('是否将 present 声明的交付文件发送到当前会话'),
        maxFiles: Schema.number().default(4).description('单轮最多投递的交付文件数'),
    }).default({
        restrictPaths: true,
        extraRoots: [],
        sendPresentedFiles: true,
        maxFiles: 4,
    }).description('附件发送配置'),
});
//# sourceMappingURL=config.js.map