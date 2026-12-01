#!/usr/bin/env node
/**
 * push.js — DSH 侧的「主动推送」命令行入口（markdown + 可选「跳到会话」按钮）
 *
 * 为什么需要它：定时任务（Windows 任务计划程序）不在 DSH 进程里，拿不到插件的发送
 * 能力。所以这里直接用插件自己的凭据发一条主动消息，并带上「跳到对应会话」按钮，
 * 点按钮由正在运行的插件把 QQ 切到那条会话。
 *
 * 实现要点：
 *   - 复用插件自己的依赖 `@tencent-connect/qqbot-nodejs` 的 `QQBot.send()`
 *     （只发 HTTP，不起 websocket，不会和正在运行的插件抢连接）；
 *   - 凭据从 profile 的 cordis.patch.yml 里 im-qqbot 那一段读，**不落第二份密钥**；
 *   - 目标 openid 从 ~/.dsh-qqbot/users.json 的 role=admin 取（可用 --target 覆盖）；
 *   - 按钮 button_data 用 `{"t":"attach","s":"<sessionId>"}`：点了由**正在运行的插件**
 *     处理（bootstrap 的 interaction 分发器 → attach-channel），把 QQ 切到那条会话。
 *
 * 用法：
 *   node tools/push.js --text "正文" [--button-label 跳到会话] [--attach-session session-xxx]
 *   node tools/push.js --text-file report.txt --attach-session session-xxx
 *   node tools/push.js --text-file - < report.txt          # 从 stdin 读
 *   node tools/push.js --text "增量卡" --cmd-button "纳入=纳入 42 x.md"   # 指令按钮，可重复
 *   node tools/push.js --text "试一下" --dry                # 只打印将要发的报文，不发
 *
 * 两种按钮：
 *   --attach-session  回调按钮：插件把 QQ 切到那条会话
 *   --cmd-button      指令按钮：点一下等于用户发出 "按钮名=" 后面那段文字
 *
 * 退出码：0 已发送 / 2 dry-run 通过 / 1 失败（原因打到 stderr）
 */
import { readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QQBot, MsgType } from '@tencent-connect/qqbot-nodejs';

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PROFILE_PATCH = join(homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
const USERS_JSON = join(homedir(), '.dsh-qqbot', 'users.json');

/**
 * 同步写：Windows 上 stdout/stderr 是管道时，`process.stdout.write` 是异步的；
 * 而 `process.exit()` 在 Node 24 + undici 有存活连接时会让 libuv 撞断言
 * （`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，退出码 0xC0000409）。
 * 定时任务里那会显示成红色失败。所以：输出一律同步写，退出码只设 `process.exitCode`，
 * 让事件循环自己排空（undici 的 keep-alive 连接数秒内释放）。
 */
function writeOut(msg) {
  writeSync(1, msg);
}

function writeErr(msg) {
  writeSync(2, msg);
}

/** 提前终止用的信号（代替 process.exit，见上面的说明） */
class ExitSignal extends Error {
  constructor(code) {
    super('exit');
    this.code = code;
  }
}

function fail(msg) {
  throw new ExitSignal(code1(msg));
}

/** 失败时统一走这里：先打印原因，再返回退出码 */
function code1(msg) {
  writeErr(`[push] ${msg}\n`);
  return 1;
}

function parseArgs(argv) {
  const out = { dry: false, quiet: false, cmdButtons: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) fail(`参数 ${a} 缺少取值`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--text': out.text = next(); break;
      case '--text-file': out.textFile = next(); break;
      case '--button-label': out.buttonLabel = next(); break;
      case '--attach-session': out.attachSession = next(); break;
      // 指令按钮（可重复）：点一下等于用户把「命令」这段文字发出来
      case '--cmd-button': out.cmdButtons.push(next()); break;
      case '--target': out.target = next(); break;
      case '--dry': out.dry = true; break;
      case '--quiet': out.quiet = true; break;
      case '-h':
      case '--help': out.help = true; break;
      default: fail(`未知参数 ${a}`);
    }
  }
  return out;
}

/** 从 profile 的 patch 里读 im-qqbot 的 appId/appSecret（唯一权威，避免密钥副本） */
function readCreds() {
  const envId = process.env.DSH_QQBOT_APP_ID;
  const envSecret = process.env.DSH_QQBOT_APP_SECRET;
  if (envId && envSecret) return { appId: envId, appSecret: envSecret, from: 'env' };

  let yml;
  try {
    yml = readFileSync(PROFILE_PATCH, 'utf8');
  } catch (err) {
    fail(`读不到 profile 配置 ${PROFILE_PATCH}: ${err.message}`);
  }
  // 只在 `- id: im-qqbot` 这一段里找，别的插件也可能有 appId 字段
  const block = yml.split(/^- id: /m).find((b) => b.startsWith('im-qqbot'));
  if (!block) fail(`${PROFILE_PATCH} 里没有 im-qqbot 段`);
  const appId = /appId:\s*"?([A-Za-z0-9]+)"?/.exec(block)?.[1];
  const appSecret = /appSecret:\s*"?([A-Za-z0-9_-]+)"?/.exec(block)?.[1];
  if (!appId || !appSecret) fail('im-qqbot 段里缺 appId 或 appSecret');
  return { appId, appSecret, from: PROFILE_PATCH };
}

/** 默认推给 users.json 里 role=admin 的私聊对象 */
function readAdminTarget() {
  let data;
  try {
    data = JSON.parse(readFileSync(USERS_JSON, 'utf8'));
  } catch (err) {
    fail(`读不到 ${USERS_JSON}: ${err.message}`);
  }
  const admins = Object.entries(data.users ?? {})
    .filter(([, v]) => v && v.role === 'admin')
    .map(([openid]) => openid);
  if (admins.length === 0) fail(`${USERS_JSON} 里没有 role=admin 的用户`);
  return { scope: 'c2c', targetId: admins[0] };
}

function resolveTarget(arg) {
  if (!arg) return readAdminTarget();
  const m = /^(c2c|group):(.+)$/.exec(arg);
  if (!m) return { scope: 'c2c', targetId: arg };
  return { scope: m[1], targetId: m[2] };
}

/**
 * 回调按钮（action.type=1）：点一下由**正在运行的插件**处理 button_data。
 * 用于「打开对应会话」——插件把 QQ 切到指定 session。
 *
 * 平台约束（2026-11-29 实测）：buttons 里不能带 group_id，否则整张键盘被拒。
 */
function attachButton(label, sessionId) {
  return {
    id: 'attach-1',
    render_data: { label, visited_label: '已切换', style: 1 },
    action: {
      type: 1,
      permission: { type: 2 },
      click_limit: 1,
      data: JSON.stringify({ t: 'attach', s: sessionId }),
    },
  };
}

/**
 * 指令按钮（action.type=2）：点一下等于用户把 `data` 这段文字发出来。
 *
 * 实测跑通的 payload：permission.type=2（所有人可点）、enter=true、
 * at_bot_show_channel_list=false、render_data.style=4。
 */
function commandButton(id, label, data) {
  return {
    id,
    render_data: { label: label.slice(0, 40), visited_label: label.slice(0, 40), style: 4 },
    action: {
      type: 2,
      // 必须 type 2（所有人可点）；type 0 是指定用户，两个名单都空 = 谁都不能点，
      // QQ 客户端会弹「无权限操作」且不发互动事件（2026-12-01 实测定位）。
      permission: { type: 2 },
      click_limit: 1,
      data,
      enter: true,
      at_bot_show_channel_list: false,
    },
  };
}

/** 组装键盘：指令按钮各占一行（对齐网关 per_row=1），跳转按钮单独一行 */
function buildKeyboard(args) {
  const rows = [];
  (args.cmdButtons ?? []).forEach((spec, i) => {
    const eq = spec.indexOf('=');
    if (eq <= 0) fail(`--cmd-button 要写成 "按钮名=命令文本"：${spec}`);
    rows.push({ buttons: [commandButton(`cmd-${i}`, spec.slice(0, eq), spec.slice(eq + 1))] });
  });
  if (args.attachSession) {
    rows.push({ buttons: [attachButton(args.buttonLabel ?? '打开对应会话', args.attachSession)] });
  }
  if (rows.length === 0) return undefined;
  if (rows.length > 5) fail(`QQ 键盘最多 5 行，现在要 ${rows.length} 行（指令按钮 ${args.cmdButtons.length} + 跳转 1）`);
  return { content: { rows } };
}

function mask(id) {
  if (!id || id.length < 12) return '***';
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

function readText(args) {
  if (args.text !== undefined) return args.text;
  if (args.textFile !== undefined) {
    if (args.textFile === '-') return readFileSync(0, 'utf8');
    return readFileSync(args.textFile, 'utf8');
  }
  fail('必须给 --text 或 --text-file');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    writeOut('用法见文件头注释；最小用法：node tools/push.js --text "正文"\n');
    return 0;
  }
  const text = readText(args).replace(/\r\n/g, '\n').trim();
  if (!text) fail('正文为空，不发');

  const target = resolveTarget(args.target);
  const keyboard = buildKeyboard(args);

  const { appId, appSecret, from } = readCreds();
  if (!args.quiet) {
    const btn = keyboard
      ? `指令按钮 ${args.cmdButtons.length} 个${args.attachSession ? ' + 跳转按钮 1 个' : ''}`
      : '无';
    writeOut(
      `[push] appid=${appId} (from ${from})  target=${target.scope}:${mask(target.targetId)}  `
      + `chars=${text.length}  button=${btn}\n`,
    );
  }

  if (args.dry) {
    writeOut('[push] --dry：以下报文未发送\n');
    writeOut(JSON.stringify({
      scope: target.scope,
      targetId: mask(target.targetId),
      msg_type: MsgType.MARKDOWN,
      markdown: { content: text },
      keyboard,
    }, null, 2) + '\n');
    return 2;
  }

  const bot = new QQBot({
    appId,
    appSecret,
    markdownSupport: true,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await bot.send({
    target,
    msgType: MsgType.MARKDOWN,
    markdown: { content: text },
    ...(keyboard ? { keyboard } : {}),
  });
  if (!args.quiet) writeOut('[push] 已发送\n');
  return 0;
}

main()
  .catch((err) => (
    err instanceof ExitSignal
      ? err.code
      : code1(`${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`)
  ))
  .then((code) => {
    // 不用 process.exit：见 writeOut 上方说明
    process.exitCode = code;
  });

// 只做语法自检用：确保 PKG_ROOT 被引用（打包路径变化时便于排查）
void PKG_ROOT;
