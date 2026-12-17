#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p wechat
cd wechat

arch="${1:-$(uname -m)}"
case "$arch" in
  x86_64|amd64) package=WeChatLinux_x86_64.deb ;;
  arm64|aarch64) package=WeChatLinux_arm64.deb ;;
  *) echo "Unsupported WeChat architecture: $arch" >&2; exit 1 ;;
esac

tmp="$(mktemp .wechat.XXXXXXXX)"
trap 'rm -f "$tmp"' EXIT
curl --fail --location --retry 5 --retry-all-errors --output "$tmp" \
  "https://dldir1v6.qq.com/weixin/Universal/Linux/$package"
mv "$tmp" "$package"
echo "Downloaded $package"
