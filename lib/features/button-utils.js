/**
 * 选项按钮的显示文案：**只有序号**，全文在卡片正文。
 *
 * 演进史（两轮用户口径）：
 *   - 2026-11-24「不能截断！选项要全文，不然我不知道你在说什么」→ 删掉了早先的
 *     10 字截断（SDK 类型无长度约束，截断没有依据）。
 *   - 2026-11-29 实测：**label 收全了也会被 QQ 客户端按宽度省略显示**（31 字与
 *     51 字的长选项在手机上都是省略号）→ 用户改口径：「卡片里写原文，按钮只保留序号」。
 *
 * 所以按钮只放 "1"/"2"/…，选项全文（label + description）由
 * `formatQuestion()` 的编号列表承载；点序号按钮等价于发来对应的编号。
 */
export function optionButtonLabel(index) {
    return String(index + 1);
}
/**
 * 选项按钮一行放几个：**一行放满**（默认 5）。
 *
 * 用户口径（2026-11-29）：「选项按钮尽量放在一行」——按钮上只剩序号，两个数字
 * 各占一行太浪费空间，短选项能一行排开就一行排开。
 */
export const BUTTONS_PER_ROW = 5;
/** QQ 键盘行数上限（平台限制，早期实现的 build_keyboard 里也是 5） */
export const MAX_KEYBOARD_ROWS = 5;
/** 键盘里最多能放几个选项按钮：留一行给「跳过本题 / 取消」 */
export const MAX_KEYBOARD_OPTIONS = BUTTONS_PER_ROW * (MAX_KEYBOARD_ROWS - 1);
/** 编码 button_data（JSON 字符串） */
export function encodeButtonData(data) {
    return JSON.stringify(data);
}
function isQuestionAction(value) {
    return value === 'custom' || value === 'skip' || value === 'cancel';
}
/** 解码 button_data；非法 JSON 或缺少合法 `t` 时返回 undefined */
export function decodeButtonData(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object')
            return undefined;
        if (parsed.t === 'question') {
            const q = parsed.q;
            if (typeof q !== 'string' || q.length === 0)
                return undefined;
            const a = parsed.a;
            if (isQuestionAction(a))
                return { t: 'question', q, a };
            const i = parsed.i;
            if (typeof i === 'number' && Number.isInteger(i) && i >= 0)
                return { t: 'question', q, i };
            return undefined;
        }
        if (parsed.t === 'approval')
            return parsed;
        if (parsed.t === 'attach') {
            const s = parsed.s;
            return typeof s === 'string' && s.length > 0 ? { t: 'attach', s } : undefined;
        }
    }
    catch {
        // fall through
    }
    return undefined;
}
//# sourceMappingURL=button-utils.js.map