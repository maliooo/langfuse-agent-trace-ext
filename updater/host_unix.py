#!/usr/bin/env python3
"""
Chrome Native Messaging Host for Langfuse Agent Trace Viewer (macOS / Linux).
Strictly scoped to its own parent extension directory; preserves config.local.json and .git.
"""
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

EXT_DIR = Path(__file__).resolve().parent.parent
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
BRANCH_RE = re.compile(r"^[A-Za-z0-9_./-]+$")


def read_exact(stream, count):
    buf = bytearray()
    while len(buf) < count:
        chunk = stream.read(count - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def read_native_message():
    raw_len = read_exact(sys.stdin.buffer, 4)
    if raw_len is None:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len <= 0 or msg_len > 1048576:
        raise ValueError(f"Invalid message length: {msg_len}")
    payload = read_exact(sys.stdin.buffer, msg_len)
    if payload is None:
        return None
    return json.loads(payload.decode("utf-8"))


def send_native_message(obj):
    encoded = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def get_manifest_version():
    m_path = EXT_DIR / "manifest.json"
    if not m_path.exists():
        return ""
    try:
        return str(json.loads(m_path.read_text("utf-8")).get("version", ""))
    except Exception:
        return ""


def is_protected(rel_posix):
    low = rel_posix.lstrip("/").lower()
    if low == ".git" or low.startswith(".git/"):
        return True
    if low == "config.local.json" or low.endswith(".local.json"):
        return True
    if low == ".env" or low.startswith(".env."):
        return True
    if low == "updater/host_manifest.json" or (low.startswith("updater/") and low.endswith(".log")):
        return True
    return False


def update_via_git(branch):
    git_bin = shutil.which("git")
    if not git_bin or not (EXT_DIR / ".git").exists():
        return None
    env = {
        **os.environ,
        "GIT_TERMINAL_PROMPT": "0",
        "GCM_INTERACTIVE": "never",
        "GIT_SSH_COMMAND": "ssh -o BatchMode=yes -o ConnectTimeout=12",
    }
    try:
        fetch = subprocess.run([git_bin, "fetch", "origin", branch], cwd=EXT_DIR, env=env, capture_output=True, text=True, timeout=25)
        if fetch.returncode != 0:
            return None
        pull = subprocess.run([git_bin, "pull", "--ff-only", "origin", branch], cwd=EXT_DIR, env=env, capture_output=True, text=True, timeout=25)
        if pull.returncode != 0:
            reset = subprocess.run([git_bin, "reset", "--hard", f"origin/{branch}"], cwd=EXT_DIR, env=env, capture_output=True, text=True, timeout=15)
            if reset.returncode != 0:
                return None
        sha = subprocess.run([git_bin, "rev-parse", "HEAD"], cwd=EXT_DIR, env=env, capture_output=True, text=True, timeout=10).stdout.strip()
        msg = subprocess.run([git_bin, "log", "-1", "--format=%s"], cwd=EXT_DIR, env=env, capture_output=True, text=True, timeout=10).stdout.strip()
    except subprocess.TimeoutExpired:
        return None
    return {
        "method": "git",
        "sha": sha,
        "shortSha": sha[:7],
        "message": msg,
    }


def update_via_zip(repo, branch):
    url = f"https://github.com/{repo}/archive/refs/heads/{branch}.zip"
    with tempfile.TemporaryDirectory(prefix="lf-ext-upd-") as tmp:
        zip_path = Path(tmp) / "repo.zip"
        urllib.request.urlretrieve(url, zip_path)
        extract_dir = Path(tmp) / "extracted"
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(extract_dir)
        roots = [p for p in extract_dir.iterdir() if p.is_dir() and (p / "manifest.json").exists()]
        if not roots:
            raise RuntimeError("Downloaded ZIP does not contain manifest.json")
        src_root = roots[0]
        copied = 0
        for f in src_root.rglob("*"):
            if not f.is_file():
                continue
            rel = f.relative_to(src_root).as_posix()
            if is_protected(rel):
                continue
            dest = EXT_DIR / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, dest)
            copied += 1
        # Keep unix scripts executable
        for script in [EXT_DIR / "updater" / "host_unix.py", EXT_DIR / "install-updater.command"]:
            if script.exists():
                os.chmod(script, 0o755)
        return {
            "method": "zip",
            "sha": "",
            "shortSha": "",
            "copiedFiles": copied,
            "message": f"Synced {copied} files from GitHub ZIP ({repo}@{branch})",
        }


def main():
    if not (EXT_DIR / "manifest.json").exists():
        send_native_message({"ok": False, "error": f"manifest.json not found in {EXT_DIR}"})
        return
    req = read_native_message()
    if req is None:
        return

    action = str(req.get("action", ""))
    has_git = bool(shutil.which("git") and (EXT_DIR / ".git").exists())

    if action == "ping":
        send_native_message({
            "ok": True,
            "installed": True,
            "platform": sys.platform,
            "mode": "git" if has_git else "zip",
            "extDir": str(EXT_DIR),
            "currentVersion": get_manifest_version(),
        })
        return

    if action == "update":
        repo = str(req.get("githubRepo") or "maliooo/langfuse-agent-trace-ext")
        branch = str(req.get("branch") or "main")
        if not REPO_RE.match(repo):
            send_native_message({"ok": False, "error": f"Invalid githubRepo: {repo}"})
            return
        if not BRANCH_RE.match(branch) or ".." in branch:
            send_native_message({"ok": False, "error": f"Invalid branch: {branch}"})
            return
        prev_ver = get_manifest_version()
        res = update_via_git(branch)
        if res is None:
            res = update_via_zip(repo, branch)
        new_ver = get_manifest_version()
        send_native_message({
            "ok": True,
            "method": res["method"],
            "previousVersion": prev_ver,
            "newVersion": new_ver,
            "sha": res.get("sha", ""),
            "shortSha": res.get("shortSha", ""),
            "message": res.get("message", ""),
            "extDir": str(EXT_DIR),
        })
        return

    send_native_message({"ok": False, "error": f"Unknown action: {action}"})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        send_native_message({"ok": False, "error": str(exc)})
