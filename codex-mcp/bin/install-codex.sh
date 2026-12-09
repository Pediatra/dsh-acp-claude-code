#!/usr/bin/env bash
# Extrai o binário do Codex que vem embutido no app Codex Desktop.
#
# O app roda num distrobox ('codex' por padrão) e traz um codex-cli estático em
# /usr/lib/chatgpt/resources/codex. Este script copia esse binário para
# ~/.local/share/codex-mcp/bin/codex, de onde a ponte o usa.
#
# Rode de novo depois de atualizar o app: é um build alpha e o caminho muda.
set -euo pipefail

DEST="${CODEX_MCP_BIN_DIR:-$HOME/.local/share/codex-mcp/bin}"
CONTAINER="${CODEX_CONTAINER:-codex}"
SRC="${CODEX_APP_BINARY:-/usr/lib/chatgpt/resources/codex}"

mkdir -p "$DEST"

tmp="$(mktemp -p /tmp codex-extract.XXXXXX)"
trap 'rm -f "$tmp"' EXIT

if command -v distrobox >/dev/null 2>&1; then
  echo "extraindo $SRC do container '$CONTAINER'…"
  distrobox enter "$CONTAINER" -- bash -lc "cp '$SRC' '$tmp' && chmod +x '$tmp'"
elif command -v codex >/dev/null 2>&1; then
  echo "distrobox ausente; usando o codex do PATH ($(command -v codex))"
  cp "$(command -v codex)" "$tmp"
else
  echo "erro: não achei distrobox nem um codex no PATH" >&2
  exit 1
fi

install -m 0755 "$tmp" "$DEST/codex"
echo "instalado em $DEST/codex"
"$DEST/codex" --version
