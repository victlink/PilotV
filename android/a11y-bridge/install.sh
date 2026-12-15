#!/usr/bin/env bash
# 安装 A11y Bridge 到已授权 ADB 设备，并打开无障碍设置页供手动开启。
# 用法：bash android/a11y-bridge/install.sh [device_id]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APK="$ROOT/android/a11y-bridge/build/pilotv-a11y-bridge.apk"
ADB="${PILOTV_ADB_BIN:-adb}"
DEV="${1:-}"
PREFIX=""
if [ -n "$DEV" ]; then PREFIX="-s $DEV"; fi

if [ ! -f "$APK" ]; then
  echo "APK 不存在，先运行 bash android/a11y-bridge/build.sh" >&2
  exit 1
fi

echo "== 已连接设备 =="
$ADB devices

echo "== 安装 APK（覆盖安装保留配置）=="
$ADB $PREFIX install -r "$APK"

echo "== 打开无障碍设置页（请手动开启 PilotV A11y Bridge）=="
$ADB $PREFIX shell am start -a android.settings.ACCESSIBILITY_SETTINGS

echo ""
echo "开启后自查："
echo "  $ADB $PREFIX shell cat /sdcard/Android/data/com.pilotv.a11ybridge/files/pilotv_a11y/status.json"
echo "  $ADB $PREFIX shell settings get secure enabled_accessibility_services"
