#!/usr/bin/env bash
set -euo pipefail
TASK_IDE_ROOT="$(cd "$(dirname "$0")" && pwd)"
TASK_NODE_VERSION=v22.23.2
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22?0:1)'; then
  exec node "$TASK_IDE_ROOT/scripts/portable-start.mjs" "$@"
fi
case "$(uname -s)" in Darwin) TASK_NODE_OS=darwin;; Linux) TASK_NODE_OS=linux;; *) exit 1;; esac
case "$(uname -m)" in arm64|aarch64) TASK_NODE_ARCH=arm64;; x86_64) TASK_NODE_ARCH=x64;; *) exit 1;; esac
TASK_NODE_NAME="node-$TASK_NODE_VERSION-$TASK_NODE_OS-$TASK_NODE_ARCH"
TASK_RUNTIME="$TASK_IDE_ROOT/.portable/runtime"
if [[ ! -x "$TASK_RUNTIME/$TASK_NODE_NAME/bin/node" ]]; then
  mkdir -p "$TASK_RUNTIME"
  TASK_DOWNLOAD="$(mktemp -d "$TASK_RUNTIME/.download.XXXXXX")"
  trap 'rm -rf "$TASK_DOWNLOAD"' EXIT
  curl -fLSs --retry 3 "https://nodejs.org/dist/$TASK_NODE_VERSION/SHASUMS256.txt" -o "$TASK_DOWNLOAD/checksums"
  curl -fLSs --retry 3 "https://nodejs.org/dist/$TASK_NODE_VERSION/$TASK_NODE_NAME.tar.gz" -o "$TASK_DOWNLOAD/$TASK_NODE_NAME.tar.gz"
  TASK_EXPECTED="$(awk -v name="$TASK_NODE_NAME.tar.gz" '$2==name {print $1}' "$TASK_DOWNLOAD/checksums")"
  if command -v sha256sum >/dev/null 2>&1; then TASK_ACTUAL="$(sha256sum "$TASK_DOWNLOAD/$TASK_NODE_NAME.tar.gz" | awk '{print $1}')"; else TASK_ACTUAL="$(shasum -a 256 "$TASK_DOWNLOAD/$TASK_NODE_NAME.tar.gz" | awk '{print $1}')"; fi
  [[ -n "$TASK_EXPECTED" && "$TASK_EXPECTED" == "$TASK_ACTUAL" ]] || { echo 'Node checksum mismatch' >&2; exit 1; }
  tar -xzf "$TASK_DOWNLOAD/$TASK_NODE_NAME.tar.gz" -C "$TASK_RUNTIME"
fi
export PATH="$TASK_RUNTIME/$TASK_NODE_NAME/bin:$PATH"
exec node "$TASK_IDE_ROOT/scripts/portable-start.mjs" "$@"
