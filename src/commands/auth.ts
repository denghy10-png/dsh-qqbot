/**
 * 命令鉴权 — 挂到 SlashCommand.authorized 的回调
 *
 * 两代实现并存：
 *
 * - `commandAllowlistAuth`（旧）：只判「发送者是否在 c2cAllow」，二分、无角色。
 *   保留导出是为了不破坏既有单测与外部调用。
 * - `commandPolicyAuth`（新）：走 `UserPolicyStore` 的一号一议策略 ——
 *   已登记号按其角色/命令档位判定；未登记号一律 fail-closed（见下）。
 *
 * **未登记号不给管理命令（2026-12-01 修复）**：早先未登记号在 `c2cMode=open`
 * 下直接放行，且这次放行发生在 `adminOnly` 判定**之前**，于是任何陌生号都能跑
 * `/attach`、`/model` 这类命令 —— 等于把别人的桌面会话交出去。现在 open 模式
 * 只对**非管理命令**保留旧语义，管理命令一律要求「本机登记 + 角色够」。
 *
 * 按钮点击（interaction）与文字命令共用 `resolveCallerPolicy` + `authorizeInteraction`：
 * 同一个人、同一份策略、同一套结论。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.ts';
import type { EffectiveUserPolicy, UserPolicyStore } from '../middleware/user-policy.ts';
import { maskOpenid } from '../middleware/user-policy.ts';

/** 鉴权配置投影（结构化，便于单测） */
export interface CommandAuthConfigLike {
  access: {
    c2cMode: 'open' | 'allowlist' | 'disabled';
    c2cAllow: readonly string[];
    /** 每群策略（只取鉴权需要的字段；未声明 = undefined） */
    groups?: Record<string, { memberGate?: boolean } | undefined>;
  };
}

const DENIED = '⚠️ 无权限执行此命令';
const DENIED_ADMIN = '⚠️ 无权限执行此命令（需要管理员）';
const DENIED_GROUP_MEMBER = '⚠️ 本群内你没有命令权限（这个群只用于交流与协作，命令权限只给本机登记过的号）';
const DENIED_GUEST = '⚠️ 群友身份只能用自助命令（`/help`、`/ping`、`/version`、`/bot-me`），管理命令与接管命令不对群友开放';

/** 构造命令白名单鉴权回调 */
export function commandAllowlistAuth(
  config: CommandAuthConfigLike,
  logger?: Logger,
): (ctx: SlashCommandHandlerContext) => boolean | string {
  return (ctx) => {
    if (config.access.c2cMode !== 'allowlist') return true;
    const senderId = ctx.message.senderId;
    if (!senderId || !config.access.c2cAllow.includes(senderId)) {
      logger?.warn(`im-qqbot: command auth denied: sender=${senderId ?? '(missing)'}`);
      return DENIED;
    }
    return true;
  };
}

/** 策略鉴权所需依赖（只取用到的字段，便于单测注入） */
export interface CommandPolicyAuthDeps {
  access: CommandAuthConfigLike['access'];
  userPolicies?: UserPolicyStore;
  logger?: Logger;
}

/**
 * 「调用者是谁」的结构化描述。
 *
 * 文字命令由 `ctx.message` 投影而来；按钮回调由 interaction 事件投影而来
 * （群的点击者在 `group_member_openid`，c2c 在 `user_openid`）。
 */
export interface CallerIdentity {
  senderId?: string;
  isGroup: boolean;
  groupOpenid?: string;
}

/**
 * 「你是群里的谁 / 你的策略是什么」——文字命令与按钮点击共用的唯一实现。
 *
 * 群聊（`isGroup`）：群在 `access.groups` 里声明且 `memberGate: true` 时，按
 * 「该群内该成员」的策略判定 —— 群消息的 senderId 是群内 member_openid，拿它去
 * 查 C2C 策略永远查不到。未声明的群按 C2C 策略判定（旧语义）。
 */
export function resolveCallerPolicy(
  deps: CommandPolicyAuthDeps,
  caller: CallerIdentity,
): { policy: EffectiveUserPolicy | undefined; gated: boolean } {
  const groupOpenid = caller.isGroup ? (caller.groupOpenid ?? '') : '';
  const decl = caller.isGroup && groupOpenid ? deps.access.groups?.[groupOpenid] : undefined;
  /** 该群开了成员门控（一群一议）：只认群内策略 */
  const gated = Boolean(decl && decl.memberGate !== false);
  const policy = gated
    ? (caller.senderId ? deps.userPolicies?.resolveInGroup(groupOpenid, caller.senderId) : undefined)
    : (caller.senderId ? deps.userPolicies?.resolve(caller.senderId) : undefined);
  return { policy, gated };
}

/**
 * 构造按角色判定的命令鉴权回调。
 *
 * @param adminOnly true = 仅管理员（或 `commands: 'all'` 的号）可用
 * @param guestAllowed true = 群友（guest）也能用；缺省 false（除自助命令外一律不给）
 *
 * 群友判定排在管理员判定**之前**：guest 永远到不了 admin 分支，即使被误写成
 * `commands: 'all'` 也拿不到管理命令。
 */
export function commandPolicyAuth(
  deps: CommandPolicyAuthDeps,
  adminOnly: boolean,
  guestAllowed = false,
): (ctx: SlashCommandHandlerContext) => boolean | string {
  return (ctx) => {
    const senderId = ctx.message.senderId;
    const msg = ctx.message as unknown as { kind?: string; groupOpenid?: string };
    const isGroup = msg.kind === 'group';
    const groupOpenid = isGroup ? (msg.groupOpenid ?? '') : '';
    const { policy, gated } = resolveCallerPolicy(deps, { senderId, isGroup, groupOpenid });
    const groupTag = gated ? `group=${maskOpenid(groupOpenid)} ` : '';
    const senderTag = senderId ? maskOpenid(senderId) : '(missing)';

    if (!policy) {
      if (gated) {
        deps.logger?.warn(`im-qqbot: 命令鉴权拒绝（群内未登记成员）: ${groupTag}sender=${senderTag}`);
        return DENIED;
      }
      // 未登记：open 模式下非管理命令沿用旧语义（不设限），管理命令一律 fail-closed。
      // 顺序很关键——早先这条 `return true` 在 adminOnly 判定之前，陌生号因此能拿管理命令。
      if (deps.access.c2cMode === 'open' && !adminOnly) return true;
      deps.logger?.warn(
        `im-qqbot: 命令鉴权拒绝（未登记号）: sender=${senderTag} adminOnly=${adminOnly} mode=${deps.access.c2cMode}`,
      );
      return adminOnly ? DENIED_ADMIN : DENIED;
    }

    // 群内成员的命令权限派生自本机登记：没登记过的一条命令都不给（用户裁定 2026-11-25）
    if (policy.commandsBlocked) {
      deps.logger?.warn(
        `im-qqbot: 命令鉴权拒绝（群内成员无命令权限）: ${groupTag}`
        + `sender=${maskOpenid(policy.openid)}（未在本机 access.users / users.json 登记）`,
      );
      return DENIED_GROUP_MEMBER;
    }

    // 群友（guest）：只放自助只读命令，管理命令与接管命令一律不给
    if (policy.guestTier) {
      if (guestAllowed && !adminOnly) return true;
      deps.logger?.warn(
        `im-qqbot: 命令鉴权拒绝（群友档位）: ${groupTag}sender=${maskOpenid(policy.openid)} adminOnly=${adminOnly}`,
      );
      return DENIED_GUEST;
    }

    if (!adminOnly) return true;
    if (policy.adminCommands) return true;

    deps.logger?.warn(
      `im-qqbot: 命令鉴权拒绝（角色不足）: ${groupTag}sender=${maskOpenid(policy.openid)} role=${policy.role} adminOnly=true`,
    );
    return DENIED_ADMIN;
  };
}

/** 按钮点击的授权档位 */
export type InteractionTier =
  /** 会改动桌面会话/本机状态的按钮（接管、审批）：要求管理命令权限 */
  | 'admin'
  /** 只是回答「机器人问你的问题」：登记过的号即可 */
  | 'collaborate';

/**
 * 按钮点击（interaction）授权判定 —— 与文字命令同一份身份解析。
 *
 * 起因（独立复审提出）：回调与文字命令走了两套鉴权。`/attach` 文字命令
 * 拒绝 guest、要求管理权限，而 `/attach` 的按钮回调直接进接管流程、只校验目标项目；
 * 于是同一个身份「发命令被拒、点按钮却通过」。现在两条路径都从这里出结论。
 *
 * 比文字命令更严的一点：**未登记身份一律拒绝**（不管 `c2cMode`）。按钮上没有
 * 「先跟我打个招呼」的余地，拿不到身份就当作无权。
 */
export function authorizeInteraction(
  deps: CommandPolicyAuthDeps,
  caller: CallerIdentity,
  tier: InteractionTier,
): { ok: boolean; reason?: string } {
  const { policy, gated } = resolveCallerPolicy(deps, caller);
  const groupTag = gated ? `group=${maskOpenid(caller.groupOpenid ?? '')} ` : '';
  const senderTag = caller.senderId ? maskOpenid(caller.senderId) : '(missing)';

  if (!policy) {
    deps.logger?.warn(`im-qqbot: 按钮拒绝（未登记身份）: ${groupTag}sender=${senderTag} tier=${tier}`);
    return { ok: false, reason: 'unregistered' };
  }
  if (policy.commandsBlocked) {
    deps.logger?.warn(`im-qqbot: 按钮拒绝（成员未登记）: ${groupTag}sender=${maskOpenid(policy.openid)} tier=${tier}`);
    return { ok: false, reason: 'unregistered-member' };
  }
  if (tier === 'admin') {
    if (policy.adminCommands) return { ok: true };
    deps.logger?.warn(
      `im-qqbot: 按钮拒绝（角色不足）: ${groupTag}sender=${maskOpenid(policy.openid)} role=${policy.role} tier=admin`,
    );
    return { ok: false, reason: 'role' };
  }
  if (policy.guestTier) {
    deps.logger?.warn(`im-qqbot: 按钮拒绝（群友档位）: ${groupTag}sender=${maskOpenid(policy.openid)} tier=${tier}`);
    return { ok: false, reason: 'guest' };
  }
  return { ok: true };
}
