/**
 * 每号策略（C2C 一号一议 + 群内成员一议）+ 配对登记。
 *
 * ## 为什么要有这一层
 *
 * 官方 SDK 的 `accessPolicy` 是二分门：要么放行、要么 `stop()`，且群聊维度
 * 只比 groupOpenid（不看谁在说话），没有任何角色概念。DSH 插件原本直接用它
 * 挡 C2C，结果「加第二个 QQ 号」必然表现为机器人完全不理人 —— 且因为
 * `onBlock` 只在 debug 下打日志，连一行日志都没有，无从排查。
 *
 * 这一层把 C2C 从「能不能进来」升级成「谁、什么角色、能干什么」：
 *
 * - 角色：admin（全部命令）/ member（默认只读命令）；`commands: 'all'` 可让
 *   member 也拿到全部命令，于是「先全开、之后逐号收紧」只改配置一个字段。
 * - 项目范围：`projects` 决定该号能接管/看到哪些目录下的会话（`/attach` 与
 *   resume 校验共用），空 = 不限。
 * - preset：每号可固定一个 agent preset（DSH 里 preset 才是工具集与系统提示
 *   的载体，等价于 claude 网关的 allowed_tools / denied_tools）。
 * - 配对：`access.pairing` 按需打开时，未登记号发消息只登记 openid 并回执，
 *   不建会话、不调模型、不给工具。
 *
 * ## 群聊为什么是两级结构
 *
 * 群消息的 `senderId` 是**该群的 member_openid**，与 C2C 的 user openid 不在
 * 同一命名空间（同一个人在不同群的 member_openid 也可能不同）。所以群权限不能
 * 复用 `access.users`，必须挂在 `access.groups[群 openid].users[群成员 openid]`
 * 下：一群一议、群里一用户一议。未声明的群按旧行为放行（只留一条 info 日志），
 * 声明过且 `memberGate: true` 的群才校验发言者；未登记成员 @bot 时给一条
 * 带 openid 的回执（`unregistered: 'receipt'`，不建会话、不调模型）。
 *
 * ## 存储与优先级
 *
 * 生效策略的解析顺序（先命中先用）：
 *   1. `access.users[openid]`（profile 里显式声明，权威）
 *   2. `users.json` 里的配对登记（`~/.dsh-qqbot/users.json`，`/grant` 可改）
 *   3. `access.c2cAllow` 名单兜底（迁移兼容：在白名单但没写 users 的号 = 全权）
 *
 * 群内成员的登记存在同一个文件的 `groupUsers[群 openid][群成员 openid]` 下，
 * 优先级同构：`access.groups[gid].users[sid]` → `groupUsers` 登记。
 *
 * users.json 与 model-prefs.json 同目录、同一套原子写 + 写前合并语义：
 * 多个 profile / 多进程共存时，各自的登记不会互相覆盖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { PLUGIN_HOME } from "../shared/dirs.js";
import { groupAccessOf } from "../shared/group-policy.js";
import { isAddressedToBot } from "../shared/mention-detect.js";
/** 路径归一化：Windows 大小写不敏感 + 统一分隔符，用于项目白名单比较 */
export function normalizeProjectPath(input) {
    const abs = resolve(input);
    const unified = abs.replace(/\\/g, '/');
    return process.platform === 'win32' ? unified.toLowerCase() : unified;
}
/** 目标目录是否落在允许的目录（含子目录）之内 */
export function isProjectAllowed(projects, cwd) {
    if (projects === null)
        return true;
    if (!cwd)
        return false;
    const target = normalizeProjectPath(cwd);
    for (const root of projects) {
        if (target === root)
            return true;
        if (target.startsWith(`${root}/`))
            return true;
    }
    return false;
}
/** openid 脱敏：日志里只留前 8 位 */
export function maskOpenid(openid) {
    return openid.length <= 8 ? openid : `${openid.slice(0, 8)}…`;
}
export class UserPolicyStore {
    access;
    logger;
    filePath;
    stored;
    /** 群内成员登记：群 openid → (群成员 openid → 登记记录) */
    storedGroups;
    constructor(access, logger, filePath) {
        this.access = access;
        this.logger = logger;
        this.filePath = filePath ?? resolve(PLUGIN_HOME, 'users.json');
        const disk = this.readDisk();
        this.stored = this.normalizeUsers(disk?.users);
        this.storedGroups = this.normalizeGroups(disk?.groupUsers);
    }
    /** 解析生效策略；未登记 / 不在名单 → undefined */
    resolve(openid) {
        if (!openid)
            return undefined;
        const explicit = this.access.users?.[openid];
        if (explicit)
            return this.compose(openid, explicit, 'config');
        const registered = this.stored[openid];
        if (registered) {
            return this.compose(openid, {
                role: registered.role ?? 'member',
                label: registered.label ?? '',
                commands: 'role',
                projects: [],
                preset: '',
            }, 'registered');
        }
        // 迁移兼容：白名单里的号从未写过 users → 按全权处理，保持修复前行为
        if (this.access.c2cAllow?.includes(openid)) {
            return this.compose(openid, { role: 'admin', label: '', commands: 'all', projects: [], preset: '' }, 'allowlist');
        }
        return undefined;
    }
    /** 配对登记（幂等：已存在则原样返回，不改角色） */
    register(openid, role, label) {
        const existing = this.stored[openid];
        if (!existing) {
            this.stored[openid] = { role, label: label ?? '', pairedAt: new Date().toISOString() };
            this.write();
            this.logger.info(`im-qqbot: paired openid=${maskOpenid(openid)} role=${role}`);
        }
        return this.resolve(openid) ?? this.compose(openid, { role: existing?.role ?? role, label: existing?.label ?? '', commands: 'role', projects: [], preset: '' }, 'registered');
    }
    /** 改角色（配置里显式声明的号改不了，返回 undefined 让命令层解释） */
    setRole(openid, role) {
        if (this.access.users?.[openid])
            return undefined;
        const record = { ...(this.stored[openid] ?? {}), role };
        this.stored[openid] = record;
        this.write();
        this.logger.info(`im-qqbot: role updated openid=${maskOpenid(openid)} role=${role}`);
        return this.resolve(openid);
    }
    /** 列出所有已知号（配置 + 登记 + 名单），用于 /users */
    list() {
        const ids = new Set([
            ...Object.keys(this.access.users ?? {}),
            ...Object.keys(this.stored),
            ...(this.access.c2cAllow ?? []),
        ]);
        return [...ids].map((id) => this.resolve(id)).filter((p) => p !== undefined);
    }
    /**
     * 命令权限：adminOnly 命令需要 admin 角色或 commands: 'all'。
     *
     * 群友（guest）在这里一律 fail-closed —— 它能不能跑某条命令取决于**命令名**
     * （自助白名单），只有 `commandPolicyAuth` 知道命令名，所以这里不给放行。
     */
    canRun(openid, adminOnly) {
        const policy = this.resolve(openid);
        if (!policy)
            return { ok: false };
        if (policy.commandsBlocked)
            return { ok: false, policy };
        if (policy.guestTier)
            return { ok: false, policy };
        if (!adminOnly)
            return { ok: true, policy };
        if (policy.adminCommands)
            return { ok: true, policy };
        return { ok: false, policy };
    }
    /** 项目权限（供 /attach 过滤与 attach() 校验共用） */
    projectAllowed(openid, cwd) {
        const policy = this.resolve(openid);
        if (!policy)
            return false;
        return isProjectAllowed(policy.projects, cwd);
    }
    /** 按 scope 判项目权限（群聊走群内成员策略） */
    projectAllowedFor(scope, peerId, senderId, cwd) {
        const policy = this.resolveFor(scope, peerId, senderId);
        if (!policy)
            return false;
        return isProjectAllowed(policy.projects, cwd);
    }
    /** 该号固定 preset（空串 = 未指定） */
    presetFor(openid) {
        return this.resolve(openid)?.preset ?? '';
    }
    // ── 群聊：一群一议 + 群里一用户一议 ──
    /**
     * 解析某群内某成员的生效策略。
     *
     * 顺序：`access.groups[gid].users[sid]`（配置权威）→ `groupUsers` 登记。
     * 群未声明 / 成员未登记 → `undefined`（是否放行由群策略的 `memberGate` 决定）。
     */
    resolveInGroup(groupOpenid, memberOpenid) {
        if (!groupOpenid || !memberOpenid)
            return undefined;
        const explicit = groupAccessOf(this.access, groupOpenid)?.users?.[memberOpenid];
        if (explicit) {
            return this.capGroupCommands(this.compose(memberOpenid, explicit, 'config', groupOpenid), memberOpenid);
        }
        const registered = this.storedGroups[groupOpenid]?.[memberOpenid];
        if (registered) {
            return this.capGroupCommands(this.compose(memberOpenid, this.registeredRaw(registered), 'registered', groupOpenid), memberOpenid);
        }
        return undefined;
    }
    /** 群内登记（幂等：已在登记表里则原样返回，不改角色） */
    registerInGroup(groupOpenid, memberOpenid, role, label) {
        if (!groupOpenid || !memberOpenid)
            return undefined;
        const bucket = this.storedGroups[groupOpenid] ?? {};
        if (!bucket[memberOpenid]) {
            bucket[memberOpenid] = { role, label: label ?? '', pairedAt: new Date().toISOString() };
            this.storedGroups[groupOpenid] = bucket;
            this.write();
            this.logger.info(`im-qqbot: 群内登记 group=${maskOpenid(groupOpenid)} member=${maskOpenid(memberOpenid)} role=${role}`);
        }
        return this.resolveInGroup(groupOpenid, memberOpenid);
    }
    /** 改群内成员角色（配置里显式声明的成员改不了 → undefined） */
    setGroupRole(groupOpenid, memberOpenid, role) {
        if (groupAccessOf(this.access, groupOpenid)?.users?.[memberOpenid])
            return undefined;
        const bucket = this.storedGroups[groupOpenid] ?? {};
        bucket[memberOpenid] = { ...(bucket[memberOpenid] ?? {}), role };
        this.storedGroups[groupOpenid] = bucket;
        this.write();
        this.logger.info(`im-qqbot: 群内角色更新 group=${maskOpenid(groupOpenid)} member=${maskOpenid(memberOpenid)} role=${role}`);
        return this.resolveInGroup(groupOpenid, memberOpenid);
    }
    /** 列出某群已声明的成员（配置 + 登记），用于 /users 群视角 */
    listGroup(groupOpenid) {
        if (!groupOpenid)
            return [];
        const ids = new Set([
            ...Object.keys(groupAccessOf(this.access, groupOpenid)?.users ?? {}),
            ...Object.keys(this.storedGroups[groupOpenid] ?? {}),
        ]);
        return [...ids]
            .map((id) => this.resolveInGroup(groupOpenid, id))
            .filter((p) => p !== undefined);
    }
    /** 已登记过成员的群 openid 列表 */
    registeredGroups() {
        return Object.keys(this.storedGroups).filter((gid) => Object.keys(this.storedGroups[gid] ?? {}).length > 0);
    }
    /** 按 scope 解析：群 → 群内成员策略；私聊 → 全局策略 */
    resolveFor(scope, peerId, senderId) {
        if (scope === 'group')
            return this.resolveInGroup(peerId, senderId);
        return this.resolve(senderId);
    }
    /** 某群内某成员固定 preset（空串 = 未指定） */
    presetForMember(groupOpenid, memberOpenid) {
        return this.resolveInGroup(groupOpenid, memberOpenid)?.preset ?? '';
    }
    // ── 私有 ──
    /**
     * 群内成员的命令权限一律派生自**本机登记**（用户裁定 2026-11-25）。
     *
     * 群里除了登记过的号，通常还有别的 agent 和群友，定位是「交流 + 协同」，不能让它们
     * 指挥本机的机器人跑 `/model`、`/attach` 这类命令，更不能改配置。所以：
     *
     * - 本机登记过的号（`access.users` / users.json / c2cAllow）→ 沿用它在私聊侧的命令档位；
     * - 没登记过 → `commandsBlocked = true`，群条目里写 `commands: 'all'` 也不生效。
     *
     * `role` 保留群条目里声明的值（只用于 `/users` 展示），不参与命令判定 ——
     * 唯一的例外是**群友（guest）**：它是一条显式的降权声明，不需要本机登记即可生效，
     * 效果是「只给自助只读命令」（用户裁定 2026-11-26）。
     * 「本机登记」用群内 member_openid 去查：这两个命名空间按设计可能不同，查不到就
     * fail-closed（不给命令），而不是放行——群里多给权限的代价远大于少给。
     */
    capGroupCommands(policy, memberOpenid) {
        // 群条目显式写了 guest → 降权为群友，不要求本机登记
        if (policy.guestTier) {
            return { ...policy, allCommands: false, adminCommands: false, commandsBlocked: false, guestTier: true };
        }
        const global = this.resolve(memberOpenid);
        if (!global) {
            return { ...policy, allCommands: false, adminCommands: false, commandsBlocked: true };
        }
        return {
            ...policy,
            allCommands: global.allCommands,
            adminCommands: global.adminCommands,
            commandsBlocked: false,
            // 本机登记为群友的号，在群里也只按群友判定（不因群条目没写 guest 而升权）
            guestTier: global.guestTier,
        };
    }
    compose(openid, raw, source, groupOpenid) {
        const projectsRaw = raw.projects ?? [];
        // 群友是显式降权：无视 commands: 'all' 与 allowlist 兜底，永远只到自助命令
        const guest = raw.role === 'guest';
        return {
            openid,
            role: raw.role === 'admin' ? 'admin' : guest ? 'guest' : 'member',
            label: raw.label ?? '',
            allCommands: !guest && (raw.commands === 'all' || source === 'allowlist'),
            adminCommands: !guest && (raw.role === 'admin' || raw.commands === 'all' || source === 'allowlist'),
            commandsBlocked: false,
            guestTier: guest,
            projects: projectsRaw.length === 0 ? null : projectsRaw.map((p) => normalizeProjectPath(p)),
            projectsRaw,
            preset: raw.preset ?? '',
            source,
            ...(groupOpenid ? { groupOpenid } : {}),
        };
    }
    /** 登记记录 → 策略原文（登记只记角色，命令档位跟随角色、项目不限） */
    registeredRaw(record) {
        return {
            role: record.role ?? 'member',
            label: record.label ?? '',
            commands: 'role',
            projects: [],
            preset: '',
        };
    }
    normalizeUsers(input) {
        const out = {};
        for (const [openid, value] of Object.entries(input ?? {})) {
            if (!openid || typeof value !== 'object' || value === null)
                continue;
            out[openid] = {
                role: value.role === 'admin' ? 'admin' : value.role === 'guest' ? 'guest' : value.role === 'member' ? 'member' : undefined,
                label: typeof value.label === 'string' ? value.label : '',
                pairedAt: typeof value.pairedAt === 'string' ? value.pairedAt : undefined,
            };
        }
        return out;
    }
    normalizeGroups(input) {
        const out = {};
        for (const [groupOpenid, members] of Object.entries(input ?? {})) {
            if (!groupOpenid || typeof members !== 'object' || members === null)
                continue;
            const normalized = this.normalizeUsers(members);
            if (Object.keys(normalized).length > 0)
                out[groupOpenid] = normalized;
        }
        return out;
    }
    /** 原子写 + 写前合并（保留其他写者的条目，本进程内存值优先） */
    write() {
        try {
            mkdirSync(dirname(this.filePath), { recursive: true });
            const disk = this.readDisk();
            const mergedUsers = { ...(disk?.users ?? {}), ...this.stored };
            const mergedGroups = {};
            for (const [gid, members] of Object.entries(disk?.groupUsers ?? {})) {
                if (members && typeof members === 'object')
                    mergedGroups[gid] = { ...members };
            }
            for (const [gid, members] of Object.entries(this.storedGroups)) {
                mergedGroups[gid] = { ...(mergedGroups[gid] ?? {}), ...members };
            }
            const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
            try {
                writeFileSync(tmp, JSON.stringify({ users: mergedUsers, groupUsers: mergedGroups }, null, 2), 'utf8');
                renameSync(tmp, this.filePath);
            }
            catch (err) {
                try {
                    unlinkSync(tmp);
                }
                catch {
                    /* 临时文件可能不存在 */
                }
                throw err;
            }
        }
        catch (err) {
            this.logger.warn(`im-qqbot: users.json 写入失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    readDisk() {
        try {
            if (!existsSync(this.filePath))
                return undefined;
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
            return { users: parsed.users ?? {}, groupUsers: parsed.groupUsers ?? {} };
        }
        catch (err) {
            this.logger.warn(`im-qqbot: users.json 解析失败，按空名单处理: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
    }
}
/** 已告警过的 openid，避免未登记号反复刷日志 */
const warnedOpenids = new Set();
/** 已提示过「未声明」的群，避免每来一条消息刷一条日志 */
const warnedGroups = new Set();
/** 群内未登记成员的回执节流：`${群}:${成员}` → 上次回执时间戳 */
const groupReceiptAt = new Map();
/** 群内未登记成员回执的节流窗口（同一人同一群 10 分钟内只回执一次） */
const GROUP_RECEIPT_WINDOW_MS = 10 * 60 * 1000;
/** 节流表上限：超过就清掉已过窗口的条目（长时间运行时防止无界增长） */
const GROUP_RECEIPT_PRUNE_AT = 500;
function pruneReceiptThrottle(now) {
    if (groupReceiptAt.size < GROUP_RECEIPT_PRUNE_AT)
        return;
    for (const [key, at] of groupReceiptAt) {
        if (now - at >= GROUP_RECEIPT_WINDOW_MS)
            groupReceiptAt.delete(key);
    }
}
/**
 * 清空模块级的运行态（已告警集合 + 回执节流表）。
 *
 * 进程内没有调用点，仅供单测隔离用：这几个集合是模块级单例，
 * 不重置会让后一个用例看到前一个用例留下的「已回执 / 已告警」状态。
 */
export function resetUserPolicyRuntimeState() {
    warnedOpenids.clear();
    warnedGroups.clear();
    groupReceiptAt.clear();
}
/**
 * 每号策略中间件（C2C 一号一议 + 群内成员一议）。
 *
 * C2C（`kind === 'c2c' | 'dm'`）：
 * - `disabled` → 阻断；
 * - `open` → 放行且不做任何角色判定（不登记、不限权，语义与修复前一致）；
 * - `allowlist` → 已登记放行并附策略；未登记且配对开 → 登记并给 inbound 打标
 *   （由 inbound 发回执，不建会话）；未登记且配对关 → 丢弃并留一条 warn。
 *
 * 群聊（`kind === 'group'`）：能不能进这个群由 SDK `accessPolicy` 先判（`groupMode`），
 * 这里只管「群里谁在说话」：
 * - 群未在 `access.groups` 声明 → 按旧行为放行（一条 info 日志提示忘了声明）；
 * - 已声明且 `memberGate: false` → 不校验成员，只补挂已登记成员的策略；
 * - 已声明且 `memberGate: true` → 成员必须在 `users` 里登记过；未登记时按
 *   `unregistered` 处理：`receipt` 只回执 openid（节流）、`register` 回执并登记、
 *   `drop` 静默丢弃。回执走 `ctx.message.qqbotPairing`，由 inbound 发送并直接返回。
 *   **回执只在「这一条消息真的 @ 了本 bot」时发**：开了群内全部消息权限后每条群消息
 *   都会到这一层，不判 @ 就等于群里每有人说话我们都插一句（判定见 shared/mention-detect）。
 */
export function userPolicyMiddleware(store, access, logger) {
    return async (ctx, next) => {
        const msg = ctx?.message;
        const kind = msg?.kind;
        if (kind === 'group') {
            await handleGroup(ctx, msg, store, access, logger, next);
            return;
        }
        if (kind !== 'c2c' && kind !== 'dm') {
            await next();
            return;
        }
        if (access.c2cMode === 'disabled') {
            ctx.stop?.('access:c2c-disabled');
            return;
        }
        if (access.c2cMode === 'open') {
            const policy = store.resolve(msg.senderId);
            if (policy)
                msg.qqbotPolicy = policy;
            await next();
            return;
        }
        const openid = String(msg.senderId ?? '');
        const policy = store.resolve(openid);
        if (policy) {
            msg.qqbotPolicy = policy;
            await next();
            return;
        }
        if (access.pairing) {
            const registered = store.register(openid, access.pairingRole);
            msg.qqbotPairing = {
                scope: 'c2c',
                openid,
                role: registered.role,
                registered: true,
            };
            await next();
            return;
        }
        if (openid && !warnedOpenids.has(openid)) {
            warnedOpenids.add(openid);
            logger.warn(`im-qqbot: 未登记私聊号已丢弃 openid=${maskOpenid(openid)}（access.c2cMode=allowlist 且 pairing=false；`
                + '先开 pairing 让机器人回执 openid，或把该号写进 access.users）');
        }
        ctx.stop?.('access:unregistered-c2c');
    };
}
/** 群聊分支：一群一议 + 群里一用户一议 */
async function handleGroup(ctx, msg, store, access, logger, next) {
    const groupOpenid = String(msg?.groupOpenid ?? '');
    const memberOpenid = String(msg?.senderId ?? '');
    if (!groupOpenid) {
        await next();
        return;
    }
    const decl = groupAccessOf(access, groupOpenid);
    const policy = store.resolveInGroup(groupOpenid, memberOpenid);
    if (policy)
        msg.qqbotPolicy = policy;
    // 未声明：保持旧行为（群按 groupMode 放行、不校验群内发言者）
    if (!decl) {
        if (!warnedGroups.has(groupOpenid)) {
            warnedGroups.add(groupOpenid);
            logger.info(`im-qqbot: 群 ${maskOpenid(groupOpenid)} 未在 access.groups 声明，按旧行为放行（不校验群内发言者）；`
                + '要一群一议就把群 openid 写进 access.groups（群内发 /bot-me 或 /whoami 可查）');
        }
        await next();
        return;
    }
    // 已声明但关掉成员门控：不校验，只把已登记成员的策略挂上去
    if (decl.memberGate === false) {
        await next();
        return;
    }
    if (policy) {
        await next();
        return;
    }
    const mode = decl.unregistered ?? 'receipt';
    if (mode === 'drop') {
        if (memberOpenid && !warnedOpenids.has(`${groupOpenid}:${memberOpenid}`)) {
            warnedOpenids.add(`${groupOpenid}:${memberOpenid}`);
            logger.warn(`im-qqbot: 群内未登记成员已丢弃 group=${maskOpenid(groupOpenid)} member=${maskOpenid(memberOpenid)}`
                + '（access.groups[群].memberGate=true 且 unregistered=drop）');
        }
        ctx.stop?.('access:unregistered-group');
        return;
    }
    // 未登记 + 这一条没 @ 本 bot → 不发回执，放行到下一层（历史缓冲照记，@ 门控会拦）。
    //
    // 开了「接收群内全部消息」权限之后，群里每条消息都会到这一层；如果照发回执，
    // 群里每有人开口我们就插一句「你还不在本群名单里」—— 那是刷屏，不是服务。
    // 「不静默丢人」这条仍然成立：名册（`memberRosterRecorder`，第 3.4 步）在这之前
    // 已经记过这个人，`/users` 里列得出来，只是不在群里广播回执。
    const addressed = isAddressedToBot({ kind: 'group', rawEventType: msg?.rawEventType, content: msg?.content, mentions: msg?.mentions }, String(ctx?.bot?.appId ?? ''));
    if (!addressed) {
        await next();
        return;
    }
    // 回执节流：同一人同一群 10 分钟内只回执一次，避免连发消息时刷屏
    const throttleKey = `${groupOpenid}:${memberOpenid}`;
    const now = Date.now();
    pruneReceiptThrottle(now);
    const last = groupReceiptAt.get(throttleKey) ?? 0;
    if (now - last < GROUP_RECEIPT_WINDOW_MS) {
        ctx.stop?.('access:unregistered-group-throttled');
        return;
    }
    groupReceiptAt.set(throttleKey, now);
    const registered = mode === 'register'
        ? store.registerInGroup(groupOpenid, memberOpenid, 'guest')
        : undefined;
    msg.qqbotPairing = {
        scope: 'group',
        openid: memberOpenid,
        role: registered?.role ?? 'guest',
        registered: Boolean(registered),
        groupOpenid,
        groupLabel: decl.label ?? '',
    };
    logger.info(`im-qqbot: 群内未登记成员回执 group=${maskOpenid(groupOpenid)} member=${maskOpenid(memberOpenid)} `
        + `mode=${mode} registered=${Boolean(registered)}`);
    await next();
}
//# sourceMappingURL=user-policy.js.map