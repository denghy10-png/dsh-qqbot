<div align="center">

<img width="120" src="https://img.shields.io/badge/🤖-QQ_Bot-blue?style=for-the-badge" alt="QQ Bot" />

**基于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) 的 QQ Bot 插件，将 DeepSeek AI 助手接入 QQ 私聊与群聊。**

[![npm version](https://img.shields.io/npm/v/@tencent-connect/dsh-qqbot)](https://www.npmjs.com/package/@tencent-connect/dsh-qqbot)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/tencent-connect/dsh-qqbot)](https://github.com/tencent-connect/dsh-qqbot)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)

<br/>

**[English](./README_EN.md) | 简体中文**

> **本仓库是 fork。** 上游：[tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot)。
> 本分支基线是上游 `v0.5.5`（`a4a01fa`），在其之上补充了「同一个 QQ 号接管桌面已有会话」等一组能力，
> 见下文 [本 fork 的差异](#本-fork-的差异)。
> ⚠️ **本分支不跟踪上游。** 上游 `0.5.5` 之后有 17 个提交，本分支只跟进了其中 3 个「适配 / 修复」类提交，
> 功能类改动一律未合并——逐条对照见 [与上游的关系](#与上游的关系)。缺哪个能力请直接看那一节，
> **不要假设本分支与上游当前版本行为一致。**
> License 与版权归上游，见 [License](#license)。

扫码加入 QQ 群 / 频道

<table>
<tr>
<td align="center" width="50%"><img src="./assets/docs/qqgroup.jpg" height="360" alt="QQ 群二维码" /><br /><b>QQ 开发者交流群</b><br /><sub>1群: 1032635674 · 2群: 1056948758</sub></td>
<td align="center" width="50%"><img src="./assets/docs/qqchannel.jpg" height="360" alt="QQ 频道二维码" /><br /><b>QQ 开发者社区频道</b><br /><sub>频道号: 20dnumts4z</sub></td>
</tr>
</table>

</div>

## 架构

```
QQ 用户 → QQ WebSocket → dsh-qqbot → ctx.agents → dsh agent loop → LLM
                                 ↑                           │
                                 └── session/event ──────────┘
                                       (assistant reply → QQ sendMarkdown)
```

## 安装

> ⚠️ **这是 fork，不是上游。** 下面「方式一 / 方式二」输入的 `@tencent-connect/dsh-qqbot`
> 是**上游官方 npm 包**，装到的是上游代码，**不含本分支新增的 `/attach`、侧边栏挂载、
> 一号一议准入等能力**（差异见 [本 fork 的差异](#本-fork-的差异)）。
> 想用本分支请走「方式三：本地路径安装」，或把依赖指向本仓库：
> `npx @deepseek-ai/dsh plugin --profile qqbot add <本仓库的本地 clone 路径或 git 地址>`。

### 方式一：桌面版安装（装的是上游版本）

无需命令行，全程在应用内完成：

1. **安装**：左侧栏点击「插件」→「添加插件」→ 输入 `@tencent-connect/dsh-qqbot@latest` → 安装并立即启动

<img src="./assets/docs/install.png" alt="端内添加插件" width="560" />

2. **连接**：左下角头像 → 设置 →「QQ 机器人」→ 手机 QQ 扫码连接

<img src="./assets/docs/setting.png" alt="设置页扫码连接" width="560" />

扫码成功后凭据自动保存，后续启动无需再次扫码。

### 方式二：手动执行

```bash
# 安装到 profile
npx @deepseek-ai/dsh plugin --profile qqbot add @tencent-connect/dsh-qqbot

# 启动
npx @deepseek-ai/dsh --profile qqbot
```

首次启动时，插件检测到凭据未配置会自动进入扫码引导：终端输出二维码 → 手机 QQ 扫码绑定 → 凭据自动保存到 profile，后续启动无需再次扫码。

无端内绑定页的环境（如纯 CLI）可设置 `QQBOT_BIND_OPEN_BROWSER=1`，额外拉起系统浏览器扫码页作为降级通道。

<img src="./assets/docs/qrcode.png" alt="二维码扫码示意图" width="280" />

> **提示**：建议升级至 `0.4.0` 以上版本扫码，支持点击链接在浏览器打开，避免部分终端二维码渲染错位的问题。

### 方式三：本地路径安装

```bash
# 构建
cd /path/to/dsh-qqbot
pnpm install && pnpm build

# 安装到 profile（本地路径）
npx @deepseek-ai/dsh plugin --profile qqbot add /path/to/dsh-qqbot

# 启动
export QQBOT_APPID="你的AppID" QQBOT_SECRET="你的AppSecret"
npx @deepseek-ai/dsh --profile qqbot
```

### 方式四：--patch 开发模式

```bash
export QQBOT_APPID="你的AppID" QQBOT_SECRET="你的AppSecret"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqbot/cordis.dev.yml
```

## 配置项

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `appId` | string | **必填** | QQ Bot AppID（或通过 `QQBOT_APPID` 环境变量） |
| `appSecret` | string | **必填** | QQ Bot AppSecret（或通过 `QQBOT_SECRET` 环境变量） |
| `provider` | string | `deepseek-official` | LLM 提供商名称 |
| `model` | string | `deepseek-chat` | 模型名称 |
| `preset` | string | - | Agent preset id |
| `cwd` | string | `process.cwd()` | Agent 工作目录 |
| `requireMention` | boolean | `true` | 群聊是否需要 @bot 才触发 |
| `groupPrompt` | string | - | 群聊额外 system prompt |
| `directPrompt` | string | - | 私聊额外 system prompt |
| `textChunkLimit` | number | `4500` | 单条消息最大字符数 |
| `streaming` | boolean | `true` | 是否启用流式输出（群聊始终不启用） |
| `sessionIdleTimeout` | number | `1800000` | 会话闲置超时(ms)，默认 30 分钟 |
| `processingTimeoutMs` | number | `1800000` | 处理超时(ms)，超时中断当前 LLM 调用 |
| `maxQueue` | number | `20` | 并发队列最大长度 |
| `historyLimit` | number | `10` | 群历史缓冲条数 |
| `askTimeoutMs` | number | `1800000` | 待答问题超时(ms)，默认 30 分钟（`ask_user_question`） |
| `showToolResults` | boolean | `false` | 是否展示工具调用成功结果（错误始终展示） |
| `debug` | boolean | `false` | 调试模式 |

### 访问控制（access）

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `access.c2cMode` | `open`/`allowlist`/`disabled` | `open` | 私聊访问模式 |
| `access.c2cAllow` | string[] | `[]` | 私聊白名单（user openid） |
| `access.groupMode` | `open`/`allowlist`/`disabled` | `open` | 群聊访问模式 |
| `access.groupAllow` | string[] | `[]` | 群聊白名单（group openid） |

### 富媒体理解（media）

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `media.enabled` | boolean | `true` | 是否启用富媒体理解（图片/视频下载 + 工具分析） |
| `media.maxMB` | number | `200` | 富媒体下载大小上限(MB) |
| `media.ttlHours` | number | `24` | 富媒体存活时长(小时)，0=永不过期 |

### 视觉理解（vision）

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `vision.enabled` | boolean | `false` | 是否启用视觉理解（qqbot_describe_image 工具） |
| `vision.provider` | string | - | 视觉模型 provider（如 pi-ai） |
| `vision.model` | string | - | 视觉模型 id（如 qwen-vl-max） |
| `vision.maxBytes` | number | `10MB` | 图片字节上限 |
| `vision.maxTokens` | number | `1024` | 输出 token 上限 |
| `vision.timeoutMs` | number | `120000` | 视觉调用超时(ms) |

### 附件发送（sendFile）

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `sendFile.restrictPaths` | boolean | `true` | 是否启用路径白名单（仅 media + cwd + extraRoots） |
| `sendFile.extraRoots` | string[] | `[]` | 额外允许访问的根目录 |

## 内置命令

| 命令 | 说明 |
|------|------|
| `/new`（别名 `/reset` `/clear`） | 开始新会话（清空上下文） |
| `/compact` | 压缩会话历史（摘要替换旧记录，保留上下文） |
| `/model` | 查看或切换模型 |
| `/preset` | 查看或切换 agent preset（新会话生效） |
| `/stop` | 中止当前生成 |
| `/bot-ping` | 网络延迟检测（返回传输与处理耗时） |
| `/bot-version` | 查看版本信息 |
| `/bot-status` | 查看当前会话状态 |
| `/bot-help` | 查看所有指令 |

## 核心模块

```
src/
├── index.ts                    # Cordis 插件入口（async apply）
├── config.ts                   # 配置 Schema
├── types.ts                    # 全局类型定义
├── setup/                      # 凭据绑定（扫码）
│   ├── index.ts                # 绑定编排（ensureCredentials）
│   ├── binding-service.ts      # 扫码状态机（宿主内唯一事实源）
│   ├── bind-routes.ts          # 端内绑定页路由（/qqbot/im-qqbot/bind）
│   ├── presenters.ts           # 呈现策略（终端/浏览器降级）
│   ├── qr-svg.ts               # 二维码 SVG 渲染（宿主侧）
│   └── persist.ts              # 凭据写入 cordis.patch.yml
├── client/                     # 浏览器半边（dsh.client Web Bundle）
│   ├── index.ts                # 侧栏 Tab 注册 + 待绑定自动引导
│   └── bind-page.ts             # 端内绑定页（二维码 + 状态轮询）
├── gateway/                    # 网关装配
│   ├── bootstrap.ts            # 启动装配（监听 session/event 等）
│   └── middleware-setup.ts     # 中间件链配置
├── transport/                  # 传输层
│   ├── inbound.ts              # QQ 入站消息 → agent.followup()
│   ├── outbound.ts             # session/event → QQ sendMarkdown
│   ├── outbound-buffer.ts      # 流式缓冲
│   ├── streaming-writer.ts     # 流式写入
│   ├── reply-target.ts         # 回复目标解析
│   ├── msgid-cache.ts          # 被动回复 msgid 缓存
│   ├── reply-limiter.ts        # 被动回复限流
│   ├── tool-presenter.ts       # 工具调用展示
│   └── chunker.ts              # Markdown 文本切分
├── session/                    # 会话管理层
│   ├── session-manager.ts      # QQ peer → Agent 映射
│   └── idle-evictor.ts         # 闲置回收
├── model/                      # 模型路由层
│   ├── model-resolver.ts       # 路由解析
│   ├── prefs-store.ts          # per-peer 偏好持久化
│   └── settings-reader.ts      # settings.yaml 只读
├── features/                   # 交互特性
│   ├── question-channel.ts     # ask_user_question 问答通道
│   ├── approval-channel.ts     # approval 审批确认通道
│   └── answer-parser.ts        # 答案解析
├── media/                      # 多媒体
│   ├── vision-tool.ts          # 图片视觉理解
│   ├── send-file-tool.ts       # 发送本地文件
│   └── media-cleaner.ts        # 媒体 TTL 清理
├── middleware/                 # 中间件
│   ├── question-answer.ts      # 问答答案处理
│   └── attachment.ts           # 附件处理
├── shared/                     # 共享工具
│   ├── utils.ts                # 通用函数
│   ├── scope.ts                # scope/peer 提取
│   └── send-helper.ts          # 分块发送
└── commands/                   # 斜杠命令
```

## 会话路由

sessionKey: `qqbot:${appId}:${scope}:${peerId}`，新会话铸造 UUID 会话 id 并持久化到 `model-prefs.json`，重启后按持久化 id 恢复；0.5.x 老会话按原派生 id 沿用。

解析策略：进程内复用 → 持久化恢复 → 全新创建。

## 设计原则

- **纯 Cordis 插件** — 遵循 dsh "Plugins, not loop changes" 原则
- **声明式依赖** — `inject = ['agents']`，不直接耦合其他插件
- **会话隔离** — 每个 QQ 私聊用户/群聊各一个独立 Agent
- **Preset 支持** — 可通过 `agent-presets` 服务挂载预设（工具集、prompt 等）
- **闲置回收** — 超时自动 dispose Agent，防止内存泄漏
- **Markdown 输出** — 回复以 Markdown 格式发送，支持代码块/表格感知切分
- **图片理解** — 支持 `qqbot_describe_image` 视觉理解，可分析用户发送的图片
- **附件发送** — 支持 `qqbot_send_file` 将本地文件发送给用户（默认启用路径白名单）
- **问答互动** — 支持 `ask_user_question`，单选生成内联按钮（点一个其余变灰）、多选回复编号，逐题推进 + 问题级超时
- **操作确认** — 支持 `approval/request`，关键操作通过「允许/拒绝」按钮请求用户确认

## 本 fork 的差异

基线 `v0.5.5`。以下能力在本分支上新增，上游 0.5.5 没有：

- **会话接管（`/attach`）** — 把 QQ 这一侧接到桌面端**已经存在**的会话上，接着原来的上下文聊；
  按「序号 [项目] 标题」倒序列出，可按最后提问时间选。
  它和上游 #21 不是同一件事（方向相反），见 [与上游的关系](#与上游的关系)。
- **插件建的会话挂进侧边栏** — 本插件自己创建的会话会挂到其 cwd 对应的工作区，桌面侧边栏可见，
  闲置回收后不会消失（宿主只在客户端 `session.create` 时挂会话，插件会话不走那条路径）。
  全程 fail-soft：宿主没挂 `workspaceRegistry`（如 headless profile）就静默跳过；cwd 不匹配只 warn，
  绝不影响消息处理。
- **一号一议的准入** — C2C 与群各自的用户/群白名单，角色分 `admin` / `member` / `guest`；
  群在 `access.groups` 里声明且开启成员门控（`memberGate` 不为 `false`）时，
  **命令权限只认该群内的本机登记，没登记过的一律 fail-closed**。
  ⚠️ 门控默认**只对声明过的群生效**：没声明的群、或显式写 `memberGate: false` 的群会回落到
  C2C 策略，`open` 模式下群友仍可使用**非管理类**文字命令（管理命令在开放模式下同样要求管理员，
  不受影响）。群友（`guest`）是显式降权声明，只给自助只读命令。
  `/attach`、`/users`、`/grant`、`/model`、`/new` 等管理命令要求
  管理员角色（`role: admin` 或 `commands: all`），未登记号在任何模式下都拿不到；
  **按钮点击与文字命令走同一套鉴权**，不存在「发命令被拒、点按钮却通过」的旁路
  （回调侧对未登记者直接拒绝，比文字命令更严）。
  配对（`access.pairing`）默认关闭，登记出来的角色是 `guest` —— 配对只解决「拿到你的 openid」，
  不等于授予桌面会话权限。
- **群成员名册** — 「见过就记」：谁说过话、群内 openid、名字、最近一句；`/users` 会列出
  「见过但未登记」的成员。群回复自动 @ 提问者。
- **群会话独立工作区** — 每个群在自己的目录下建会话（默认落在插件安装/克隆路径下的
  `workspace/`，盘符取决于部署位置，**不保证在非系统盘**，详见已知问题 4）；群上下文里明确写好本机配置位置，
  避免模型满盘去找别的机器人框架的配置文件。
- **回合归属** — 区分「QQ 发起的回合」和「桌面发起的回合」，桌面发起的回合不往 QQ 回推；
  中途才绑上 QQ 也不会把正在跑的那一轮吐出去。心跳只跟着 QQ 回合起停。
- **问答 / 审批走 QQ** — `ask_user_question` 与 `approval/request` 生成内联按钮，下拉、自定义答案、
  超时都覆盖。两者的降级路径**不一样**：提问在被动态回复额度耗尽时会改走主动推送保住按钮；
  审批发送失败则直接返回 `unavailable`（fail-closed，不放行），不会改走主动推送。
- **主动推送** — `tools/push.js`（Node）与 `tools/push.py`（薄封装）给定时任务用：
  markdown 正文 + 指令按钮 + 「跳到对应会话」按钮。

已知限制：Windows 上非管理员且未开「开发者模式」时建不了符号链接，
`src/shared/utils.test.ts`（3 个）与 `src/media/send-media.test.ts`（3 个）共 6 个依赖符号链接的
用例会以 `EPERM` 失败。该环境下实测：**645 passed / 6 failed**（共 651），失败的正好是这 6 个；
同一环境下用上游 `0.5.5` 跑是同样的 6 个（与代码改动无关）。
类型与单测基线为 dsh `0.2.2-rc.3`（`devDependencies` 精确锁定），运行时为 Desktop `0.2.2-rc.5`。

## 与上游的关系

本分支基线 `a4a01fa`（上游 `v0.5.5`）。上游之后有 17 个提交，本分支**只挑「适配」和「修 bug」跟**，
功能类改动一律不跟：

| 上游提交 | 类型 | 本分支的处理 |
| --- | --- | --- |
| `cba2495` feat(compat): support dsh 0.2.2 | 适配 | **已跟进**：devDependencies 精确锁 `0.2.2-rc.3`、客户端构建契约（平台种子表 + purity gate）、`settings.section.icon` 席位；`dshReleases` 增列 `0.2.2-rc.1` |
| `0f168b3` fix(outbound): render tool results from dsh's flat content blocks | 修复 | **已跟进**：`tool/result` 的 `message.content` 改为扁平 `ContentBlock[]`，失败标记读 `message.isError`；`tool-presenter` 与 `events.parseEvent` 同步 |
| `46fce42` fix(session): attach sessions to their workspace (#21) | 修复 | **已跟进**（借机制；实现按本分支的 cwd 语义改写，见下） |
| `41ab8a2` feat(compat): adopt the waterfall answerer for questions | 适配 | 未跟进：本分支问答通道是自研实现、已覆盖同一功能；只补了同一处 `install(ctx)` 的类型收窄 |
| `bdb537e` feat(security): mount browser-writable surfaces on the host `/api` channel | 安全 | 未跟进：本分支有自己的来源校验（见[绑定页的安全边界](#绑定页的安全边界)），取舍不同 |
| `0ddf232` feat(account): Unify QQ access and slash command modes | 功能 | **语义重叠**：本分支「一号一议准入」是独立实现，两边不通用 |
| `14d5eef` feat(outbound): deliver non-QQ turns without reusing the passive reply window | 功能 | **语义重叠**：本分支「回合归属」是独立实现 |
| 其余 10 个 | 功能/文档 | 未跟进（prompt 迁移、归档会话与 `/unarchive`、被占用会话提示、`messageHandlingMode`、设置页拆分与版本号、若干客户端修复、README） |

**上游 #21 与本分支 `/attach` 不重叠**，两者方向相反，本分支两者都有：

- 本分支的 `/attach`：**QQ 对话 → 桌面已有会话**。QQ 侧主动挂到用户桌面上已经在用的那条会话上。
- 上游 #21：**插件建的会话 → 宿主工作区**。让插件自己创建的会话出现在桌面侧边栏，且闲置回收后不消失。

实现上有一处必要差异：上游把全局 `workspaceDir()` 直接传给宿主；本分支新建会话的 cwd 由
`createCwd()` 按「该号 / 该群配置的项目目录」决定，未必等于全局目录，而宿主的 `attachSession`
会做 realpath 后的 `header.cwd` 校验。所以本分支按「新建实参 → `header.cwd` → `workspaceDir()`」
依次求真值，取到哪个用哪个。

### 跟不跟上游的节奏

**停在 `v0.5.5` 是决定，不是欠账。** 上游在 `v0.5.5` 之后没有再打 tag，那 17 个提交还挂在 `main` 上、
随时会动；追一个流动的分支，追完还得再追。所以本分支**不亦步亦趋**：

- 平时不追 `main`，只按上面那张表的口径摘「适配」和「修 bug」，功能类不跟，也不逐条对齐；
- 上游**打了新 tag 时整体跟进一次**，一次吃一个稳定快照；
- 例外：某条[已知问题](#已知问题)真正影响到使用时，单独摘对应的上游修复，不因此触发整体跟进。

不追的代价是错过一些体验改进，收益是不必隔几天解一次冲突——本分支改动面 144 个文件，与上游那
17 个提交有 71 个文件重叠，整体跟进不是小活。目前只有已知问题 2（新 QQ 消息会把正在跑的回合改成
静默）在上游已有对应做法（`bd3040b` 的 `messageHandlingMode`），等真被影响到再摘。

## 绑定页的安全边界

端内绑定 / 配置路由（`src/setup/bind-routes.ts`）会**把凭据写进 profile patch**，属敏感面，
做两层来源校验：

1. 带 `Origin` 的请求，其 `Origin` 的 `host:port` 必须与请求的 `Host` 逐字一致
   —— 挡普通跨站请求。**只比 `host:port`，不比协议**（绑定页跑在 http 下，
   比协议只会误伤反向代理场景）。
2. `Host` 必须是回环名（`localhost`）或 IP 字面量（IPv4 / IPv6），**域名一律拒绝** —— 挡 DNS rebinding。
   重绑定后攻击者页面与本机端口是**同源**的，浏览器可能连 `Origin` 都不发，第 1 层因此失效，
   但 `Host` 仍是攻击者域名；域名必然经过 DNS，而 IP 字面量与回环名不经过，所以这条能整体堵住。

不带 `Host` 的请求（Desktop 进程内 IPC 桥的合成请求）放行：那不是浏览器，也不可能是 rebinding 的落点。
局域网 IP（如 `192.168.1.5:61661`）属字面量，照常放行；用**主机名**访问绑定页会被拒，这是刻意的取舍。

上游 `bdb537e` 选了另一条路（把这些面挂到宿主的 `/api` 通道）。本分支不依赖宿主 `/api` 的可用性，
代价是路由与校验要自己维护。

## 已知问题

以下是本 fork **已确认存在、但尚未修复**的问题（2026-12-01 独立审计按代码静态核对得出，
未在真实 QQ 上逐条复现）。公开这份代码不等于这些问题不存在，装之前请自己评估：

1. **同一桌面会话可被多个 QQ 对话绑定，出站只取第一条匹配。**
   `SessionManager.attach()` 按「QQ 对话键」写绑定，没有反向检查该桌面会话是否已被另一个对话
   绑定。两个对话复用同一个 live agent 后，`transport/outbound.ts` 按 `sessionId` 找第一条记录，
   后绑定者发起的回合可能回到先绑定的那条私聊或群里。
2. **新 QQ 消息会把正在跑的 QQ 回合改成静默。**
   当前回合已标记 `echoToQQ=true` 时，只要同一 agent 仍处于 `running`，后续 QQ 消息调用
   `armQqTurn()` 会覆盖成 `false`，这一轮的输出因此不再回推 QQ，问答与审批也会改走宿主通道。
3. **被拒绝的消息同样写进明文流水。**
   `features/inbound-journal.ts` 挂在访问控制之前，记录正文、openid、昵称及原始
   `author` / `mentions`，按自然日换文件，没有启用开关，也没有自动清理策略。
   有敏感对话时请自行处理 `~/.dsh-qqbot/inbound-<日期>.jsonl`。
4. **群工作区不保证不在系统盘。** 默认目录在插件安装/克隆路径下，盘符取决于部署位置；
   群成员策略里配了项目目录时优先用配置的那个；新建群目录失败会回退到通用工作区。
5. **`tools/push.*` 的默认收件人依赖本地 `users.json`。** 未显式指定目标时只从
   `users.json` 里挑第一个 `admin`，而 `install-fork.ps1` 写的是 profile 配置、
   不会写 `users.json` —— 用安装脚本装完仍然必须显式传目标。
6. **`package.json` 的 `types` 指向 `lib/index.d.ts`，而这个文件不在版本库里**
   （`.gitignore` 忽略了所有 `.d.ts`）。直接消费 Git 快照时类型声明缺失，先跑一次
   `pnpm build` 生成。
7. **`/bot-status` 未纳入管理员限制**（本轮只补了 `/attach` 与 `/users`）。
8. **`pnpm typecheck:client` 在基线 `a4a01fa` 上就是红的**（`tsc -p tsconfig.client.json`
   退出码 2、共 28 行报错：`bind-page.ts` 15 处 `state` 未收窄 `undefined` + `BindStateWire`
   缺分支属性，`client/index.ts` 2 处 slot props 类型不匹配）。
   这是**上游基线自带**，不是本 fork 引入：把 `src/client/index.ts` 换回基线版本后错误数不变；
   前后两次安装的 `typescript` 都是 5.9.3。`pnpm build` 只跑根 `tsc`（`tsconfig.json`
   的 `exclude` 里有 `src/client`）再交给 tsdown，**不经过**这道检查，所以构建与
   `vitest` 都正常。修它要动上游的绑定页类型收窄逻辑，本轮不做。

装本分支（把 profile 依赖切到本地 clone，而不是 npm 上的官方包）：

```powershell
# 先彻底退出 DeepSeek Harness，再运行（不是关窗口，要完全退出进程）
powershell -File .\scripts\install-fork.ps1 -WithAccess -Openid <你自己那个号的 openid>
```

脚本的前置条件（**不满足时它会回滚**，不会留下改了一半的 profile）：

1. profile 里**已经**有 `@tencent-connect/dsh-qqbot` 这条依赖 —— 即先用官方包装过一次。
   本脚本做的是「把依赖换成指向本地 clone 的链接」，不是全新安装。
2. `-WithAccess` 要求现有 `cordis.patch.yml` 的 `access` 段是脚本认得的格式
   （`c2cMode: allowlist` + `c2cAllow` 单人白名单）；手改过的段会匹配失败并回滚。
   不用 `-WithAccess` 时脚本不碰 `access` 段。

## 本地开发

```bash
# 安装依赖
pnpm install

# 构建
pnpm build

# 开发模式（watch）
pnpm dev

# 用 --patch 方式调试
export QQBOT_APPID="xxx" QQBOT_SECRET="xxx"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqbot/cordis.dev.yml
```

## License

[MIT](./LICENSE)
