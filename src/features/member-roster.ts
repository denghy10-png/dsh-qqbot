/**
 * 群成员名册：「见过就记」
 *
 * ## 为什么需要它
 *
 * 群成员 openid 只能在**本群**、**本 bot（appId）视角**下拿到——同一个人在不同群、
 * 不同 bot 下是不同的串，互相不能换算。而 QQ 开放平台没有「列出群成员」的接口
 * （`GET /v2/groups/{gid}/members` → code 11253 无权限），所以采集 openid 只有两条路：
 *
 * 1. **内建回执**：`access.groups[群].unregistered = receipt`，对方 @ 一次，机器人把
 *    「你在本群的 openid」回在群里（见 `transport/inbound.ts` 的 groupReceipt）；
 * 2. **名册（本模块）**：不 @ 机器人的群消息也会走到这一层，顺手记下
 *    「群成员 openid + 名字（QQ 给了才有）+ 首见/最近/次数」。
 *
 * ## 为什么不直接把日志里的 openid 解打码
 *
 * - 日志是纯文本、按天滚动、和一堆别的东西混写，**不是机器可读的名册**；
 * - 日志只有 id 没有名字，还得靠「这条回复是谁说的」反推；
 * - 名册是结构化 JSON，`/users` 直接读它给管理员列「见过但未登记」清单 + 整串 openid，
 *   管理员复制去 `/grant <整串> guest` 就收进本群，不用改配置、不用重启。
 *
 * 日志侧继续打码（排查够用，也不外泄）。名册只记 openid / 名字 / 时间 / 一句截断正文。
 *
 * ## 文件
 *
 * `~/.dsh-qqbot/seen-members.json`，原子写（临时文件 + rename），写前与磁盘合并，
 * 多进程/多次启动都不会互相覆盖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { PLUGIN_HOME } from '../shared/dirs.ts';
import { normalizeMentions } from '../shared/mention-detect.ts';
import type { Logger } from '../types.ts';

/**
 * 这条记录是怎么来的：
 *
 * - `sender` —— **对方自己说话**（入站事件的 `author.member_openid`），最可靠；
 * - `mention` —— 只是**被别人 @ 到**（消息的 `mentions` 列表里出现，开了
 *   「接收群内全部消息」权限后才可能有）。能佐证「这个 id 在这个群真实存在」，
 *   但不知道是谁，也不保证对方真的在群里活跃。
 */
export type SeenVia = 'sender' | 'mention';

/** 名册里的一个人 */
export interface SeenMember {
  /** 群内 member_openid（本群、本 bot 视角） */
  openid: string;
  /** 记录来源；说过话的一律记为 sender（说话的证据强于被 @） */
  via?: SeenVia;
  /** 机器人账号（平台 `author.bot` / mention 的 `bot` 标了才有）——用来区分「群友是人还是 bot」 */
  isBot?: boolean;
  /** 昵称（QQ 事件里带 `author.username` 才有） */
  name?: string;
  /** 第一次见到的时间（ISO） */
  firstSeen: string;
  /** 最近一次见到的时间（ISO） */
  lastSeen: string;
  /** 累计见到次数（自己说一句算 1 次；被人 @ 到一次也算 1 次，来源见 `via`） */
  count: number;
  /** 最近一句话的截断（便于管理员认出是谁，最长 MAX_TEXT） */
  lastText?: string;
}

/** 名册里的一个群 */
export interface SeenGroup {
  appId?: string;
  members: Record<string, SeenMember>;
}

export interface SeenRoster {
  version: 1;
  groups: Record<string, SeenGroup>;
}

/** 每个群最多记多少人（超出按 lastSeen 丢最旧） */
export const MAX_MEMBERS_PER_GROUP = 500;
/** lastText 截断长度 */
export const MAX_TEXT = 60;
/** 落盘去抖：群聊密集时合并写 */
export const WRITE_DEBOUNCE_MS = 2_000;

const EMPTY: SeenRoster = { version: 1, groups: {} };

let _path: string | undefined;
let _data: SeenRoster | null = null;
let _timer: NodeJS.Timeout | null = null;

/** 名册文件路径（默认 `~/.dsh-qqbot/seen-members.json`） */
export function memberRosterPath(): string {
  return _path ?? resolve(PLUGIN_HOME, 'seen-members.json');
}

/** 覆盖文件路径（单测用） */
export function configureMemberRoster(filePath: string | undefined): void {
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  _path = filePath;
  _data = null;
}

/** 清空内存态（单测隔离用；不删文件） */
export function resetMemberRoster(): void {
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  _data = null;
}

function readDisk(file: string): SeenRoster {
  try {
    if (!existsSync(file)) return { version: 1, groups: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SeenRoster>;
    const groups: Record<string, SeenGroup> = {};
    for (const [gid, g] of Object.entries(parsed?.groups ?? {})) {
      if (!gid || !g || typeof g !== 'object' || !g.members) continue;
      const members: Record<string, SeenMember> = {};
      for (const [openid, m] of Object.entries(g.members)) {
        if (!openid || !m || typeof m !== 'object') continue;
        members[openid] = {
          openid,
          ...(m.via === 'mention' ? { via: 'mention' as const } : {}),
          ...(m.isBot === true ? { isBot: true } : {}),
          name: typeof m.name === 'string' ? m.name : undefined,
          firstSeen: String(m.firstSeen ?? ''),
          lastSeen: String(m.lastSeen ?? ''),
          count: Number.isFinite(Number(m.count)) ? Number(m.count) : 1,
          lastText: typeof m.lastText === 'string' ? m.lastText : undefined,
        };
      }
      groups[gid] = { appId: typeof g.appId === 'string' ? g.appId : undefined, members };
    }
    return { version: 1, groups };
  } catch {
    return { version: 1, groups: {} };
  }
}

function load(): SeenRoster {
  if (_data) return _data;
  _data = readDisk(memberRosterPath());
  return _data;
}

/** 原子写 + 写前合并（磁盘上没有的条目补回来，同一个人取 lastSeen 较新的那条） */
function flush(): void {
  const file = memberRosterPath();
  const mine = _data ?? EMPTY;
  const disk = readDisk(file);
  const groups: Record<string, SeenGroup> = {};

  for (const [gid, g] of Object.entries(disk.groups)) {
    groups[gid] = { appId: g.appId, members: { ...g.members } };
  }
  for (const [gid, g] of Object.entries(mine.groups)) {
    const target = (groups[gid] ??= { appId: g.appId, members: {} });
    if (g.appId) target.appId = g.appId;
    for (const [openid, m] of Object.entries(g.members)) {
      const old = target.members[openid];
      if (old && old.lastSeen > m.lastSeen) continue;
      target.members[openid] = m;
    }
  }

  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, groups }, null, 2), 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* 临时文件可能没建出来 */
      }
      throw err;
    }
  } catch {
    /* 写入失败不影响消息流：内存里的名册仍然可用 */
  }
}

/** 立刻落盘（单测与退出前调用） */
export function flushMemberRoster(): void {
  if (_timer) {
    clearTimeout(_timer);
    _timer = null;
  }
  if (_data) flush();
}

function scheduleFlush(): void {
  if (_timer) return;
  _timer = setTimeout(() => {
    _timer = null;
    if (_data) flush();
  }, WRITE_DEBOUNCE_MS);
  // 不要因为名册把进程钉住
  (_timer as unknown as { unref?: () => void }).unref?.();
}

/**
 * 记一个人（同一个人重复出现只累加 count / 刷新 lastSeen）。
 *
 * @returns 记录后的条目
 */
export function recordSeenMember(
  appId: string,
  groupOpenid: string,
  memberOpenid: string,
  options: { name?: string; text?: string; at?: number; via?: SeenVia; isBot?: boolean } = {},
): SeenMember | undefined {
  if (!groupOpenid || !memberOpenid) return undefined;
  const data = load();
  const at = new Date(options.at ?? Date.now()).toISOString();
  const group = (data.groups[groupOpenid] ??= { appId, members: {} });
  if (appId) group.appId = appId;

  const prev = group.members[memberOpenid];
  const text = (options.text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  // 说话过的人永远记成 sender：被 @ 的证据弱于自己开口
  const via: SeenVia = prev?.via === 'sender' ? 'sender' : (options.via ?? 'sender');
  const isBot = options.isBot ?? prev?.isBot;
  const next: SeenMember = {
    openid: memberOpenid,
    via,
    ...(isBot ? { isBot: true } : {}),
    name: options.name?.trim() || prev?.name,
    firstSeen: prev?.firstSeen || at,
    lastSeen: at,
    count: (prev?.count ?? 0) + 1,
    lastText: text || prev?.lastText,
  };
  group.members[memberOpenid] = next;

  const openids = Object.keys(group.members);
  if (openids.length > MAX_MEMBERS_PER_GROUP) {
    // 丢 lastSeen 最旧的，直到回到上限
    const evict = openids
      .sort((a, b) => (group.members[a]!.lastSeen < group.members[b]!.lastSeen ? -1 : 1))
      .slice(0, openids.length - MAX_MEMBERS_PER_GROUP);
    for (const openid of evict) delete group.members[openid];
  }

  scheduleFlush();
  return next;
}

/** 某群见过的人（按最近出现倒序） */
export function listSeenMembers(appId: string, groupOpenid: string): SeenMember[] {
  const group = load().groups[groupOpenid];
  if (!group) return [];
  // appId 隔离：同一个群 openid 在不同 bot 下不是同一串，串了就别混用
  if (group.appId && appId && group.appId !== appId) return [];
  return Object.values(group.members).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));
}

/** 名册里以某前缀开头的成员（`/grant` 用：防止把 8 位前缀当整串登记） */
export function findSeenByPrefix(appId: string, groupOpenid: string, token: string): SeenMember[] {
  const needle = token.trim().toLowerCase();
  if (!needle) return [];
  return listSeenMembers(appId, groupOpenid).filter((m) => m.openid.toLowerCase().startsWith(needle));
}

/**
 * 中间件：每条群消息都记一次（挂在 `userPolicyMiddleware` **之前**，
 * 这样 `unregistered: drop` 丢掉的发言者也留痕，管理员才有机会用 `/grant` 收人）。
 *
 * 顺带记「被 @ 到的人」：开了「接收群内全部消息」权限后，平台会把消息的 `mentions`
 * 一起给过来，其中就包括**只被 @、还没说过话**的成员（QQ 指南 §三 步骤 3 来源 B）。
 * 这类记录标 `via: 'mention'`，与「自己开口」区分开 —— 它只能佐证 id 存在，
 * 最终仍以对方发言的 `senderId` 为准。
 */
export function memberRosterRecorder(appId: string, logger: Logger) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    const msg = ctx.message as unknown as {
      kind?: string;
      groupOpenid?: string;
      senderId?: string;
      senderName?: string;
      senderIsBot?: boolean;
      content?: string;
      timestamp?: string;
      mentions?: unknown;
    };
    if (msg.kind === 'group' && msg.groupOpenid && msg.senderId) {
      const at = Date.parse(msg.timestamp ?? '') || undefined;
      try {
        recordSeenMember(appId, msg.groupOpenid, msg.senderId, {
          name: msg.senderName,
          text: msg.content,
          at,
          isBot: msg.senderIsBot,
        });
        // 被 @ 到的第三方：空 openid / 自己 / 本 bot 自己跳过
        for (const m of normalizeMentions(msg.mentions)) {
          if (!m.openid || m.openid === msg.senderId || m.isYou) continue;
          recordSeenMember(appId, msg.groupOpenid, m.openid, {
            name: m.name,
            text: `（被 ${msg.senderName || msg.senderId.slice(0, 8)} @ 到，未听见过本人说话）`,
            at,
            via: 'mention',
            isBot: m.isBot,
          });
        }
      } catch (err) {
        logger.warn(`im-qqbot: 群成员名册记录失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await next();
  };
}
