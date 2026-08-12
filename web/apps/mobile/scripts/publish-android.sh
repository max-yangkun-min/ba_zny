#!/usr/bin/env bash
#
# 把构建好的 APK 发布到 data/mobile-releases/，供 GET /api/mobile/release 对外提供。
#
# 构建（版本号必须与发布号一致，否则 App.getInfo() 报旧版、升级提示会一直重复）：
#   cd web/apps/mobile/android
#   ./gradlew assembleRelease -PbladeVersionName=1.0.1 -PbladeVersionCode=2
#
# 发布：
#   ./scripts/publish-android.sh 1.0.1 [APK 路径]
#
# 部署时把 data/mobile-releases/ 同步到服务器上服务进程工作目录下的同名路径
# （官方镜像里是 /app/data/mobile-releases）。该目录不入库。
set -euo pipefail

VERSION="${1:?用法: $0 <版本号> [APK 路径]}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APK="${2:-$SCRIPT_DIR/../android/app/build/outputs/apk/release/app-release.apk}"

if [ ! -f "$APK" ]; then
  echo "找不到安装包：$APK" >&2
  exit 1
fi

# 校验 APK 内的版本号与发布号一致。构建时忘了传 -PbladeVersionName 是最容易犯的错，
# 装到手机上表现为「升级提示永远关不掉」，而且很难联想到根因。
AAPT2="$(ls "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/build-tools/*/aapt2 2>/dev/null | sort -V | tail -1 || true)"
if [ -n "$AAPT2" ]; then
  APK_VERSION="$("$AAPT2" dump badging "$APK" 2>/dev/null \
    | sed -n "s/.*versionName='\([^']*\)'.*/\1/p" | head -1)"
  if [ -n "$APK_VERSION" ] && [ "$APK_VERSION" != "$VERSION" ]; then
    echo "安装包内的版本是 $APK_VERSION，与发布号 $VERSION 不一致。" >&2
    echo "请用 -PbladeVersionName=$VERSION 重新构建。" >&2
    exit 1
  fi
else
  echo "警告：找不到 aapt2，跳过版本一致性校验" >&2
fi

REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
RELEASE_DIR="$REPO_ROOT/data/mobile-releases"
FILE="blade-ai-$VERSION.apk"

mkdir -p "$RELEASE_DIR"
cp "$APK" "$RELEASE_DIR/$FILE"
SHA="$(shasum -a 256 "$RELEASE_DIR/$FILE" | awk '{print $1}')"

# ios.min_version 用于低版本拦截；没有 iOS 发布时保持 1.0.0 即可
cat > "$RELEASE_DIR/release.json" <<JSON
{
  "android": {
    "version": "$VERSION",
    "file": "$FILE",
    "sha256": "$SHA"
  },
  "ios": {
    "min_version": "1.0.0"
  }
}
JSON

echo "已发布 $FILE"
echo "sha256: $SHA"
echo "发布目录：$RELEASE_DIR"
