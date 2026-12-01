<div align="center">

<img width="120" src="https://img.shields.io/badge/🤖-QQ_Bot-blue?style=for-the-badge" alt="QQ Bot" />

**A QQ Bot plugin for [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (dsh), connecting DeepSeek AI assistants to QQ private and group chats.**

[![npm version](https://img.shields.io/npm/v/@tencent-connect/dsh-qqbot)](https://www.npmjs.com/package/@tencent-connect/dsh-qqbot)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/tencent-connect/dsh-qqbot)](https://github.com/tencent-connect/dsh-qqbot)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)

<br/>

**[简体中文](./README.md) | English**

> **This repository is a fork.** Upstream: [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot).
> This branch is based on upstream `v0.5.5` (`a4a01fa`) and adds a set of capabilities on top of it
> (attaching the QQ side to an existing desktop session, per-identity admission, and more) — see
> [Differences in this fork](#differences-in-this-fork).
> ⚠️ **This branch does not track upstream.** Upstream has 17 commits after `0.5.5`; this branch follows only
> 3 of them (compat / bug fixes) and merges none of the feature work — the commit-by-commit comparison is in
> [Relationship to upstream](#relationship-to-upstream). If a capability is missing here, check that section;
> **do not assume this branch behaves like current upstream.**
> License and copyright belong to upstream — see [License](#license).

Scan to join the QQ group / channel

<table>
<tr>
<td align="center" width="50%"><img src="./assets/docs/qqgroup.jpg" height="360" alt="QQ Group QR Code" /><br /><b>QQ Developer Group</b><br /><sub>Group 1: 1032635674 · Group 2: 1056948758</sub></td>
<td align="center" width="50%"><img src="./assets/docs/qqchannel.jpg" height="360" alt="QQ Channel QR Code" /><br /><b>QQ Developer Channel</b><br /><sub>Channel ID: 20dnumts4z</sub></td>
</tr>
</table>

</div>

## Architecture

```
QQ User → QQ WebSocket → dsh-qqbot → ctx.agents → dsh agent loop → LLM
                                 ↑                           │
                                 └── session/event ──────────┘
                                       (assistant reply → QQ sendMarkdown)
```

## Installation

> ⚠️ **This is a fork, not upstream.** Methods 1 and 2 below install
> `@tencent-connect/dsh-qqbot`, the **upstream npm package** — that is upstream code and does **not**
> include this branch's additions (`/attach`, sidebar workspace mounting, per-identity admission;
> see [Differences from upstream](#differences-from-upstream)).
> To use this branch, follow "Method 3: install from a local path", or point the dependency at this repo:
> `npx @deepseek-ai/dsh plugin --profile qqbot add <local clone path or git URL of this repo>`.

### Method 1: Desktop install (upstream package)

No command line needed — everything happens inside the app:

1. **Install**: click "Plugins" in the left sidebar → "Add plugin" → enter `@tencent-connect/dsh-qqbot@latest` → install and start now

<img src="./assets/docs/install.png" alt="In-app plugin install" width="560" />

2. **Connect**: avatar at the bottom-left → Settings → "QQ Bots" → scan the QR code with mobile QQ

<img src="./assets/docs/setting.png" alt="Settings QR binding" width="560" />

Credentials are saved automatically after the scan; later launches need no re-scan.

### Method 2: Manual

```bash
# Add to a profile
npx @deepseek-ai/dsh plugin --profile qqbot add @tencent-connect/dsh-qqbot

# Start
npx @deepseek-ai/dsh --profile qqbot
```

On first launch, the plugin detects missing credentials and automatically starts the QR flow: a QR code is printed in the terminal → scan it with the QQ mobile app → credentials are saved to the profile, so subsequent launches require no re-scan.

In environments without the in-app binding page (pure CLI), set `QQBOT_BIND_OPEN_BROWSER=1` to additionally open a browser QR page as a fallback.

<img src="./assets/docs/qrcode.png" alt="QR code scan example" width="280" />

> **Note**: Upgrade to `0.4.0` or later for browser-link scanning, which avoids QR code misalignment in some terminals.

### Method 3: Local path

```bash
# Build
cd /path/to/dsh-qqbot
pnpm install && pnpm build

# Add to a profile (local path)
npx @deepseek-ai/dsh plugin --profile qqbot add /path/to/dsh-qqbot

# Start
export QQBOT_APPID="yourAppID" QQBOT_SECRET="yourAppSecret"
npx @deepseek-ai/dsh --profile qqbot
```

### Method 4: --patch dev mode

```bash
export QQBOT_APPID="yourAppID" QQBOT_SECRET="yourAppSecret"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqbot/cordis.dev.yml
```

## Configuration

| Config | Type | Default | Description |
|------|------|--------|------|
| `appId` | string | **required** | QQ Bot AppID (or via `QQBOT_APPID` env var) |
| `appSecret` | string | **required** | QQ Bot AppSecret (or via `QQBOT_SECRET` env var) |
| `provider` | string | `deepseek-official` | LLM provider name |
| `model` | string | `deepseek-chat` | Model name |
| `preset` | string | - | Agent preset id |
| `cwd` | string | `process.cwd()` | Agent working directory |
| `requireMention` | boolean | `true` | Whether group messages require @bot to trigger |
| `groupPrompt` | string | - | Extra system prompt for group chats |
| `directPrompt` | string | - | Extra system prompt for direct chats |
| `textChunkLimit` | number | `4500` | Max chars per message |
| `streaming` | boolean | `true` | Enable streaming output (always disabled in groups) |
| `sessionIdleTimeout` | number | `1800000` | Session idle timeout (ms), default 30 min |
| `processingTimeoutMs` | number | `1800000` | Processing timeout (ms), aborts the current LLM call |
| `maxQueue` | number | `20` | Max concurrent queue length |
| `historyLimit` | number | `10` | Group history buffer size |
| `askTimeoutMs` | number | `1800000` | Question timeout (ms), default 30 min (`ask_user_question`) |
| `showToolResults` | boolean | `false` | Show successful tool-call results (errors always shown) |
| `debug` | boolean | `false` | Debug mode |

### Access control (access)

| Config | Type | Default | Description |
|------|------|--------|------|
| `access.c2cMode` | `open`/`allowlist`/`disabled` | `open` | Direct-chat access mode |
| `access.c2cAllow` | string[] | `[]` | Direct-chat allowlist (user openid) |
| `access.groupMode` | `open`/`allowlist`/`disabled` | `open` | Group access mode |
| `access.groupAllow` | string[] | `[]` | Group allowlist (group openid) |

### Rich media (media)

| Config | Type | Default | Description |
|------|------|--------|------|
| `media.enabled` | boolean | `true` | Enable rich media understanding (image/video download + tool analysis) |
| `media.maxMB` | number | `200` | Max download size (MB) |
| `media.ttlHours` | number | `24` | Media lifetime (hours), 0 = never expire |

### Vision (vision)

| Config | Type | Default | Description |
|------|------|--------|------|
| `vision.enabled` | boolean | `false` | Enable vision (qqbot_describe_image tool) |
| `vision.provider` | string | - | Vision model provider (e.g. pi-ai) |
| `vision.model` | string | - | Vision model id (e.g. qwen-vl-max) |
| `vision.maxBytes` | number | `10MB` | Max image bytes |
| `vision.maxTokens` | number | `1024` | Max output tokens |
| `vision.timeoutMs` | number | `120000` | Vision call timeout (ms) |

### File sending (sendFile)

| Config | Type | Default | Description |
|------|------|--------|------|
| `sendFile.restrictPaths` | boolean | `true` | Enable path allowlist (media + cwd + extraRoots only) |
| `sendFile.extraRoots` | string[] | `[]` | Extra allowed root directories |

## Built-in Commands

| Command | Description |
|------|------|
| `/new` (aliases `/reset` `/clear`) | Start a new session (clear context) |
| `/compact` | Compact session history (replace old records with a summary) |
| `/model` | View or switch model |
| `/preset` | View or switch agent preset (applies to new sessions) |
| `/stop` | Abort the current generation |
| `/bot-ping` | Network latency test (transport & processing time) |
| `/bot-version` | View version info |
| `/bot-status` | View current session status |
| `/bot-help` | View all commands |

## Core Modules

```
src/
├── index.ts                    # Cordis plugin entry (async apply)
├── config.ts                   # Config schema
├── types.ts                    # Global types
├── setup.ts                    # Credential binding (QR)
├── gateway/                    # Gateway assembly
│   ├── bootstrap.ts            # Startup wiring (session/event listeners, etc.)
│   └── middleware-setup.ts     # Middleware chain config
├── transport/                  # Transport layer
│   ├── inbound.ts              # QQ inbound message → agent.followup()
│   ├── outbound.ts             # session/event → QQ sendMarkdown
│   ├── outbound-buffer.ts      # Streaming buffer
│   ├── streaming-writer.ts     # Streaming writer
│   ├── reply-target.ts         # Reply target resolution
│   ├── msgid-cache.ts          # Passive reply msgid cache
│   ├── reply-limiter.ts        # Passive reply rate limiter
│   ├── tool-presenter.ts       # Tool-call presentation
│   └── chunker.ts              # Markdown chunking
├── session/                    # Session management
│   ├── session-manager.ts      # QQ peer → Agent mapping
│   └── idle-evictor.ts         # Idle eviction
├── model/                      # Model routing
│   ├── model-resolver.ts       # Route resolution
│   ├── prefs-store.ts          # Per-peer preference persistence
│   └── settings-reader.ts      # settings.yaml read-only
├── features/                   # Interaction features
│   ├── question-channel.ts     # ask_user_question Q&A channel
│   ├── approval-channel.ts     # approval confirmation channel
│   └── answer-parser.ts        # Answer parsing
├── media/                      # Media
│   ├── vision-tool.ts          # Image vision understanding
│   ├── send-file-tool.ts       # Send local files
│   └── media-cleaner.ts        # Media TTL cleanup
├── middleware/                 # Middleware
│   ├── question-answer.ts      # Q&A answer handling
│   └── attachment.ts           # Attachment handling
├── shared/                     # Shared utilities
│   ├── utils.ts                # Common helpers
│   ├── scope.ts                # scope/peer extraction
│   └── send-helper.ts          # Chunked send
└── commands/                   # Slash commands
```

## Session Routing

sessionKey: `qqbot:${appId}:${scope}:${peerId}`; a UUID session id is minted for new sessions and persisted to `model-prefs.json`, resuming by the persisted id after restarts; pre-0.6 sessions keep their originally derived ids.

Resolution strategy: in-process reuse → persisted resume → fresh create.

## Design Principles

- **Pure Cordis plugin** — follows the dsh "Plugins, not loop changes" principle
- **Declarative dependencies** — `inject = ['agents']`, no direct coupling to other plugins
- **Session isolation** — one independent Agent per QQ direct user / group
- **Preset support** — mount presets (toolkits, prompts, etc.) via the `agent-presets` service
- **Idle eviction** — auto-dispose Agents on timeout to prevent memory leaks
- **Markdown output** — replies sent as Markdown with code-block/table-aware chunking
- **Image understanding** — supports `qqbot_describe_image` vision to analyze images sent by users
- **File sending** — supports `qqbot_send_file` to send local files to users (path allowlist enabled by default)
- **Question interaction** — supports `ask_user_question` with inline keyboard buttons (mutually exclusive) or numbered replies, one question at a time with timeout
- **Approval confirmation** — supports `approval/request` to ask for user confirmation on critical actions via allow/deny buttons

## Differences in this fork

Baseline `v0.5.5`. The following are added on this branch and do not exist in upstream 0.5.5:

- **Session attach (`/attach`)** — attaches the QQ side to a session that **already exists** on the desktop,
  so the conversation continues from its own context. Sessions are listed newest-first as
  `index [project] title`; you can pick by last-question time.
  This is *not* the same thing as upstream #21 (the direction is reversed) — see
  [Relationship to upstream](#relationship-to-upstream).
- **Plugin-created sessions mounted into the sidebar** — sessions this plugin creates are attached to the
  workspace matching their cwd, so they show up in the desktop sidebar and survive idle reclamation
  (the host only mounts a session on the client's `session.create` RPC; plugin sessions never take that path).
  Everything is fail-soft: no `workspaceRegistry` (e.g. a headless profile) means a silent skip; a cwd
  mismatch only logs a warning and never interferes with message handling.
- **Per-identity admission** — separate C2C and group allowlists, with roles `admin` / `member` / `guest`.
  When a group is declared in `access.groups` with member gating on (`memberGate` not `false`),
  a member's command rights come **only from local registration in that group**, and unregistered
  members fail closed. ⚠️ Gating applies **only to declared groups**: undeclared groups, or groups that
  explicitly set `memberGate: false`, fall back to the C2C policy, so in `open` mode an unregistered group
  member can still use **non-admin** text commands (admin commands still require an admin in open mode).
  `guest` is an explicit downgrade that only grants self-service read-only commands. Admin commands
  (`/attach`, `/users`, `/grant`, `/model`, `/new`, …) require an admin role (`role: admin` or
  `commands: all`); an unregistered account cannot obtain them in any mode.
  **Button callbacks go through the same authorization as text commands** — there is no
  "command rejected but the button works" bypass (the callback side rejects unregistered callers
  outright, which is stricter than text commands). Pairing (`access.pairing`) is off by default and
  registers as `guest`: pairing only gets you an openid, it does not grant desktop-session access.
- **Group member roster** — "seen once, remembered": who spoke, their in-group openid, name and last line;
  `/users` lists members "seen but not registered". Group replies mention the asker automatically.
- **Per-group workspace** — each group gets its own session directory and the group context states where
  the local config lives, so the model does not go hunting for another bot framework's config.
- **Turn attribution** — distinguishes "turns started from QQ" from "turns started on the desktop";
  desktop-initiated turns are not pushed back to QQ, and attaching QQ mid-turn does not spill that turn out.
  The progress heartbeat only follows QQ turns.
- **Questions / approvals over QQ** — `ask_user_question` and `approval/request` render inline buttons,
  covering dropdowns, custom answers and timeouts. The two degrade **differently**: a question falls back to
  active push when the passive-reply quota is exhausted, keeping its buttons; a failed approval send instead
  returns `unavailable` (fail-closed — nothing is allowed) and does **not** fall back to active push.
- **Active push** — `tools/push.js` (Node) and `tools/push.py` (thin wrapper) for scheduled tasks:
  markdown body + command buttons + "jump to that session" buttons.

Known limitation: on Windows, without admin rights and without Developer Mode you cannot create symlinks,
so the 6 cases in `src/shared/utils.test.ts` (3) and `src/media/send-media.test.ts` (3) that depend on
symlinks fail with `EPERM`. Measured in that environment: **645 passed / 6 failed** (651 total), exactly those 6;
running upstream `0.5.5` in the same environment produces the same 6 (unrelated to these changes).
The type/test baseline is dsh `0.2.2-rc.3` (devDependencies pinned exactly); the runtime is Desktop `0.2.2-rc.5`.

## Relationship to upstream

Baseline `a4a01fa` (upstream `v0.5.5`). Upstream has 17 commits after that; this branch follows **only the
compat and bug-fix ones** and none of the feature work:

| Upstream commit | Kind | What this branch did |
| --- | --- | --- |
| `cba2495` feat(compat): support dsh 0.2.2 | compat | **Followed**: devDependencies pinned to `0.2.2-rc.3`, client build contract (platform seed table + purity gate), `settings.section.icon` slot; `dshReleases` gained `0.2.2-rc.1` |
| `0f168b3` fix(outbound): render tool results from dsh's flat content blocks | fix | **Followed**: `tool/result`'s `message.content` is now a flat `ContentBlock[]` and the failure flag lives in `message.isError`; `tool-presenter` and `events.parseEvent` updated |
| `46fce42` fix(session): attach sessions to their workspace (#21) | fix | **Followed** (mechanism borrowed; implementation reworked for this branch's cwd semantics — see below) |
| `41ab8a2` feat(compat): adopt the waterfall answerer for questions | compat | Not followed: this branch's question channel is a self-built implementation that already covers the same function; only the matching `install(ctx)` type narrowing was applied |
| `bdb537e` feat(security): mount browser-writable surfaces on the host `/api` channel | security | Not followed: this branch has its own origin checks (see [Bind page security boundary](#bind-page-security-boundary)) — a different trade-off |
| `0ddf232` feat(account): Unify QQ access and slash command modes | feature | **Semantic overlap**: this branch's per-identity admission is an independent implementation; the two are not interchangeable |
| `14d5eef` feat(outbound): deliver non-QQ turns without reusing the passive reply window | feature | **Semantic overlap**: this branch's turn attribution is an independent implementation |
| the other 10 | feature/docs | Not followed (prompt migration, archived sessions and `/unarchive`, busy-session reporting, `messageHandlingMode`, settings split and version display, assorted client fixes, README) |

**Upstream #21 and this branch's `/attach` do not overlap** — the directions are opposite, and this branch
has both:

- This branch's `/attach`: **QQ conversation → an existing desktop session.** The QQ side attaches itself to
  the session the user is already using on the desktop.
- Upstream #21: **a plugin-created session → the host workspace.** It makes sessions the plugin creates show up
  in the desktop sidebar and survive idle reclamation.

There is one necessary implementation difference: upstream passes the global `workspaceDir()` straight to the
host, but in this branch a newly created session's cwd comes from `createCwd()` (the project directory
configured for that account / group) and may differ from the global directory — and the host's `attachSession`
validates `header.cwd` after `realpath`. So this branch resolves the real value in the order
"create argument → `header.cwd` → `workspaceDir()`" and uses whichever it gets.

### Pace relative to upstream

**Staying on `v0.5.5` is a decision, not a backlog item.** Upstream has not tagged anything since `v0.5.5`;
those 17 commits still live on `main` and keep moving, and chasing a moving branch means chasing it again
next week. So this branch does **not** mirror upstream step by step:

- `main` is not tracked between releases — only the compat and bug-fix rows in the table above get taken,
  feature work does not, and there is no line-by-line alignment with upstream;
- when upstream **tags a new release**, this branch moves across once, against a stable snapshot;
- the exception is a [known issue](#known-issues) that actually bites in use: the matching upstream fix is
  taken on its own, without triggering a full catch-up.

The cost of not chasing is missing some experience improvements; the benefit is not resolving conflicts every
few days — this branch touches 144 files and 71 of them are also touched by those 17 upstream commits, so a
full catch-up is real work. Only known issue 2 (a new QQ message flips a running turn to silent) has an
upstream counterpart that has not been taken yet (`messageHandlingMode`, `bd3040b`); it can wait until it
actually gets in the way.

## Bind page security boundary

The in-app bind / config routes (`src/setup/bind-routes.ts`) **write credentials into the profile patch**, so
they are a sensitive surface. Two layers of origin checking:

1. A request carrying `Origin` must present an `Origin` whose `host:port` equals the request's `Host`
   verbatim — blocks ordinary cross-site requests. **Only `host:port` is compared, not the scheme** (the bind
   page runs over http; comparing schemes would only break reverse-proxy setups).
2. `Host` must be a loopback name (`localhost`) or an IP literal (IPv4 / IPv6); **any domain is rejected** —
   this blocks DNS rebinding. After rebinding the attacker page is *same-origin* with the local port, so the
   browser may not even send `Origin` and layer 1 fails — but `Host` is still the attacker's domain. Domains
   always come from DNS while IP literals and loopback names do not, so this check covers it outright.

Requests without a `Host` (synthetic requests from the in-process Desktop IPC bridge) are allowed: that is not
a browser and cannot be a rebinding target. LAN IPs (e.g. `192.168.1.5:61661`) are literals and still work;
reaching the bind page by **hostname** is refused — a deliberate trade-off.

Upstream took the other route in `bdb537e` (mounting these surfaces on the host's `/api` channel). This branch
does not depend on the host's `/api` being available; the cost is maintaining the routes and checks itself.

## Known issues

The following are **confirmed present and not yet fixed** (found by an independent static review on
2026-12-01; not reproduced one-by-one against the real QQ platform). Publishing this code does not make
them go away — evaluate before you install:

1. **One desktop session can be bound to several QQ conversations; outbound picks only the first match.**
   `SessionManager.attach()` writes the binding keyed by QQ conversation and never checks whether the
   desktop session is already bound to another one. Once two conversations share the same live agent,
   `transport/outbound.ts` looks up by `sessionId` and takes the first record, so a turn started by the
   later conversation may land back in the earlier private chat or group.
2. **A new QQ message can silence a QQ turn that is still running.**
   When the current turn has `echoToQQ=true` and the same agent is still `running`, a subsequent QQ message
   calls `armQqTurn()`, which overwrites it with `false`; that turn's output then stops being pushed to QQ,
   and questions/approvals fall back to the host channel.
3. **Rejected messages are written to a plaintext journal too.**
   `features/inbound-journal.ts` is mounted before access control and records the body, openid, nickname and
   the raw `author` / `mentions`; it rotates per calendar day with no on/off switch and no retention policy.
   Handle `~/.dsh-qqbot/inbound-<date>.jsonl` yourself if you have sensitive conversations.
4. **The group workspace is not guaranteed to be off the system drive.** The default directory lives under
   the plugin install/clone path, so the drive depends on where you deployed. A project dir configured in the
   group member policy takes precedence; if creating the group dir fails it falls back to the shared workspace.
5. **The default recipient of `tools/push.*` depends on the local `users.json`.** With no explicit target it
   picks the first `admin` from `users.json`, while `install-fork.ps1` writes profile config and does not
   write `users.json` — so even after installing with the script you must pass a target explicitly.
6. **`package.json`'s `types` points at `lib/index.d.ts`, which is not in the repository**
   (`.gitignore` ignores all `.d.ts`). Type declarations are missing when consuming the Git snapshot;
   run `pnpm build` once to generate them.
7. **`/bot-status` is not restricted to admins** (only `/attach` and `/users` were tightened).
8. **`pnpm typecheck:client` is already red at baseline `a4a01fa`** (`tsc -p tsconfig.client.json` exits 2
   with 28 lines of errors: 15 in `bind-page.ts` where `state` is not narrowed past `undefined` and
   `BindStateWire` members are missing on some branches, plus 2 in `client/index.ts` where slot props do not
   match). This comes from the **upstream baseline, not this fork**: restoring the baseline version of
   `src/client/index.ts` leaves the error count unchanged, and both installs pinned `typescript` 5.9.3.
   `pnpm build` only runs the root `tsc` (whose `exclude` lists `src/client`) and then tsdown, so it
   **never** runs this check — build and `vitest` are fine. Fixing it means touching upstream's bind-page
   narrowing logic, which this round does not do.

## Local Development

```bash
# Install dependencies
pnpm install

# Build
pnpm build

# Dev mode (watch)
pnpm dev

# Debug via --patch
export QQBOT_APPID="xxx" QQBOT_SECRET="xxx"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqbot/cordis.dev.yml
```

## License

[MIT](./LICENSE)
