#!/bin/sh
# kitport 安装脚本（macOS）：curl -fsSL https://kitport.kelvoid.com/install.sh | sh
# 用 POSIX sh 写（curl | sh 时不一定是 bash）。说明见 docs/install.md。
set -eu

KP_HOME="${KITPORT_HOME:-$HOME/.kitport}"
DOWNLOAD_BASE="${KITPORT_DOWNLOAD_BASE:-https://github.com/songzhekb/kitport/releases/latest/download}"
BUN_BASE="${KITPORT_BUN_BASE:-https://github.com/oven-sh/bun/releases/download}"
MODIFY_PATH=1
[ "${KITPORT_NO_MODIFY_PATH:-}" = "1" ] && MODIFY_PATH=0

BIN_DIR="$KP_HOME/bin"
LIB_DIR="$KP_HOME/lib"
RUNTIME_DIR="$KP_HOME/runtime"
BACKUP_DIR="$KP_HOME/backups"
MARK="# added by kitport"

fail() {
  printf '\n✗ %s\n' "$1" >&2
  printf '本机的 shell 配置没有被修改。处理好后重新运行安装命令即可。\n' >&2
  exit 1
}

need() { command -v "$1" >/dev/null 2>&1 || fail "缺少命令 $1，无法安装"; }
need curl
need unzip

TMP="$(mktemp -d 2>/dev/null || mktemp -d -t kitport)"
trap 'rm -rf "$TMP"' EXIT
# 只清理不退出的话，按 Ctrl+C 后脚本会接着往下执行
trap 'exit 130' INT
trap 'exit 143' TERM

fetch() { # fetch <url> <输出文件>
  curl -fsSL --retry 2 --connect-timeout 15 -o "$2" "$1" || fail "下载失败：$1"
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else fail "缺少 shasum / sha256sum，无法校验下载的文件"; fi
}

# check_hash <文件> <校验文件> <文件名>
check_hash() {
  expected="$(awk -v n="$3" '{ f=$2; sub(/^\*/, "", f); if (f == n) { print tolower($1); exit } }' "$2")"
  [ -n "$expected" ] || fail "校验文件里没有 $3，无法确认下载的文件是否完整"
  actual="$(sha256_of "$1")"
  [ "$actual" = "$expected" ] || fail "$3 校验失败：下载的文件不完整或被替换了（应为 $expected，实际 $actual）"
}

# json_field <文件> <字段>：只处理 release.json 这种一层的简单 JSON
json_field() {
  tr -d '\r\n' < "$1" | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

# 1. 系统和 CPU
os="${KITPORT_OS:-$(uname -s)}"
arch="${KITPORT_ARCH:-$(uname -m)}"
case "$os" in
  Darwin) bun_os=darwin ;;
  Linux) bun_os=linux ;;
  *) fail "这个安装脚本只支持 macOS（当前系统：$os）。Windows 请在 PowerShell 里运行：irm https://kitport.kelvoid.com/install.ps1 | iex" ;;
esac
case "$arch" in
  arm64 | aarch64) bun_zip="bun-$bun_os-aarch64.zip" ;;
  x86_64 | amd64) bun_zip="bun-$bun_os-x64-baseline.zip" ;;
  *) fail "不支持的 CPU 架构：$arch" ;;
esac

mkdir -p "$BIN_DIR" "$LIB_DIR" "$RUNTIME_DIR"

# 2. 发布信息
fetch "$DOWNLOAD_BASE/release.json" "$TMP/release.json"
version="$(json_field "$TMP/release.json" version)"
bun_version="$(json_field "$TMP/release.json" bun)"
[ -n "$version" ] && [ -n "$bun_version" ] || fail "发布信息缺少 version 或 bun：$DOWNLOAD_BASE/release.json"
printf '正在安装 kitport %s…\n' "$version"

# 3. Bun 运行时（已经是这个版本就跳过）
bun_bin="$RUNTIME_DIR/bun"
have_bun=""
[ -x "$bun_bin" ] && have_bun="$("$bun_bin" --version 2>/dev/null || true)"
if [ "$have_bun" = "$bun_version" ]; then
  printf '  ✓ 运行时 Bun %s（已有，跳过）\n' "$bun_version"
else
  printf '  正在下载运行时 Bun %s（约 40 MB）…\n' "$bun_version"
  fetch "$BUN_BASE/bun-v$bun_version/SHASUMS256.txt" "$TMP/bun-sums.txt"
  fetch "$BUN_BASE/bun-v$bun_version/$bun_zip" "$TMP/$bun_zip"
  check_hash "$TMP/$bun_zip" "$TMP/bun-sums.txt" "$bun_zip"
  unzip -q -o "$TMP/$bun_zip" -d "$TMP/bun" || fail "解压 $bun_zip 失败"
  found="$(find "$TMP/bun" -type f -name bun | head -n 1)"
  [ -n "$found" ] || fail "$bun_zip 里没有 bun"
  # 先复制到同目录的临时文件再改名，替换是原子的
  { cp "$found" "$bun_bin.tmp" && chmod +x "$bun_bin.tmp" && mv -f "$bun_bin.tmp" "$bun_bin"; } || fail "无法写入 $bun_bin"
  printf '  ✓ 运行时 Bun %s\n' "$bun_version"
fi

# 4. kp.js：校验通过后再替换
fetch "$DOWNLOAD_BASE/SHASUMS256.txt" "$TMP/kp-sums.txt"
fetch "$DOWNLOAD_BASE/kp.js" "$TMP/kp.js"
check_hash "$TMP/kp.js" "$TMP/kp-sums.txt" kp.js
{ cp "$TMP/kp.js" "$LIB_DIR/kp.js.tmp" && mv -f "$LIB_DIR/kp.js.tmp" "$LIB_DIR/kp.js"; } || fail "无法写入 $LIB_DIR/kp.js"
printf '  ✓ kp %s\n' "$version"

# 5. 启动脚本：只是「运行时 kp.js 参数」
cat > "$BIN_DIR/kp" <<'LAUNCHER'
#!/bin/sh
dir="$(cd "$(dirname "$0")/.." && pwd)"
exec "$dir/runtime/bun" --use-system-ca "$dir/lib/kp.js" "$@"
LAUNCHER
chmod +x "$BIN_DIR/kp"

# 6. 把 bin 加进 PATH：zsh 写 ~/.zshrc；装了 fish 时写 fish 的 conf.d
notes=""
backup_file() { # backup_file <文件>
  [ -f "$1" ] || return 0
  mkdir -p "$BACKUP_DIR"
  b="$BACKUP_DIR/$(basename "$1")-$(date +%Y%m%d-%H%M%S).bak"
  cp "$1" "$b"
  notes="$notes
  原 $(basename "$1") 已备份到 $b"
}
if [ "$MODIFY_PATH" = "1" ]; then
  zshrc="${ZDOTDIR:-$HOME}/.zshrc"
  # 不能只找 $MARK：kp apply 加的运行环境 PATH 也带这个标记
  if [ -f "$zshrc" ] && grep -F "$MARK" "$zshrc" 2>/dev/null | grep -F "\"$BIN_DIR:" >/dev/null; then
    notes="$notes
  ~/.zshrc 里已经有 kitport 的 PATH 设置"
  else
    backup_file "$zshrc"
    printf '\nexport PATH="%s:$PATH" %s\n' "$BIN_DIR" "$MARK" >> "$zshrc"
    notes="$notes
  已把 $BIN_DIR 加进 ~/.zshrc"
  fi
  if command -v fish >/dev/null 2>&1 || [ -d "$HOME/.config/fish" ]; then
    mkdir -p "$HOME/.config/fish/conf.d"
    printf 'fish_add_path -g "%s" %s\n' "$BIN_DIR" "$MARK" > "$HOME/.config/fish/conf.d/kitport.fish"
    notes="$notes
  已写入 ~/.config/fish/conf.d/kitport.fish"
  fi
fi

printf '\n✓ kitport %s 已安装到 %s%s\n' "$version" "$KP_HOME" "$notes"
if [ "$MODIFY_PATH" = "1" ]; then
  # curl | sh 在子进程里运行，改不了当前终端的 PATH
  printf '\n⚠ 请打开一个新的终端窗口，再运行 kp；或者在当前终端直接用：%s\n' "$BIN_DIR/kp"
else
  printf '  没有修改 PATH（KITPORT_NO_MODIFY_PATH=1），请用完整路径运行：%s\n' "$BIN_DIR/kp"
fi
printf '\n按团队清单安装：  kp apply <清单地址>\n检查是否一致：    kp check <清单地址>\n以后升级：        kp self-update\n\n还没有清单？参考示例写一份：https://github.com/songzhekb/kitport/blob/main/docs/manifest.md\n'
