/**
 * 提问通道诊断流水（`~/.dsh-qqbot/question-diag.log`）
 *
 * ## 为什么需要它
 *
 * 宿主（DSH）没有可读的运行日志文件，插件的 `logger.*` 只进桌面端控制台，
 * 事后翻不到。而「QQ 侧收不到提问卡片」这类问题恰恰只能事后判断：
 *
 *   - 通道挂上了吗（`userQuestions.ask` 有没有被包住）；
 *   - 请求路由到 QQ 了吗（`request.agent.id` 反查不到 QQ 绑定时会静默退回桌面弹卡）；
 *   - 卡片发出去了吗（带按钮发送被平台拒了，会降级成纯文本，也可能整条发送失败）。
 *
 * 三种情况在 QQ 侧的表现几乎一样（只有桌面端有卡片），靠猜无法区分。
 * 所以这里补一条**只追加**的诊断流水，一次提问写 1–3 行，问题定位到一步。
 *
 * ## 纪律
 *
 * - **永不抛异常**：诊断写不进去不能影响提问主流程。
 * - **只记标识，不记正文**：记 sessionId / 会话键 / 目标、选项数、发送结果，
 *   不写用户消息与问题正文。
 * - 单行 JSON，方便 `Select-String` / `jq`。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PLUGIN_HOME } from '../shared/dirs.ts';

/** 诊断文件路径（单测可覆盖） */
let _path: string | undefined;

export function questionDiagPath(): string {
  return _path ?? resolve(PLUGIN_HOME, 'question-diag.log');
}

/** 覆盖路径（单测用；传 undefined 恢复默认） */
export function configureQuestionDiag(filePath: string | undefined): void {
  _path = filePath;
}

/** 一条诊断事件的载荷（自由字段，只许放标识与结果） */
export type QuestionDiagPayload = Record<string, string | number | boolean | undefined>;

/**
 * 追加一行诊断。永不抛异常。
 *
 * @param stage - 阶段标记：`wire`（挂载）/ `route`（路由）/ `send`（投递）/ `answer`（作答）
 *   / `interaction`（收到按钮点击，含是否被采纳）
 * @param payload - 标识与结果字段（undefined 字段自动丢弃）
 */
export function appendQuestionDiag(stage: string, payload: QuestionDiagPayload): void {
  try {
    const file = questionDiagPath();
    const row: Record<string, unknown> = { t: new Date().toISOString(), stage };
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined) row[k] = v;
    }
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    /* 诊断失败绝不影响主流程 */
  }
}
