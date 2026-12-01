/**
 * 插件数据目录 — 单一事实源
 *
 * workspace / media / 模型偏好等子路径统一从 PLUGIN_HOME 派生，
 * 避免各模块各自 `resolve(homedir(), '.dsh-qqbot', ...)` 造成漂移。
 */
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 插件数据根目录（区别于宿主的 ~/.dsh） */
export const PLUGIN_HOME = resolve(homedir(), '.dsh-qqbot');

/**
 * 插件源码仓根目录（`lib/shared` 或 `src/shared` 的上一级）。
 *
 * profile 以 `link:` / 目录联结安装时，`import.meta.url` 已被真机解析成仓库真实路径，
 * 所以这里拿到的就是仓库真实路径（例如 `D:\work\dsh-qqbot`），而不是 profile 里的影子目录。
 */
export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * agent 工作目录：显式配置优先（空串视为未配置），缺省 PLUGIN_HOME/workspace。
 *
 * session 创建、路径白名单（send-file 工具与交付物投递）共用此解析，
 * 保证「agent 在哪写文件」与「白名单允许哪个目录」不漂移。
 */
export function resolveAgentCwd(cwdConfig: string | undefined): string {
  return cwdConfig || resolve(PLUGIN_HOME, 'workspace');
}

/**
 * 群会话工作区根目录：显式配置优先，缺省 `<插件仓库>/workspace`。
 *
 * 为什么不跟 c2c 一样落在 `~/.dsh-qqbot/workspace`：那在 C 盘，群里随手存点东西就会
 * 把系统盘塞满；群会话本来就属于「这个机器人项目」的产物，放在仓库里更好找也更好清。
 */
export function resolveGroupWorkspaceRoot(rootConfig?: string): string {
  return rootConfig ? resolve(rootConfig) : resolve(PLUGIN_ROOT, 'workspace');
}

/** 目录名里不能出现的字符（Windows 口径最严，统一按它来） */
const ILLEGAL_DIR_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;

/**
 * 单个群的目录名：`<群名或 group>-<群 openid 前 8 位>`。
 *
 * 带上 openid 前缀是为了让同名群（都叫「测试群」）不会挤进同一个目录；
 * 群名只是给人看的，openid 才是唯一标识。
 */
export function groupWorkspaceDirName(groupOpenid: string, label?: string): string {
  const raw = (label ?? '').trim();
  const name = raw
    .replace(ILLEGAL_DIR_CHARS, '_')
    .replace(/\s+/g, '_')
    .replace(/^[._]+/, '')
    // Windows 会静默吃掉结尾的点和空格，留着会让「算出来的路径」与磁盘上不一致
    .replace(/[._]+$/, '')
    .slice(0, 40);
  const idPart = (groupOpenid || '').slice(0, 8).toUpperCase();
  const suffix = idPart || 'nogid';
  return name ? `${name}-${suffix}` : `group-${suffix}`;
}

/** 单个群的工作目录（只算路径，不建目录） */
export function groupWorkspaceDir(rootConfig: string | undefined, groupOpenid: string, label?: string): string {
  return resolve(resolveGroupWorkspaceRoot(rootConfig), groupWorkspaceDirName(groupOpenid, label));
}
