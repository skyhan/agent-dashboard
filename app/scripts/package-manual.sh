#!/bin/bash
# 仅使用已安装的本地工具；所有构建和打包产物留在 app/release。
set -euo pipefail
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec node "$SCRIPT_DIR/package-manual.mjs" "$@"
