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
RESOURCES="${CODEX_APP_RESOURCES:-/usr/lib/chatgpt/resources}"
SRC="${CODEX_APP_BINARY:-$RESOURCES/codex}"
# O `codex` sozinho só conversa: sem o code-mode host ele falha fechado e não
# executa ferramenta nenhuma. Estes são os companheiros que o app instala.
HELPERS=("codex-code-mode-host")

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

for helper in "${HELPERS[@]}"; do
  helper_src="$RESOURCES/$helper"
  helper_tmp="$(mktemp -p /tmp "helper-$helper.XXXXXX")"
  if command -v distrobox >/dev/null 2>&1 && [ -n "${CONTAINER:-}" ]; then
    if distrobox enter "$CONTAINER" -- bash -lc "test -x '$helper_src' && cp '$helper_src' '$helper_tmp'" 2>/dev/null; then
      install -m 0755 "$helper_tmp" "$DEST/$helper"
      echo "instalado em $DEST/$helper"
    else
      echo "aviso: $helper_src não existe no container; siga sem ele" >&2
    fi
  fi
  rm -f "$helper_tmp"
done

"$DEST/codex" --version
