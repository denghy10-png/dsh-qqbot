/**
 * 群策略解析（一群一议）
 *
 * 把两处来源合并成一份「生效群策略」：
 *   1. 全局默认（`requireMention` / `historyLimit`）
 *   2. `access.groups[群 openid]` 的显式声明（可逐项覆盖上者）
 *
 * 未声明的群**按旧行为**处理（不校验群内发言者、跟随全局开关），只留一条 info
 * 日志提示「这个群还没声明」——不悄悄改成白名单，避免升级后老群突然全哑。
 *
 * 中间件链、命令层、历史/附件缓冲共用这一个解析入口，保证「一处声明、处处一致」。
 */
import type { AccessControlConfig, GroupPolicyConfig, ImQQBotConfig } from '../config.ts';

/** 生效群策略（全局 + 群级覆盖合并后的结果） */
export interface EffectiveGroupPolicy {
  groupOpenid: string;
  /** 是否在 `access.groups` 里显式声明过 */
  declared: boolean;
  label: string;
  /** 是否校验群内发言者（只在声明过的群里可能为 true） */
  memberGate: boolean;
  /** 未登记成员 @bot 时的处理 */
  unregistered: GroupPolicyConfig['unregistered'];
  /** 是否要求 @bot 触发 */
  requireMention: boolean;
  /** 历史缓冲条数（同一数值也用做「被 @ 之前可取回多少条消息」的上限） */
  historyLimit: number;
  /** 群回复是否自动 @ 提问者 */
  mentionReplyInGroup: boolean;
  /** 群内成员策略（key = 群内 member_openid） */
  users: Record<string, GroupPolicyConfig['users'][string]>;
}

/** 群策略解析所需的最小配置投影（便于单测注入） */
export type GroupPolicyConfigSource = Pick<ImQQBotConfig, 'requireMention' | 'historyLimit' | 'access'> & {
  /** 不写视为开启（与 ConfigSchema 默认值一致），便于测试里省略 */
  mentionReplyInGroup?: boolean;
};

/** 取某群的显式声明（未声明 → undefined） */
export function groupAccessOf(
  access: AccessControlConfig | undefined,
  groupOpenid: string,
): GroupPolicyConfig | undefined {
  if (!access || !groupOpenid) return undefined;
  return access.groups?.[groupOpenid];
}

/** 合并全局默认与群级覆盖 */
export function resolveGroupPolicy(
  config: GroupPolicyConfigSource,
  groupOpenid: string,
): EffectiveGroupPolicy {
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
