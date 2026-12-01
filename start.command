#!/bin/sh
# くみかえ を起動します（Mac: このファイルをダブルクリック）
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js が見つかりません。https://nodejs.org/ から LTS 版をインストールしてください。"
  read -r _
  exit 1
fi
node server.mjs "$@"
