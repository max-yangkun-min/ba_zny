#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v java >/dev/null 2>&1; then
  echo "未找到 Java，请先安装 JDK 21（Capacitor 7 的 Android 库要求 source release 21）。" >&2
  exit 1
fi
java_major="$(java -version 2>&1 | awk -F'"' 'NR==1{print $2}' | cut -d. -f1)"
if [ "${java_major:-0}" -lt 21 ]; then
  echo "当前 JDK 主版本为 ${java_major}，需要 21 或更高。" >&2
  exit 1
fi

cd "$script_dir/android"
./gradlew assembleDevDebug
apk="$script_dir/android/app/build/outputs/apk/dev/debug/app-dev-debug.apk"
echo "APK: $apk"
