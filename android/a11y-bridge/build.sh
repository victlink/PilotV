#!/usr/bin/env bash
# 手动构建 PilotV A11y Bridge APK（无需 Gradle）。
# 依赖：.run/android-toolchain 下的 JDK21 + SDK platform-34/build-tools-34。
# 用法：从仓库根目录 bash android/a11y-bridge/build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TC="$ROOT/.run/android-toolchain"
JDKDIR="$(ls -d "$TC"/jdk/jdk-* | head -1)"
BT="$TC/sdk/build-tools/34.0.0"
AJAR="$TC/sdk/platforms/android-34/android.jar"
SRC="$ROOT/android/a11y-bridge/src/main"
OUT="$ROOT/android/a11y-bridge/build"
WORK="$OUT/work"

export JAVA_HOME="$JDKDIR"
export PATH="$JAVA_HOME/bin:$BT:$PATH"

echo "== JDK: $($JAVA_HOME/bin/java -version 2>&1 | head -1)"
rm -rf "$OUT" && mkdir -p "$WORK/flat" "$WORK/classes" "$WORK/dex"

# 1) 编译资源（xml / drawable）
"$BT/aapt2.exe" compile --dir "$SRC/res" -o "$WORK/flat/resources.zip"

# 2) 链接资源和 manifest，生成 baseline APK + R.java
mkdir -p "$WORK/gen"
"$BT/aapt2.exe" link \
  -o "$WORK/baseline.apk" \
  -I "$AJAR" \
  --manifest "$SRC/AndroidManifest.xml" \
  --java "$WORK/gen" \
  --min-sdk-version 24 --target-sdk-version 34 \
  "$WORK/flat/resources.zip"

# 3) javac 编译源码 + R.java
# javac 是 Windows 程序，必须喂 Windows 风格路径（cygpath 转换），否则
# Git Bash 的 /c/... 会被它当相对路径拒掉。
wpath() { cygpath -w "$1"; }
: > "$WORK/sources.txt"
while IFS= read -r f; do echo "$(wpath "$f")" >> "$WORK/sources.txt"; done < <(
  find "$SRC/java" -name '*.java'; find "$WORK/gen" -name '*.java'
)
"$JAVA_HOME/bin/javac" -source 17 -target 17 \
  -cp "$(wpath "$AJAR")" -d "$(wpath "$WORK/classes")" @"$(wpath "$WORK/sources.txt")"

# 4) dx/dex：class → classes.dex（同样用 Windows 路径）
mapfile -t CLASSFILES < <(find "$WORK/classes" -name '*.class' | while read -r f; do wpath "$f"; done)
"$BT/d8.bat" --lib "$(wpath "$AJAR")" --output "$(wpath "$WORK/dex")" "${CLASSFILES[@]}"

# 5) 把 classes.dex 塞进 baseline APK（Git Bash 无 zip，用 JDK 的 jar 更新 zip 条目）
cp "$WORK/baseline.apk" "$WORK/unsigned.apk"
( cd "$WORK/dex" && "$JAVA_HOME/bin/jar.exe" uf "$(wpath "$WORK/unsigned.apk")" classes.dex )

# 6) zipalign 对齐
"$BT/zipalign.exe" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

# 7) debug 签名（生成一次性 keystore）
KS="$WORK/debug.jks"
if [ ! -f "$KS" ]; then
  "$JAVA_HOME/bin/keytool" -genkeypair -v -keystore "$KS" \
    -storepass pilotvdebug -keypass pilotvdebug \
    -alias pilotv -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=PilotV A11y Bridge, OU=PilotV, O=PilotV, L=NA, ST=NA, C=US" >/dev/null 2>&1
fi
"$BT/apksigner.bat" sign --ks "$KS" --ks-pass pass:pilotvdebug \
  --key-pass pass:pilotvdebug --out "$OUT/pilotv-a11y-bridge.apk" "$WORK/aligned.apk"

echo "== APK: $OUT/pilotv-a11y-bridge.apk"
ls -lh "$OUT/pilotv-a11y-bridge.apk"
"$BT/apksigner.bat" verify --print-certs "$OUT/pilotv-a11y-bridge.apk" | head -8
