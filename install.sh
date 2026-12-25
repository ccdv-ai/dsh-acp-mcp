#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js >=18 is required to install dsh-acp-mcp." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Node.js >=18 is required to install dsh-acp-mcp (found v$NODE_MAJOR)." >&2
  exit 1
fi

HAS_SERVER_ARG=0
for arg in "$@"; do
  if [ "$arg" = "--server" ]; then
    HAS_SERVER_ARG=1
    break
  fi
done

if [ -z "${MCP_SERVER_JS:-}" ] && [ "$HAS_SERVER_ARG" -eq 0 ]; then
  exec node "$SCRIPT_DIR/scripts/update-mcp-config.mjs" --server "$SCRIPT_DIR/server.mjs" "$@"
fi
exec node "$SCRIPT_DIR/scripts/update-mcp-config.mjs" "$@"
