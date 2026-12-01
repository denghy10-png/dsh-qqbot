/**
 * QQ 审批的文本渲染与按钮键盘构建（纯函数，便于单测）。
 *
 * 单次审批：一次只渲染一个审批请求（每个会话同时只有一个 pending 审批）。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ApprovalRequest } from './approval-channel.ts';
import { encodeButtonData } from './button-utils.ts';

/** 把审批请求渲染成 QQ 文本（含被 gate 的命令回显） */
export function buildApprovalText(request: ApprovalRequest, command?: string): string {
  const lines: string[] = ['🔐 **执行审批**', ''];
  lines.push(`🔧 工具: ${request.toolName}`);
  if (command) {
    lines.push('');
    lines.push('```');
    lines.push(command);
    lines.push('```');
  }
  if (request.reason) {
    lines.push('');
    lines.push(`📝 ${request.reason}`);
  }
  lines.push('');
  lines.push('> 👇 点击下方按钮确认是否允许执行');
  return lines.join('\n');
}

/**
 * 构建审批键盘：两按钮（允许一次 / 拒绝），button_data 携带本审批的 nonce。
 *
 * dsh 审批协议 outcome 是闭合集合（allowed-once/rejected/cancelled/unavailable），
 * 无 allow-always，因此只提供两个按钮。
 *
 * ⚠️ **不要加 `group_id`**（2026-11-29 实测）：c2c 的 `/v2/users/{openid}/messages`
 * 接口直接拒绝整张键盘——`请求参数 rows.buttons.group_id 无效`，卡片连带按钮一起
 * 发不出去，只能降级纯文本。互斥/去重靠 `click_limit: 1` + nonce 校验即可，
 * 平台侧不需要分组。
 * nonce 与 pending 匹配，旧卡片/其它会话卡片点击不 settle（#94-3）。
 */
export function buildApprovalKeyboard(nonce: string): InlineKeyboard {
  const allow = {
    id: 'approval-allow',
    render_data: { label: '✅ 允许一次', visited_label: '✓ 已允许', style: 1 },
    action: {
      type: 1,
      permission: { type: 2 },
      click_limit: 1,
      data: encodeButtonData({ t: 'approval', d: 'allow', n: nonce }),
    },
  };
  const deny = {
    id: 'approval-deny',
    render_data: { label: '❌ 拒绝', visited_label: '✓ 已拒绝', style: 0 },
    action: {
      type: 1,
      permission: { type: 2 },
      click_limit: 1,
      data: encodeButtonData({ t: 'approval', d: 'deny', n: nonce }),
    },
  };
  return { content: { rows: [{ buttons: [allow, deny] }] } };
}
