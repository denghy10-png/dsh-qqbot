/**
 * 权限管理命令（C2C 一号一议 / 群内成员一议）
 *
 * - `/users`（别名 /bot-users）—— 列出已知 QQ 号及其生效策略；群里则列出本群成员
 * - `/grant` —— 改某号的角色（admin / member / guest）；群里则改/登记本群成员
 *
 * 设计约束：角色改动**落 users.json，不落 profile 配置**，所以改权限不需要
 * 重启 Desktop（重启会杀掉所有会话，代价极高）。配置里显式声明过的号以配置
 * 为准，`/grant` 会明确告知去改哪里，不做「改了没生效」的静默失败。
 *
 * 群消息的 senderId 是**该群的 member_openid**，与 C2C openid 不在同一命名空间，
 * 所以群里的 `/grant` 只动该群的 `groupUsers[群]`，不会误改私聊策略。
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, resolveGroupPolicy, sendMarkdownChunked } from '../shared/index.ts';
import { maskOpenid, type EffectiveUserPolicy, type UserRole } from '../middleware/user-policy.ts';
import type { UserPolicyStore } from '../middleware/user-policy.ts';
import type { GroupPolicyConfig, ImQQBotConfig } from '../config.ts';
import { findSeenByPrefix, listSeenMembers } from '../features/member-roster.ts';

const SOURCE_LABEL: Record<EffectiveUserPolicy['source'], string> = {
  config: '配置声明',
  registered: '配对登记',
  allowlist: '白名单兜底',
};

const ROLE_LABEL: Record<UserRole, string> = {
  admin: '管理员',
  member: '普通成员',
  guest: '群友',
};

/** 列表排序：管理员 → 普通成员 → 群友 */
const ROLE_RANK: Record<UserRole, number> = { admin: 0, member: 1, guest: 2 };

/** `/users` 里最多列多少个「见过但未登记」的人（名册可能很长） */
const MAX_ROSTER_LINES = 20;

/** 名册时间：今天只显示时分，更早显示「月-日 时:分」 */
function shortWhen(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '未知';
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}-${pad(d.getDate())} ${hm}`;
}

const UNREGISTERED_LABEL: Record<GroupPolicyConfig['unregistered'], string> = {
  receipt: '回执 openid（不建会话）',
  register: '回执并登记为群友',
  drop: '静默丢弃',
};

function policyLine(index: number, p: EffectiveUserPolicy): string {
  const label = p.label ? ` · ${p.label}` : '';
  const commands = p.commandsBlocked
    ? '无命令权限'
    : p.guestTier || p.role === 'guest'
      ? '仅自助命令'
      : p.allCommands || p.role === 'admin'
        ? '全部命令'
        : '只读命令';
  const projects = p.projects === null ? '不限' : p.projectsRaw.join('、');
  const preset = p.preset || '跟随全局';
  return [
    `**${index + 1}. \`${p.openid}\`**${label} · ${ROLE_LABEL[p.role]}`,
    `　命令：${commands} ｜ 项目：${projects} ｜ preset：${preset} ｜ 来源：${SOURCE_LABEL[p.source]}`,
  ].join('\n');
}

/** 按前缀匹配已登记的号（openid 太长，允许只报前几位） */
function findByPrefix(policies: EffectiveUserPolicy[], token: string): EffectiveUserPolicy[] {
  const needle = token.trim().toLowerCase();
  if (!needle) return [];
  return policies.filter((p) => p.openid.toLowerCase().startsWith(needle));
}

/** 群视角的权限清单（只列本群声明/登记过的成员；导出供单测） */
export function renderGroupUsers(
  store: UserPolicyStore,
  config: ImQQBotConfig,
  groupOpenid: string,
): string {
  const gp = resolveGroupPolicy(config, groupOpenid);
  const members = store.listGroup(groupOpenid);
  const title = gp.label ? `${gp.label}（\`${groupOpenid}\`）` : `\`${groupOpenid}\``;
  const lines: string[] = [`### 👥 本群成员（${members.length}）`, title, ''];

  lines.push(
    `门控：${gp.memberGate ? '**开启**（一群人一议，只有下面登记的成员能用）' : '关闭（本群不校验发言者）'}`
    + ` ｜ 未登记成员：${UNREGISTERED_LABEL[gp.unregistered]}`,
    '',
  );

  if (members.length === 0) {
    lines.push('（还没有登记本群成员）');
  } else {
    members
      .sort((a, b) => (ROLE_RANK[a.role] === ROLE_RANK[b.role] ? a.openid.localeCompare(b.openid) : ROLE_RANK[a.role] - ROLE_RANK[b.role]))
      .forEach((p, i) => lines.push(policyLine(i, p)));
  }

  if (!gp.declared) {
    lines.push(
      '',
      '> ⚠️ 本群还没写进 `access.groups`，当前按旧行为放行；要一群一议就把上面的群 openid 填进配置。',
    );
  }

  // 名册：本群见过、但还没登记的号（回执之外的第二条采集通道——不 @ 机器人也算「见过」）
  const registered = new Set(members.map((p) => p.openid));
  const seen = listSeenMembers(config.appId, groupOpenid).filter((s) => !registered.has(s.openid));
  if (seen.length > 0) {
    lines.push('', `### 👀 本群见过但未登记（${seen.length}）`, '');
    seen.slice(0, MAX_ROSTER_LINES).forEach((s, i) => {
      const who = s.name ? ` · ${s.name}` : '';
      // 只被 @ 到、没自己开过口：证据弱一档，标出来免得当成「活跃成员」
      const via = s.via === 'mention' ? ' · 仅被 @ 见过' : '';
      const bot = s.isBot ? ' · 🤖 机器人' : '';
      lines.push(
        `**${i + 1}. \`${s.openid}\`**${who}${bot}${via} · 见 ${s.count} 次 · 最近 ${shortWhen(s.lastSeen)}`,
      );
      if (s.lastText) lines.push(`　　“${s.lastText}”`);
    });
    if (seen.length > MAX_ROSTER_LINES) {
      lines.push(`…另有 ${seen.length - MAX_ROSTER_LINES} 人未列出（名册文件：` + '`~/.dsh-qqbot/seen-members.json`）');
    }
    lines.push('', '> 收进本群：`/grant <上面整串> guest`（群友，只有自助命令），也可以给 admin / member。');
  }

  lines.push(
    '',
    '> 加人 / 改角色：`/grant <群成员 openid 前几位> admin|member|guest`（落 users.json，立即生效）',
    '> **群友（guest）**只放 `/help`、`/ping`、`/version`、`/bot-me`，管理命令与 `/attach` 都不给，且不需要本机登记。',
    '> 群成员 openid 与私聊 openid **不是同一串**，同一个人在两处各有一份。',
  );
  return lines.join('\n');
}

/** 私聊视角：C2C 账号清单 + 已声明的群一览 */
function renderGlobalUsers(store: UserPolicyStore, config: ImQQBotConfig): string {
  const policies = store.list();
  const groups = {
    ...Object.fromEntries(Object.keys(config.access.groups ?? {}).map((gid) => [gid, true])),
    ...Object.fromEntries(store.registeredGroups().map((gid) => [gid, true])),
  };
  const groupIds = Object.keys(groups);

  const lines: string[] = [`### 👥 已接入的 QQ 号（${policies.length}）`, ''];
  if (policies.length === 0) {
    lines.push('还没有登记任何 QQ 号。');
  } else {
    policies
      .sort((a, b) => (ROLE_RANK[a.role] === ROLE_RANK[b.role] ? a.openid.localeCompare(b.openid) : ROLE_RANK[a.role] - ROLE_RANK[b.role]))
      .forEach((p, i) => lines.push(policyLine(i, p)));
  }

  if (groupIds.length > 0) {
    lines.push('', `### 👥 群聊（${groupIds.length}）`, '');
    groupIds.forEach((gid, i) => {
      const gp = resolveGroupPolicy(config, gid);
      const members = store.listGroup(gid).length;
      const name = gp.label ? `${gp.label}` : '(未命名)';
      lines.push(
        `**${i + 1}. ${name}** \`${gid}\` · 门控：${gp.memberGate ? '开' : '关'} · 成员 ${members}`
        + `${gp.declared ? '' : '（未声明，按旧行为放行）'}`,
      );
    });
    lines.push('', '> 群里发 `/users` 看本群成员；群内开白名单用 `/grant`。');
  }

  lines.push(
    '',
    '> 角色只决定**默认**命令档位；`commands: all` 的号即使标普通成员也全权（**群友除外**，`all` 对 guest 不生效）。',
    '> 改角色：`/grant <openid 前几位> admin|member|guest`（落 users.json，无需重启）',
  );
  return lines.join('\n');
}

export function usersCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: ['users', 'bot-users'],
    category: 'qqbot',
    scope: 'all',
    description: '列出已接入的 QQ 号 / 本群成员与各自权限',
    handler: async (cmdCtx) => {
      const store = manager.userPolicies;
      if (!store) return '⚠️ 权限模块未初始化';

      const { scope, peerId } = getScopePeer(cmdCtx);
      const text = scope === 'group'
        ? renderGroupUsers(store, config, peerId)
        : renderGlobalUsers(store, config);

      await sendMarkdownChunked(cmdCtx, text, config.textChunkLimit);
      return { kind: 'noop' as const };
    },
  };
}

export function grantCommand({ manager, config, logger }: CommandDeps): CategorizedCommand {
  return {
    name: 'grant',
    category: 'qqbot',
    scope: 'all',
    description: '改某个 QQ 号的角色（用法: /grant <openid|前几位> [admin|member|guest]）',
    handler: async (cmdCtx) => {
      const store = manager.userPolicies;
      if (!store) return '⚠️ 权限模块未初始化';

      const { scope, peerId } = getScopePeer(cmdCtx);
      const isGroup = scope === 'group';

      const args = (cmdCtx.command?.raw ?? '').trim().split(/\s+/).filter(Boolean);
      const [token, roleArg] = args;
      if (!token) {
        return [
          '用法: `/grant <openid 或前几位> [admin|member|guest]`',
          isGroup
            ? '群内示例: `/grant EEEE0000 guest` —— 不在本群名单里的号会被**直接登记**进本群'
            : '示例: `/grant EEEE0000 member`',
          '不带角色时只查询当前角色；不带参数时用 `/users` 查看全部账号。',
          '角色说明：`admin` 全命令 ｜ `member` 只读命令 ｜ `guest` 群友 = 只有 `/help`、`/ping`、`/version`、`/bot-me`。',
        ].join('\n');
      }

      if (isGroup) return grantInGroup(store, config, peerId, token, roleArg, logger);

      const matched = findByPrefix(store.list(), token);
      if (matched.length === 0) return `找不到以 \`${token}\` 开头的已登记号，用 \`/users\` 查看。`;
      if (matched.length > 1) {
        const list = matched.map((p) => `· \`${p.openid}\``).join('\n');
        return `\`${token}\` 匹配到 ${matched.length} 个号，请多给几位：\n${list}`;
      }

      const target = matched[0];
      if (!target) return `找不到以 \`${token}\` 开头的已登记号，用 \`/users\` 查看。`;
      if (!roleArg) {
        return `\`${target.openid}\` 当前角色：**${ROLE_LABEL[target.role]}**（来源：${SOURCE_LABEL[target.source]}）`;
      }

      const role = roleArg.toLowerCase();
      if (role !== 'admin' && role !== 'member' && role !== 'guest') {
        return `角色只有 admin / member / guest 三种，收到的是 \`${roleArg}\`。`;
      }

      const updated = store.setRole(target.openid, role);
      if (!updated) {
        return [
          `⚠️ \`${target.openid}\` 的角色是 profile 配置里**显式声明**的（access.users），`,
          '`/grant` 不会覆盖它。要改就去改 profile 的 `cordis.patch.yml` 里该号那一行，',
          '改完需要重启 Desktop 才生效（配置是启动时读的）。',
        ].join('\n');
      }

      logger?.info(`im-qqbot: /grant ${maskOpenid(target.openid)} -> ${role}`);
      return `✅ \`${target.openid}\` 角色已改为 **${ROLE_LABEL[updated.role]}**（立即生效，无需重启）`;
    },
  };
}

/**
 * 群内 `/grant` 语义：
 * - 命中本群已登记成员 → 改角色（配置里显式声明的改不了）；
 * - 未命中且给了角色 → 视为「把这个群成员 openid 加进本群白名单」（落 groupUsers）。
 *
 * 这样回执里拿到的 openid 可以直接用 `/grant` 一步收进白名单，不必改配置重启。
 */
function grantInGroup(
  store: UserPolicyStore,
  config: ImQQBotConfig,
  groupOpenid: string,
  token: string,
  roleArg: string | undefined,
  logger: CommandDeps['logger'],
): string {
  const matched = findByPrefix(store.listGroup(groupOpenid), token);

  if (matched.length > 1) {
    const list = matched.map((p) => `· \`${p.openid}\``).join('\n');
    return `\`${token}\` 匹配到 ${matched.length} 个本群成员，请多给几位：\n${list}`;
  }

  const role = roleArg?.toLowerCase();
  const validRole: UserRole | undefined = role === 'admin' || role === 'member' || role === 'guest' ? role : undefined;
  if (roleArg && !validRole) {
    return `角色只有 admin / member / guest 三种，收到的是 \`${roleArg}\`。`;
  }

  const target = matched[0];
  if (!target) {
    // 未命中：当作「登记这个群成员 openid」
    if (!validRole) {
      return [
        `本群没有以 \`${token}\` 开头的成员。`,
        `如果这是刚回执拿到的群成员 openid，请带角色登记：\`/grant ${token} guest\`（群友，只有自助命令）`,
      ].join('\n');
    }
    if (token.trim().length < 8) {
      return `\`${token}\` 看起来不像完整的群成员 openid（太短），请粘贴回执里的那一整串。`;
    }
    // 名册兜底：粘的是前缀而不是整串时明确报候选，别把前缀当成 openid 写进名单
    const known = findSeenByPrefix(config.appId, groupOpenid, token);
    const exact = known.find((m) => m.openid.toLowerCase() === token.trim().toLowerCase());
    if (!exact && known.length > 0) {
      return [
        `⚠️ \`${token}\` 只是前缀，本群名册里匹配到 ${known.length} 个成员：`,
        known.slice(0, 5).map((m) => `· \`${m.openid}\`${m.name ? ` · ${m.name}` : ''}`).join('\n'),
        '请粘贴整串再登记（前缀写进名单不会生效）。',
      ].join('\n');
    }
    const created = store.registerInGroup(groupOpenid, token.trim(), validRole);
    if (!created) return `登记 \`${token}\` 失败（openid 为空？）。`;
    logger?.info(
      `im-qqbot: /grant 群内登记 group=${maskOpenid(groupOpenid)} member=${maskOpenid(created.openid)} role=${validRole}`,
    );
    const gp = resolveGroupPolicy(config, groupOpenid);
    const warn = gp.memberGate
      ? ''
      : '\n> ⚠️ 本群 `memberGate` 是关的，登记只用于命令鉴权，不限制普通对话。';
    return `✅ 已把 \`${created.openid}\` 登记进本群，角色 **${ROLE_LABEL[created.role]}**（立即生效）${warn}`;
  }

  if (!validRole) {
    return `\`${target.openid}\` 在本群的角色：**${ROLE_LABEL[target.role]}**（来源：${SOURCE_LABEL[target.source]}）`;
  }

  const updated = store.setGroupRole(groupOpenid, target.openid, validRole);
  if (!updated) {
    return [
      `⚠️ \`${target.openid}\` 的角色是 profile 配置里**显式声明**的（access.groups 下的 users），`,
      '`/grant` 不会覆盖它；要改就改配置里该群的那一行（改完需重启 Desktop）。',
    ].join('\n');
  }

  logger?.info(
    `im-qqbot: /grant 群内改角色 group=${maskOpenid(groupOpenid)} member=${maskOpenid(updated.openid)} -> ${validRole}`,
  );
  return `✅ \`${updated.openid}\` 在本群的角色已改为 **${ROLE_LABEL[updated.role]}**（立即生效）`;
}

/** 当前发送者的策略速览（供 /bot-me、/whoami 复用） */
export function describeSelf(
  manager: CommandDeps['manager'],
  cmdCtx: Parameters<NonNullable<CategorizedCommand['handler']>>[0],
): string {
  const { scope, peerId } = getScopePeer(cmdCtx);
  const policy = manager.userPolicies?.resolveFor(scope, peerId, cmdCtx.message.senderId ?? '');
  if (!policy) return '未登记';
  return `${ROLE_LABEL[policy.role]}（${SOURCE_LABEL[policy.source]}）`;
}
