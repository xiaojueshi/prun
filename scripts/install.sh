#!/usr/bin/env bash
# prun 一键安装脚本（macOS / Linux）
# 支持多镜像源自动回退、零 GitHub API 限流发现与 SHA-256 完整性校验。
#
# 可选环境变量：
#   PRUN_VERSION        指定安装版本 tag（例如 v0.1.0），默认 latest
#   PRUN_INSTALL_DIR    安装目录，默认 $HOME/.local/bin
#   PRUN_UPDATE_MIRROR  自定义镜像前缀（逗号分隔），例如 https://ghfast.top
#   PRUN_UPDATE_DIRECT  设为 1 强制仅走 GitHub 官方直连

set -euo pipefail

REPO="${PRUN_REPO:-xiaojueshi/prun}"
INSTALL_DIR="${PRUN_INSTALL_DIR:-$HOME/.local/bin}"
REQUESTED_VERSION="${PRUN_VERSION:-latest}"

detect_target() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *)
      echo "错误：暂不支持当前操作系统：$os" >&2
      exit 1
      ;;
  esac

  case "$arch" in
    x86_64|amd64)  arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *)
      echo "错误：暂不支持当前 CPU 架构：$arch" >&2
      exit 1
      ;;
  esac

  echo "${os}-${arch}"
}

build_mirrors() {
  if [[ "${PRUN_UPDATE_DIRECT:-0}" == "1" || "${PRUN_UPDATE_DIRECT:-}" == "true" ]]; then
    echo "direct"
    return
  fi
  if [[ -n "${PRUN_UPDATE_MIRROR:-}" ]]; then
    IFS=',' read -r -a custom <<< "$PRUN_UPDATE_MIRROR"
    for m in "${custom[@]}"; do
      m="${m%/}"
      [[ -n "$m" ]] && echo "$m"
    done
    echo "direct"
    return
  fi
  printf '%s\n' \
    "https://ghfast.top" \
    "https://gh-proxy.com" \
    "https://mirror.ghproxy.com" \
    "direct"
}

mirror_url() {
  local raw="$1"
  local mirror="$2"
  if [[ "$mirror" == "direct" ]]; then
    echo "$raw"
  elif [[ "$mirror" == *"{url}"* ]]; then
    echo "${mirror//\{url\}/$raw}"
  else
    echo "${mirror%/}/${raw}"
  fi
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    echo "错误：系统缺少 sha256sum 或 shasum，无法校验安装包完整性" >&2
    exit 1
  fi
}

TARGET="$(detect_target)"
ASSET="prun-${TARGET}.tar.gz"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/prun-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

if [[ "$REQUESTED_VERSION" == "latest" ]]; then
  SUMS_RAW_URL="https://github.com/${REPO}/releases/latest/download/SHA256SUMS.txt"
  ASSET_RAW_URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
else
  TAG="$REQUESTED_VERSION"
  [[ "$TAG" != v* ]] && TAG="v${TAG}"
  SUMS_RAW_URL="https://github.com/${REPO}/releases/download/${TAG}/SHA256SUMS.txt"
  ASSET_RAW_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET}"
fi

MIRRORS=()
while IFS= read -r line; do
  [[ -n "$line" ]] && MIRRORS+=("$line")
done < <(build_mirrors)

EXPECTED_SHA=""
WORKING_MIRROR=""

echo "正在获取 prun (${TARGET}, ${REQUESTED_VERSION}) 校验清单…"
for m in "${MIRRORS[@]}"; do
  url="$(mirror_url "$SUMS_RAW_URL" "$m")"
  if curl -fsSL --connect-timeout 8 --max-time 20 "$url" -o "$TMP_DIR/SHA256SUMS.txt" 2>/dev/null; then
    sha="$(awk -v file="$ASSET" '$2 == file || $2 == "*"file {print tolower($1); exit}' "$TMP_DIR/SHA256SUMS.txt" || true)"
    if [[ "$sha" =~ ^[a-f0-9]{64}$ ]]; then
      EXPECTED_SHA="$sha"
      WORKING_MIRROR="$m"
      break
    fi
  fi
done

if [[ -z "$EXPECTED_SHA" ]]; then
  echo "错误：无法从任何镜像源获取 ${ASSET} 的 SHA256SUMS.txt，请检查网络或尝试 PRUN_UPDATE_DIRECT=1" >&2
  exit 1
fi

# 优先使用刚成功拉取清单的镜像，再回退到其余镜像。
DOWNLOAD_MIRRORS=("$WORKING_MIRROR")
for m in "${MIRRORS[@]}"; do
  [[ "$m" != "$WORKING_MIRROR" ]] && DOWNLOAD_MIRRORS+=("$m")
done

DOWNLOADED=0
for m in "${DOWNLOAD_MIRRORS[@]}"; do
  url="$(mirror_url "$ASSET_RAW_URL" "$m")"
  echo "正在通过 ${m} 下载 ${ASSET}…"
  if curl -fsSL --connect-timeout 10 --max-time 180 "$url" -o "$TMP_DIR/$ASSET"; then
    actual_sha="$(sha256_file "$TMP_DIR/$ASSET")"
    if [[ "$actual_sha" == "$EXPECTED_SHA" ]]; then
      DOWNLOADED=1
      break
    else
      echo "警告：来自 ${m} 的安装包 SHA-256 不匹配，切换下一个镜像重试…" >&2
      rm -f "$TMP_DIR/$ASSET"
    fi
  fi
done

if [[ "$DOWNLOADED" -ne 1 ]]; then
  echo "错误：下载或校验 ${ASSET} 失败" >&2
  exit 1
fi

echo "SHA-256 校验通过（${EXPECTED_SHA:0:12}…），正在安装到 ${INSTALL_DIR}/prun…"
mkdir -p "$TMP_DIR/extract" "$INSTALL_DIR"
tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR/extract"
chmod 755 "$TMP_DIR/extract/prun"

STAGED="${INSTALL_DIR}/.prun.install.$$.tmp"
cp "$TMP_DIR/extract/prun" "$STAGED"
chmod 755 "$STAGED"
mv -f "$STAGED" "${INSTALL_DIR}/prun"

INSTALLED_VER="$("${INSTALL_DIR}/prun" --version 2>/dev/null || echo 'prun')"
echo "安装成功：${INSTALLED_VER} -> ${INSTALL_DIR}/prun"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo ""
    echo "提示：${INSTALL_DIR} 尚未加入 PATH，请将以下内容添加到 ~/.zshrc 或 ~/.bashrc："
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
