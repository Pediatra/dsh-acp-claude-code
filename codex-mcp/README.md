# codex-mcp

Ponte MCP (stdio) entre o **Claude Code** e o **Codex CLI** (OpenAI), nos mesmos
moldes do `agy-mcp`: `codex_start` / `codex_send` / `codex_resume` /
`codex_wait` / `codex_status` / `codex_result` / `codex_cancel` / `codex_close`.

Sem chave de API: usa o login do Codex em `~/.codex/auth.json` (plano ChatGPT)
ou o `OPENAI_API_KEY` que já estiver configurado.

## Requisitos

- Node 20+ (o mesmo do `dsh-acp-mcp`).
- Binário do Codex **e** o `codex-code-mode-host`. O app **Codex Desktop** já
  traz os dois embutidos: `bin/install-codex.sh` copia de
  `/usr/lib/chatgpt/resources/` (dentro do distrobox `codex`) para
  `~/.local/share/codex-mcp/bin/`.
  Sem o `codex-code-mode-host` o Codex **conversa mas não executa ferramenta**
  (falha fechada); o `codex_start` devolve `code_mode_host: false` e um
  `warning` nesse caso.
- Login feito no app (`~/.codex/auth.json` existe).

```bash
cd /caminho/do/repo
./codex-mcp/bin/install-codex.sh          # extrai e mostra a versão
./codex-mcp/bin/install-codex.sh          # rode de novo após atualizar o app
```

> É um build alpha embutido no app (hoje `codex-cli 0.174.0-alpha.17`). Se o
> caminho mudar numa atualização, o script avisa — não há download automático.

## Registrar

```bash
cd /caminho/do/projeto

claude mcp add codex --scope local \
  -e CODEX_WORKSPACE=/caminho/do/projeto \
  -- /var/home/USER/.local/share/dsh-acp-mcp/node/bin/node \
     /var/home/USER/.local/share/codex-mcp/server.mjs

claude mcp get codex   # Connected
```

No Desktop: sessão nova ou `/mcp reconnect codex`.

## Tools

| Tool | O que faz |
|---|---|
| `codex_start(prompt, cwd?, model?, effort?, sandbox?, profile?, verify_command?, wait?, wait_seconds?)` | abre uma sessão e volta com `session_id` + `thread_id` |
| `codex_start_many(tasks[])` | N sessões em paralelo numa chamada (máx. 12) |
| `codex_resume(thread_id, prompt, ...)` | retoma um thread por UUID (sobrevive a restart) |
| `codex_send(session_id, message, model?, effort?, sandbox?, wait?, wait_seconds?)` | follow-up; muda model/effort/sandbox no **próximo** turno |
| `codex_wait(session_id, wait_seconds?)` | bloqueia até o turno terminar (default 10 min, máx. 6h) |
| `codex_wait_all(session_ids[], wait_seconds?, full?)` | espera todas em paralelo |
| `codex_status(session_id, wait_seconds?)` | compacto: estado, última tool, usage, preview |
| `codex_result(session_id, max_chars?)` | output acumulado (default 20k) |
| `codex_verify(session_id, command, retries?, ...)` | roda teste, devolve exit code e reenvia o erro |
| `codex_cancel(session_id)` | interrompe o turno, devolve parcial; o thread segue resumível |
| `codex_close(session_id)` | esquece a sessão (não apaga o thread) |
| `codex_list()` | sessões vivas neste processo |
| `codex_threads(limit?)` | threads persistidos em `~/.codex/sessions` |

Além das tools, o binário `bin/codex-wait` espera **fora do turno** (ver abaixo).

## Arquitetura (diferente do agy)

`codex exec` é **um processo por turno**. Então "sessão viva" aqui é o
`thread_id` + o processo em voo. Consequências:

- `codex_send` abre um processo novo com `codex exec resume <thread_id>`; o
  contexto vem do thread, não de um processo longo.
- `codex_cancel` mata o processo; o thread permanece e pode ser retomado.
- Não há TTL de processo ocioso: nada fica rodando entre turnos.
- O bridge espera o processo morrer antes de liberar o status — o Codex segura
  um lock do thread-store enquanto está vivo, e soltar cedo faz o próximo turno
  falhar com `already has an active writer`.

## Espera fora do turno (`codex-wait`)

Igual ao `dsh-wait`/`agy-wait`: bloqueia num processo separado, sem segurar o
turno do Claude, observando os arquivos de estado (fs.watch, sem polling).

```bash
codex-wait <thread_id> [mais ids] [--timeout S] [--max-output N]
```

- Sai quando todos os ids estão `idle`/`closed` (ou quando o timeout estoura,
  com exit 2).
- Imprime JSON com `output` de cada thread; usa `CODEX_STATE_DIR` se você mudou
  o diretório de estado.
- Rode com Bash `run_in_background`: o Claude Code avisa quando terminar e o
  chat fica livre enquanto isso.

```bash
# no Claude Code, fora do turno:
codex-wait 01a25891-aa33-7442-8b98-4db3e08079be --timeout 3600
```

## Execução no host (paridade com o dsh)

O Claude Code roda dentro do distrobox `claude`, que não tem podman nem o python
do projeto. O `dsh-acp` resolve isso executando via `host-spawn` com um filtro
de caminhos. O `codex-mcp` faz o mesmo automaticamente:

- detecta container (`/run/.containerenv`) + `host-spawn` presente → **o codex
  roda no host**;
- cada turno materializa um `policy.json` (`~/.local/state/codex-mcp/policy/`)
  e o spawn passa por `host-spawn-policy.mjs`, que recusa comando citando
  `forbidden_paths` e recusa mounts (`-v/--volume/--mount`) fora de
  `cwd + writable_dirs`, igual ao wrapper do `dsh-acp`;
- nesse modo o sandbox do próprio codex vai desligado
  (`danger-full-access` + `approval_policy="never"`), porque o landlock
  bloqueia o `host-spawn`; **a cerca passa a ser o filtro de caminhos**, não o
  kernel.

Se `<cwd>/.venv/bin` existir, entra no PATH do turno. Desligar tudo isso:
`CODEX_HOST_SPAWN=""` no env do MCP.

O filtro (policy/host-spawn-policy.mjs) roda no **lançamento** do codex, no
ponto do host-spawn. Teste de campo: `podman run --privileged` passou sem
recusa e sem nada em `denials.jsonl`, porque os comandos internos são
executados pelo próprio codex — o texto do comando nunca aparece nos argv do
host-spawn.

Conclusão: **não existe filtro por comando** com esse desenho. O que o
wrapper ainda garante é só a linha de lançamento (cwd, binário, env). O
`forbidden_paths` continua valendo como instrução de prompt, e o freio real é
não rodar dois agentes no mesmo worktree.

Para contenção real de escrita seria preciso um executor separado (um serviço
que recebe jobs e roda só comandos allowlistados); ver MELHORIAS no fim.

## Sandbox e efusão

- `sandbox: "read-only"` (default) ou `"workspace-write"`. Vai por
  `-c sandbox_mode="…"`, então vale também no `resume` (que não aceita
  `--sandbox`).
- Com `workspace-write`, `profile.writable_dirs` vira
  `sandbox_workspace_write.writable_roots`.
- `profile.forbidden_paths` entra no prompt como proibição explícita: o sandbox
  do Codex não tem lista de bloqueio por caminho. Para confinamento real, rode a
  ponte sob `bwrap` como o `agy-mcp` faz.
- `model`/`effort` só são passados quando pedidos; sem eles o Codex herda
  `~/.codex/config.toml` (hoje `gpt-6.2-sol`, effort `high`).

## Cota

Consome o **plano ChatGPT** do `~/.codex/auth.json` — a mesma cota do app Codex.
Para isolar, use `OPENAI_API_KEY` (cobrança por token) em vez do login.
