"""push.py — 用 dsh-qqbot 的发送器（tools/push.js）往 QQ 推 markdown。

为什么中间还有这一层：调用方通常是一堆 python 定时任务，而真正的发送能力在
`tools/push.js`（复用 dsh-qqbot 插件同一套 SDK 与凭据）。
这一层只做「正文落临时文件 → 起 node → 带回退出码」，不复制任何凭据逻辑。

用法：

    import sys
    sys.path.insert(0, r"<仓库路径>\\tools")
    import push as dsh_push

    dsh_push.send("正文")                                   # 只发正文
    dsh_push.send("正文", attach_session="session-1a2b3c4d-…")   # 附「打开对应会话」按钮
    dsh_push.send("正文", buttons=[("纳入", "纳入 42 a.md"),     # 附指令按钮
                                   ("看全文", "全文 42 a.md")])
    dsh_push.send("正文", dry=True)                          # 只打印报文，不发

返回值与 push.js 一致：0 已发送 / 2 dry-run 通过 / 1 失败。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

NODE = Path(os.environ.get("DSH_NODE") or shutil.which("node") or "node")
PUSH_JS = Path(__file__).resolve().parent / "push.js"


def send(
    text: str,
    *,
    buttons: list[tuple[str, str]] | None = None,
    attach_session: str | None = None,
    button_label: str | None = None,
    target: str | None = None,
    dry: bool = False,
    node: Path = NODE,
    push_js: Path = PUSH_JS,
    timeout: int = 90,
) -> int:
    """推送一段 markdown。返回 exit code（0 已发 / 2 dry / 1 失败）。

    `buttons` 是「(按钮名, 点一下等于发出的文字)」，即指令按钮，
    对应推送脚本的 `--button "名=命令"` 形态。
    `attach_session` 会额外加一行「打开对应会话」的回调按钮。
    """
    if not text or not text.strip():
        return 1
    if not node.exists() or not push_js.exists():
        return 1

    fd, tmp = tempfile.mkstemp(prefix="dsh-push-", suffix=".md", text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        cmd = [str(node), str(push_js), "--text-file", tmp]
        for label, data in buttons or []:
            cmd += ["--cmd-button", f"{label}={data}"]
        if attach_session:
            cmd += ["--attach-session", attach_session]
        if button_label:
            cmd += ["--button-label", button_label]
        if target:
            cmd += ["--target", target]
        if dry:
            cmd.append("--dry")
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=timeout,
            )
        except (OSError, subprocess.TimeoutExpired):
            return 1
        # 发送器的输出交给调用方决定怎么记；这里不打印，避免 pythonw 下没有 stdout
        return proc.returncode
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
