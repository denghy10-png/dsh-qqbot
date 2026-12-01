/**
 * dsh-im-qqbot 插件配置 Schema
 */
import Schema from '@deepseek-ai/schemastery';

/**
 * 单个 QQ 号的私聊策略（C2C 一号一议）。
 *
 * 角色只决定**默认**命令档位；`commands: 'all'` 可让 member 也拿到全部命令，
 * 这样「先给全部权限、之后逐号收紧」不需要改代码，只改配置里一个字段。
 */
export interface UserPolicyConfig {
  /**
   * 角色：admin 拥有全部命令；member 默认只有只读命令（须本机登记）；
   * guest（群友）只放自助只读命令，管理命令与接管命令一律不给，且不需要本机登记。
   */
  role: 'admin' | 'member' | 'guest';
  /** 备注名，仅用于 /users 展示与日志 */
  label: string;
  /** 命令档位：'role' = 跟随角色默认；'all' = 全部命令（等同 admin 档位） */
  commands: 'role' | 'all';
  /** 允许接管/查看的项目目录（绝对路径）；空数组 = 不限 */
  projects: string[];
  /** 该号固定使用的 agent preset（空 = 跟随全局配置） */
  preset: string;
}

/**
 * 单群策略（一群一议 + 群里一用户一议）。
 *
 * 群聊里发言者的 openid 是**该群的 member_openid**，与 C2C 的 user openid 不在
 * 同一命名空间（同一个人在不同群的 member_openid 也可能不同），所以群权限必须
 * 挂在「群 → 成员」的两级结构下，不能复用 `access.users`。
 *
 * 未在 `access.groups` 里声明的群按旧行为处理（不校验群内发言者），只会留一条
 * info 日志，方便发现「忘了声明」。
 */
export interface GroupPolicyConfig {
  /** 群备注名（仅用于 /users 与日志展示） */
  label: string;
  /** 是否校验群内发言者：true = 只有 users 里登记过的成员能用；false = 本群不校验 */
  memberGate: boolean;
  /** 未登记成员 @bot 时的处理：receipt 只回执 openid / register 回执并登记 / drop 静默丢弃 */
  unregistered: 'receipt' | 'register' | 'drop';
  /** 是否要求 @bot 触发（不写 = 跟随全局 requireMention） */
  requireMention?: boolean;
  /** 群历史缓冲条数（不写 = 跟随全局 historyLimit）；也是被 @ 前可取回的消息条数 */
  historyLimit?: number;
  /** 群回复是否自动 @ 提问者（不写 = 跟随全局 mentionReplyInGroup） */
  mentionReplyInGroup?: boolean;
  /** 群内成员策略（key = 该群内的 member_openid） */
  users: Record<string, UserPolicyConfig>;
}

export interface AccessControlConfig {
  /** C2C 访问模式 */
  c2cMode: 'open' | 'allowlist' | 'disabled';
  /** C2C 白名单（user openid） */
  c2cAllow: string[];
  /** 群聊访问模式 */
  groupMode: 'open' | 'allowlist' | 'disabled';
  /** 群聊白名单（group openid） */
  groupAllow: string[];
  /**
   * 配对开关（按需开）。
   *
   * true：未登记的私聊号发来消息 → 只登记 openid 并回一条回执（含 openid 与角色），
   * **不建会话、不调模型、不给工具**，避免陌生人白嫖算力；登记结果落
   * `~/.dsh-qqbot/users.json`，之后用 /grant 改角色，无需重启。
   * false：未登记号静默丢弃（与修复前行为一致）。
   */
  pairing: boolean;
  /** 配对登记时的初始角色（私聊配对默认 member；群内自动登记固定 guest，见 `unregistered`） */
  pairingRole: 'admin' | 'member' | 'guest';
  /** 每号策略（key = QQ openid） */
  users: Record<string, UserPolicyConfig>;
  /** 每群策略（key = 群 openid）：群内成员白名单 / 门控 / 群级覆盖 */
  groups: Record<string, GroupPolicyConfig>;
}

export interface MediaConfig {
  /** 是否启用富媒体理解（图片/视频下载 + 工具分析） */
  enabled: boolean;
  /** 富媒体下载大小上限（MB），默认 200 */
  maxMB: number;
  /** 富媒体存活时长（小时，TTL），默认 24，0 = 永不过期 */
  ttlHours: number;
}

export interface VisionConfig {
  /** 是否启用视觉理解（qqbot_describe_image 工具） */
  enabled: boolean;
  /** 视觉模型 provider（dsh 注册的 llm adapter，如 pi-ai） */
  provider: string;
  /** 视觉模型 id（如 qwen-vl-max） */
  model: string;
  /** 默认描述 prompt（调用未显式指定时使用） */
  defaultPrompt: string;
  /** 图片字节上限，默认 10MB */
  maxBytes: number;
  /** 输出 token 上限 */
  maxTokens: number;
  /** 视觉调用超时(ms) */
  timeoutMs: number;
}

/** 附件发送配置（qqbot_send_file 工具与 present 交付物投递共用） */
export interface SendFileConfig {
  /** 是否启用路径白名单（默认 true，仅允许 media + cwd + extraRoots；关闭则任意路径） */
  restrictPaths: boolean;
  /** 额外允许访问的根目录（media 和 agent cwd 始终默认允许） */
  extraRoots: string[];
  /** 是否把 present 声明的交付文件在轮末发送到当前会话 */
  sendPresentedFiles: boolean;
  /** 单轮最多投递的交付文件数 */
  maxFiles: number;
}

export interface ImQQBotConfig {
  /** QQ Bot AppID */
  appId: string;
  /** QQ Bot AppSecret */
  appSecret: string;
  /** dsh LLM 提供商名称 */
  provider?: string;
  /** 模型名称 */
  model?: string;
  /** Agent preset id */
  preset?: string;
  /** Agent 工作目录（缺省 ~/.dsh-qqbot/workspace，不随宿主进程 cwd） */
  cwd?: string;
  /** 群会话工作区根目录（缺省 <插件仓库>/workspace；每个群一个子目录） */
  groupWorkspaceRoot?: string;
  /** 是否启用群消息 @mention 门控 */
  requireMention: boolean;
  /** 群聊额外 system prompt */
  groupPrompt?: string;
  /** 私聊额外 system prompt */
  directPrompt?: string;
  /** 单条消息最大长度（QQ 限制约 5000 字符） */
  textChunkLimit: number;
  /** 是否启用流式输出（群聊始终不启用） */
  streaming: boolean;
  /** 每会话最大闲置时长(ms)，超时自动回收 */
  sessionIdleTimeout: number;
  /** 并发队列最大长度 */
  maxQueue: number;
  /** 处理超时(ms)，超时中断当前 LLM 调用 */
  processingTimeoutMs: number;
  /** 待答问题超时(ms)，超时自动拒绝并提示（ask_user_question） */
  askTimeoutMs: number;
  /**
   * 回合进度心跳间隔(ms)，0 = 关闭（默认 120000 = 2 分钟）。
   *
   * 一回合跑超过这个时长还没结束时，每 intervalMs 推一条「⏳ 任务仍在处理（已 N 分钟）」
   * 加当前动作，让用户知道没卡死（参照早期实现的 _heartbeat）。
   */
  heartbeatMs: number;
  /**
   * 被 `/attach` 换下来的会话的心跳间隔(ms)，默认 600000 = 10 分钟。
   *
   * QQ 只是通道：`/attach` 切走后旧会话继续跑，但它的进度提醒降频，不跟当前会话抢屏。
   */
  heartbeatQuietMs: number;
  /** 群历史缓冲条数 */
  historyLimit: number;
  /** 群回复是否自动 @ 提问者（群级可在 access.groups 里覆盖） */
  mentionReplyInGroup: boolean;
  /** 访问控制 */
  access: AccessControlConfig;
  /** 是否展示工具调用成功结果（工具错误始终展示） */
  showToolResults: boolean;
  /** 调试模式 */
  debug: boolean;
  /** 富媒体理解（图片/视频） */
  media: MediaConfig;
  /** 视觉理解（qqbot_describe_image 工具，走 dsh llm + attachments） */
  vision: VisionConfig;
  /** 附件发送（qqbot_send_file 工具与交付物投递共用） */
  sendFile: SendFileConfig;
}

/** 单号策略子 Schema（配置路由的服务端校验与 AccessControlSchema 复用） */
export const UserPolicySchema: Schema<UserPolicyConfig> = Schema.object({
  role: Schema.union(['admin', 'member', 'guest']).default('member')
    .description('角色：admin 全命令；member 默认只读命令（须本机登记）；guest 群友只放自助命令，管理命令不给'),
  label: Schema.string().default('').description('备注名（仅用于 /users 展示）'),
  commands: Schema.union(['role', 'all']).default('role').description("命令档位：'role' 跟随角色默认，'all' 全开"),
  projects: Schema.array(Schema.string()).default([]).description('允许接管的项目目录（绝对路径；空 = 不限）'),
  preset: Schema.string().default('').description('该号固定 agent preset（空 = 跟随全局）'),
});

/** 群策略子 Schema（配置路由的服务端校验复用） */
export const GroupPolicySchema: Schema<GroupPolicyConfig> = Schema.object({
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
export const AccessControlSchema: Schema<AccessControlConfig> = Schema.object({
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

export const ConfigSchema: Schema<ImQQBotConfig> = Schema.object({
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
