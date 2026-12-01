import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import {
  PLUGIN_ROOT,
  groupWorkspaceDir,
  groupWorkspaceDirName,
  resolveGroupWorkspaceRoot,
} from './dirs.ts';

const GID = 'ABCD0000000000000000000000000000';

describe('resolveGroupWorkspaceRoot', () => {
  it('未配置时落在插件仓库内的 workspace/（不落 C 盘的 ~/.dsh-qqbot）', () => {
    const root = resolveGroupWorkspaceRoot();
    expect(root).toBe(join(PLUGIN_ROOT, 'workspace'));
    expect(root.startsWith(PLUGIN_ROOT)).toBe(true);
    expect(root).not.toContain('.dsh-qqbot');
  });

  it('显式配置优先，并归一化成绝对路径', () => {
    expect(resolveGroupWorkspaceRoot('E:/groups')).toBe(resolve('E:/groups'));
  });
});

describe('groupWorkspaceDirName', () => {
  it('没有群名时用 group + openid 前 8 位', () => {
    expect(groupWorkspaceDirName(GID)).toBe('group-ABCD0000');
    expect(groupWorkspaceDirName(GID, '   ')).toBe('group-ABCD0000');
  });

  it('有群名时带上名字，openid 前缀保证同名群不挤在一个目录', () => {
    expect(groupWorkspaceDirName(GID, '测试群')).toBe('测试群-ABCD0000');
    expect(groupWorkspaceDirName('1111111122222222', '测试群')).toBe('测试群-11111111');
  });

  it('路径非法字符被替换，空白折叠，超长截断', () => {
    expect(groupWorkspaceDirName(GID, 'a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j-ABCD0000');
    expect(groupWorkspaceDirName(GID, '内部  群')).toBe('内部_群-ABCD0000');
    expect(groupWorkspaceDirName(GID, 'x'.repeat(100))).toBe(`${'x'.repeat(40)}-ABCD0000`);
    // 以点开头的名字会被去掉前导点，避免生成隐藏目录
    expect(groupWorkspaceDirName(GID, '..hidden')).toBe('hidden-ABCD0000');
    // 结尾的点和空格会被 Windows 静默吃掉，必须自己先裁掉，否则算出来的路径与磁盘不一致
    expect(groupWorkspaceDirName(GID, '群名.')).toBe('群名-ABCD0000');
    expect(groupWorkspaceDirName(GID, 'a/b:c*d?.')).toBe('a_b_c_d-ABCD0000');
    expect(groupWorkspaceDirName(GID, '群名  ')).toBe('群名-ABCD0000');
    expect(groupWorkspaceDirName(GID, '...')).toBe('group-ABCD0000');
  });

  it('openid 为空也能给出可用目录名', () => {
    expect(groupWorkspaceDirName('', '内部群')).toBe('内部群-nogid');
  });
});

describe('groupWorkspaceDir', () => {
  it('根目录 + 群目录名', () => {
    expect(groupWorkspaceDir('E:/groups', GID, '测试群')).toBe(join(resolve('E:/groups'), '测试群-ABCD0000'));
  });

  it('不传根目录时用默认根', () => {
    expect(groupWorkspaceDir(undefined, GID)).toBe(join(PLUGIN_ROOT, 'workspace', 'group-ABCD0000'));
  });
});
