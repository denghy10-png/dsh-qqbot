/**
 * 斜杠命令注册中心
 *
 * 每个命令拆分为独立文件，此处仅编排。工厂函数注入依赖，统一导出命令列表。
 *
 * 命令按 category 分两类：
 *   - agent：底层 dsh agent 通用能力（new/compact/model/stop）
 *   - qqbot：插件自身特有（ping/version/status/help）
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { commandPolicyAuth } from './auth.ts';
import { newCommand, compactCommand } from './session.ts';
import { modelCommand } from './model.ts';
import { presetCommand } from './preset.ts';
import { statusCommand } from './status.ts';
import { helpCommand } from './help.ts';
import { pingCommand, versionCommand, stopCommand, meCommand } from './misc.ts';
import { usersCommand, grantCommand } from './policy.ts';
import { attachCommand } from './attach.ts';

/**
 * 需要管理员角色的命令。
 *
 * 判定在 buildCommandList 末尾统一施加（`commandPolicyAuth`），不散落在各命令里：
 * 新增命令只要把名字加进这个集合，权限行为就跟着走；忘记加只会「过宽」不会
 * 「过严」，且 member 侧仍然受 `/users` 可见性约束。
 *
 * `/attach` 与 `/users` 必须在这里（2026-12-01 补）：
 * - `/attach` 会把当前 QQ 对话接到本机某条 DSH 会话上，等于把桌面端的工作区
 *   交给对方；早先它只是「不给 guest」，`role: member` 和未登记号都拿得到。
 * - `/users` 会列出本机登记过的所有 QQ 号与策略。
 */
const ADMIN_ONLY_COMMANDS = new Set([
  'new',
  'reset',
  'clear',
  'compact',
  'model',
  'preset',
  'stop',
  'grant',
  'attach',
  'users',
]);

/**
 * 群友（guest）能用的自助只读命令白名单。
 *
 * 名字按 `CategorizedCommand.name` 的原始拼写写（`/bot-ping`、`/bot-help` 等），
 * 同时保留无前缀别名，避免 SDK 前缀解析差异把自助命令误挡。
 * 刻意**不含** `/attach`、`/users`、`/status`：`/attach` 会把当前 QQ 会话接到
 * 别人的 DSH 会话上、`/users` 会暴露本机所有 QQ 号与策略，两者都不能给群友。
 * 新增命令默认不在此表 → 群友拿不到（忘记加只会「过严」，不会「过宽」）。
 */
const GUEST_ALLOWED_COMMANDS = new Set([
  'bot-help', 'help',
  'bot-ping', 'ping',
  'bot-version', 'version',
  'bot-me', 'whoami',
]);

/**
 * 构建标准命令列表
 */
export function buildCommandList(deps: CommandDeps): CategorizedCommand[] {
  const commands: CategorizedCommand[] = [
    // 通用能力（底层 agent）
    newCommand(deps),
    compactCommand(deps),
    modelCommand(deps),
    presetCommand(deps),
    stopCommand(deps),
    // 会话接管（把当前 QQ 会话接到已有 dsh 会话上）
    attachCommand(deps),
    // QQBot 特有
    pingCommand(),
    versionCommand(deps),
    meCommand(deps),
    statusCommand(deps),
    // 权限管理（C2C 一号一议）
    usersCommand(deps),
    grantCommand(deps),
  ];

  // help 需要访问完整列表（含自身），通过闭包惰性引用
  commands.push(helpCommand(deps, () => commands));

  // 统一鉴权：把「谁能用哪些命令」收敛到一处（角色 + 命令档位）
  for (const command of commands) {
    const names = Array.isArray(command.name) ? command.name : [command.name];
    const adminOnly = names.some((n) => ADMIN_ONLY_COMMANDS.has(n));
    const guestAllowed = !adminOnly && names.some((n) => GUEST_ALLOWED_COMMANDS.has(n));
    command.authorized = commandPolicyAuth(
      { access: deps.config.access, userPolicies: deps.manager.userPolicies, logger: deps.logger },
      adminOnly,
      guestAllowed,
    );
  }

  return commands;
}
