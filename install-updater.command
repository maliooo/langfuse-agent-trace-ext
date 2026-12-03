#!/usr/bin/env bash
set -euo pipefail

EXT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_SCRIPT="$EXT_DIR/updater/host_unix.py"
HOST_NAME="com.langfuse_trace_ext.updater"

echo "============================================================"
echo "  Langfuse Agent Trace Viewer - One-Click Updater Installer"
echo "============================================================"
echo ""

chmod +x "$HOST_SCRIPT"

EXT_ID="$(python3 - "$EXT_DIR/manifest.json" <<'PY'
import base64, hashlib, json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
der = base64.b64decode(m["key"])
digest = hashlib.sha256(der).digest()[:16]
print("".join(chr(97 + (b >> 4)) + chr(97 + (b & 15)) for b in digest))
PY
)"

MANIFEST_JSON="$(cat <<JSON
{
  "name": "$HOST_NAME",
  "description": "Local GitHub one-click updater for Langfuse Agent Trace Viewer",
  "path": "$HOST_SCRIPT",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
JSON
)"

TARGETS=()
if [[ "$(uname -s)" == "Darwin" ]]; then
  TARGETS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  TARGETS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi

for dir in "${TARGETS[@]}"; do
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST_JSON" > "$dir/$HOST_NAME.json"
done

echo "[OK] Extension Dir : $EXT_DIR"
echo "[OK] Extension ID  : $EXT_ID"
echo "[OK] Installed Native Messaging host for Chrome / Edge / Chromium / Brave."
echo ""
echo "注册完成！现在回到 Chrome 插件点击「一键更新」即可自动拉取 GitHub 最新版并重载生效。"
