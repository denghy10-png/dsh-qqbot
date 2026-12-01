/**
 * QQ 问答的文本渲染与按钮键盘构建（纯函数，便于单测）。
 *
 * 逐题渲染：一次只渲染一个问题（多题时由状态机逐题推进）。
 *
 * 按钮布局口径：
 *   - **选项按钮只放序号，一行排满（最多 5 个/行）**；选项全文与说明放卡片正文的
 *     编号列表里。两轮口径演进：起初放全文 → 2026-11-29 实测客户端会按宽度省略成
 *     「…」，改为只放序号；序号很短，再按用户要求「尽量放在一行」排满 5 个。
 *   - 末尾固定一行动作按钮：**跳过本题 / 取消**（本身够短，不受截断影响）；
 *   - **不设「自定义」按钮**：直接回文字＝不同意选项＝自定义答案，点按钮再等一句
 *     提示只是多一次点击（用户 2026-11-29 裁定：「既然直接回复就相当于自定义了，
 *     那可以省一个按钮」）。正文引导语里写明这条，不需要按钮表达。
 *     历史卡片上的「自定义」按钮仍可被点击，`question-channel` 保留该分支兼容。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { UserQuestion } from './question-channel.ts';
import { BUTTONS_PER_ROW, encodeButtonData, MAX_KEYBOARD_OPTIONS, optionButtonLabel, type QuestionAction } from './button-utils.ts';

type Rows = InlineKeyboard['content']['rows'];

/** 动作按钮显示文案（不含 custom：直接回文字就是自定义答案，见文件头） */
const ACTION_LABELS: Record<Exclude<QuestionAction, 'custom'>, string> = {
  skip: '跳过本题',
  cancel: '取消',
};

const ACTIONS: Exclude<QuestionAction, 'custom'>[] = ['skip', 'cancel'];

/**
 * 指令型按钮（`action.type: 2`）点了之后平台把 `data` 当用户消息发出来。
 * 这些令牌由 QuestionChannel.tryAnswer 识别，不会进到模型上下文。
 * `custom` 已无按钮产生，保留仅为兼容历史卡片（旧消息里的按钮仍可点）。
 */
export const CMD_TOKENS: Record<QuestionAction, string> = {
  custom: '#custom',
  skip: '#skip',
  cancel: '#cancel',
};

function actionKeyboardRows(question: UserQuestion): Rows {
  return [
    {
      buttons: ACTIONS.map((a) => ({
        id: `q-${question.id}-act-${a}`,
        render_data: {
          label: ACTION_LABELS[a],
          visited_label: ACTION_LABELS[a],
          // 动作按钮用不同底色与选项区分（style 1=灰 2=蓝）
          style: a === 'cancel' ? 1 : 2,
        },
        action: {
          type: 1,
          permission: { type: 2 },
          click_limit: 2,
          data: encodeButtonData({ t: 'question', q: question.id, a }),
        },
      })),
    },
  ];
}

/**
 * 为问题构建内联键盘；无选项且非多选时返回 undefined。
 *
 * button_data 编码：选项 `{"t":"question","q":<问题id>,"i":<下标>}`，
 * 动作 `{"t":"question","q":<问题id>,"a":"custom|skip|cancel"}`，由分发器解码。
 * `q` 关联「当前正在问的题」：逐题推进时旧题按钮在新题发出后被点击，
 * 其 q 不等于当前题 id，可被识别并忽略。
 */
export function buildKeyboard(question: UserQuestion): InlineKeyboard | undefined {
  const opts = question.options ?? [];
  const multi = question.multiSelect === true;
  if (opts.length === 0 && !multi) return undefined;

  const rows: Rows = [];
  // 多选不能用单选按钮表达（点一个就 settle），只给动作按钮，选项靠文字回复编号
  if (!multi) {
    // 一行排满 5 个；平台最多 5 行，留一行给动作按钮，超出部分只出现在正文编号里
    const shown = opts.slice(0, MAX_KEYBOARD_OPTIONS);
    for (let i = 0; i < shown.length; i += BUTTONS_PER_ROW) {
      rows.push({
        buttons: shown.slice(i, i + BUTTONS_PER_ROW).map((_o, offset) => {
          const idx = i + offset;
          return {
            id: `q-${question.id}-opt-${idx}`,
            render_data: {
              // 只放序号：客户端会按按钮宽度省略显示，选项全文已在上方正文里
              label: optionButtonLabel(idx),
              visited_label: `✓ ${optionButtonLabel(idx)}`,
              style: 1,
            },
            action: {
              type: 1,
              permission: { type: 2 },
              click_limit: 1,
              data: encodeButtonData({ t: 'question', q: question.id, i: idx }),
            },
            // 不要加 group_id：c2c `/v2/users/{openid}/messages` 会整张键盘报
            // 「rows.buttons.group_id 无效」，卡片连带按钮全发不出去（2026-11-29 实测）。
            // 单选互斥由状态机保证：advance() 后当前题 id 变了，旧题按钮的 q 对不上就被忽略。
          };
        }),
      });
    }
  }

  rows.push(...actionKeyboardRows(question));
  return { content: { rows } };
}

/** 指令型按钮的形状（permission 必须 type 2，见下方 commandButton 注释） */
type CommandButton = InlineKeyboard['content']['rows'][number]['buttons'][number];

function commandButton(id: string, label: string, data: string): CommandButton {
  return {
    id,
    render_data: { label, visited_label: label, style: 4 },
    action: {
      type: 2,
      // 必须是 type 2（所有人可点）。type 0 是「指定用户可点」，必须配非空的
      // specify_user_ids；两个名单都空时没人能点，QQ 客户端直接在卡片上弹
      // 「无权限操作」，连互动事件都不会发到服务端（2026-12-01 实测定位）。
      permission: { type: 2 },
      click_limit: 1,
      data,
      enter: true,
      at_bot_show_channel_list: false,
    },
  } as unknown as CommandButton;
}

/**
 * 指令型键盘（备用方案）：按钮用 `action.type: 2`，点一下等于把 `data` 发出来。
 *
 * 为什么需要它：回调型（type 1）会被 c2c 接口拒绝时（如平台未开互动能力），
 * 整张键盘直接打回。而早期实现用的就是指令型，在这个 bot 上是实测能用的。
 * 选项 `data` 就用选项序号（"1"/"2"），点一下等于用户发来 "1" —— 与「直接发编号」
 * 完全同一条作答路径；动作按钮用 `#skip/#cancel` 令牌（自定义不设按钮）。
 */
export function buildCommandKeyboard(question: UserQuestion): InlineKeyboard | undefined {
  const opts = question.options ?? [];
  const multi = question.multiSelect === true;
  if (opts.length === 0 && !multi) return undefined;

  const rows: Rows = [];
  if (!multi) {
    // 与回调型同一布局：一行排满 5 个序号，最多 4 行选项（第 5 行留给动作按钮）
    const shown = opts.slice(0, MAX_KEYBOARD_OPTIONS);
    for (let i = 0; i < shown.length; i += BUTTONS_PER_ROW) {
      rows.push({
        buttons: shown
          .slice(i, i + BUTTONS_PER_ROW)
          .map((_o, offset) => commandButton(`cmdo-${i + offset}`, optionButtonLabel(i + offset), String(i + offset + 1))),
      });
    }
  }
  rows.push({
    buttons: ACTIONS.map((a) => commandButton(`cmda-${a}`, ACTION_LABELS[a], CMD_TOKENS[a])),
  });
  return { content: { rows } };
}

/** 把单个问题渲染成 QQ 文本 */
export function formatQuestion(
  question: UserQuestion,
  requireMentionHint: boolean,
  withButtons: boolean,
): string {
  const lines: string[] = [];
  if (question.header) lines.push(`**${question.header}**`);

  const opts = question.options ?? [];
  const multi = question.multiSelect === true;

  // 问题行：多选标记前置，用户第一眼就知道作答方式
  lines.push(multi ? `${question.question}（可多选）` : question.question);

  // 选项列表：这里是选项全文的唯一载体（按钮只有序号），label + description 都保留
  opts.forEach((o, i) => {
    lines.push(`${i + 1}. ${o.label}${o.description ? ` · ${o.description}` : ''}`);
  });

  // 底部引导：用引用块（>）与正文区分；mention 放在「回复」动作后（点按钮无需 @）
  lines.push('');
  const mention = requireMentionHint ? '（需 @机器人）' : '';
  // 键盘最多 5 行、留一行给动作按钮：选项超过上限时，多出来的只能靠文字编号
  if (withButtons && !multi && opts.length > MAX_KEYBOARD_OPTIONS) {
    lines.push(`> ⚠️ 选项有 ${opts.length} 个，按钮只放了前 ${MAX_KEYBOARD_OPTIONS} 个，其余请直接回编号`);
  }
  if (withButtons && multi) {
    // 多选题没有选项按钮（点一个就 settle，表达不了多选），别写「点按钮作答」误导人
    lines.push(`> 💡 多选：回复编号（如 1,3）${mention}，或直接输入你的想法`);
    lines.push('> 「跳过本题」略过这题；「取消」停止这次工作');
  } else if (withButtons) {
    // 没有「自定义」按钮：直接发文字就是自定义答案，这里把这条说清即可
    lines.push(`> 👇 点序号按钮作答${mention}；不同意选项就直接发文字（＝自定义答案）`);
    lines.push('> 「跳过本题」略过这题；「取消」停止这次工作');
  } else if (multi) {
    lines.push(`> 💡 回复多个编号即可多选（如 1,3）${mention}，或直接输入你的想法`);
  } else {
    lines.push(`> 💡 回复编号选择${mention}，或直接输入你的想法`);
  }

  return lines.join('\n');
}
