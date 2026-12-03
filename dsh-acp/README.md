# dsh-acp-mcp

Ponte MCP entre Claude Code e o **DeepSeek Harness** oficial, usando o ACP
(`dsh --profile acp`) — sem HTTP, sem cookie, sem token.

## Tools

| Tool | O que faz |
|---|---|
| `deepseek_start(prompt, cwd?, mode?, reasoning_effort?, profile?, verify_command?, wait?, wait_seconds?)` | cria **uma** sessão e volta em ~3s com `session_id` (`status: running`) |
| `deepseek_start_many(tasks[])` | cria **N sessões em paralelo** numa chamada (máx. 12), cada task pode ter `profile`, e devolve os `session_ids` |
| `deepseek_resume(dsh_session_id, prompt, cwd?, reasoning_effort?, ...)` | reata a uma sessão persistida por UUID após restart/crash e manda um prompt; sem `reasoning_effort` ela mantém o effort que tinha |
| `deepseek_send(session_id, message, effort?, wait?, wait_seconds?)` | dispara follow-up e volta; com `effort` troca o raciocínio **antes** do turno; retorna `busy` se o turno anterior ainda roda |
| `deepseek_effort(session_id, effort)` | troca o `reasoning_effort` (`off\|low\|high\|max`) entre turnos, sem mandar prompt; recusa com o turno em voo |
| `deepseek_wait(session_id, wait_seconds?)` | **bloqueia até uma sessão terminar** (default 1h, máx. 6h) e devolve o resultado |
| `deepseek_wait_all(session_ids[], wait_seconds?, full?)` | espera **todas** em paralelo; compacto por padrão (`full=true` traz o texto) |
| `deepseek_status(session_id, wait_seconds?)` | **compacto**: estado, tempo, última tool, usage e preview de ~400 chars (inclusive parcial) |
| `deepseek_result(session_id, max_chars?)` | puxa o output acumulado **uma vez** (default 20k chars), inclusive parcial durante o turno ou após erro |
| `deepseek_cancel(session_id, wait_seconds?)` | interrompe o turno em voo (mesmo com a espera estourada) e devolve o output parcial; default aguarda 30s |
| `deepseek_verify(session_id, command, retries?, ...)` | roda um teste no `cwd`, devolve o exit code e reenvia o erro ao agente |
| `deepseek_close(session_id)` | encerra o processo e esquece a sessão; devolve o output parcial e libera RAM |
| `deepseek_list()` | lista as sessões vivas **deste processo** |
| `deepseek_sessions(cwd?, limit?)` | lista as sessões persistidas no disco (sobrevivem ao restart) |

## Custo no Claude

- O trabalho do DeepSeek (ler arquivos, rodar tools, pensar) **não** entra no contexto do Claude.
- `deepseek_status` é compacto: enquanto roda não devolve output; ao terminar, só ~400 chars de preview.
- `deepseek_result` puxa o texto completo **uma vez**.
- Fluxo normal: `deepseek_start` (rápido, devolve `session_id`) + `deepseek_wait` (bloqueia). A partir de 8s o Claude Code põe a espera em background e notifica o Claude no fim — sem polling nem vigia.
- Vários agentes: `deepseek_start_many` + `deepseek_wait_all`. **Nunca intercale** `start`/`wait` — esperar o A antes de iniciar o B serializa tudo.
- Chamada interrompida **não** cancela o turno do DeepSeek: recupere com `deepseek_list` + `deepseek_wait`.
- Se `deepseek_wait` devolver `status: "running"` (espera estourada), o turno **continua vivo**: chame de novo uma vez com `wait_seconds` grande. Isso não é erro e não libera a sessão para um novo prompt.
- `deepseek_cancel` interrompe o turno de verdade, espera o agente parar e devolve o relatório parcial; use-o antes de desistir de uma tarefa longa.

## Espera fora do turno

`deepseek_wait` bloqueia a chamada MCP. Para não segurar o turno do Claude,
rode em background:

```bash
dsh-wait <dsh_session_id> [<outro-id> ...] --timeout 21600
```

O shim grava `~/.local/state/dsh-acp-mcp/sessions/<uuid>.json` e `.out.txt` a
cada transição; `dsh-wait` usa `fs.watch` (sem polling) e imprime o JSON com o
resultado quando o turno termina. Use o Bash `run_in_background` do Claude.

## Canal de controle local (viewer)

Além do MCP stdio do Claude, o shim publica um Unix socket local para o
[visor-dsh](../visor-dsh/README.md):

```text
~/.local/state/dsh-acp-mcp/control/shim-<pid>.sock   (0600)
~/.local/state/dsh-acp-mcp/control/shim-<pid>.json   (0600)
```

O protocolo é JSONL (`{id, action, ...}` → `{id, ok, result|error}`) e as ações
são as mesmas funções das tools:

- `cancel` → lógica de `deepseek_cancel` (`session/cancel` e saída parcial).
- `resume` → `deepseek_send` se a sessão está viva e idle; `deepseek_resume` se
  está fechada (novo processo ACP).
- `list`/`status` → sessões vivas neste shim.

O socket fica em diretório `0700` e é `0600`; não é HTTP e não é exposto na rede.
O plugin `@local/dsh-visor-control` descobre os shims e oferece os botões no
viewer. O shim também monitora o processo pai a cada 5 s e se encerra se ele
morrer, para não deixar ACP/lock órfãos.

## Perfil, log e verificação

`profile` é aplicado a `deepseek_start`, `deepseek_start_many[*]` e
`deepseek_resume`:

```json
{
  "instructions": "Nunca leia o gabarito. Use a porta 9003.",
  "writable_dirs": ["data/saida/minha_trilha"],
  "forbidden_paths": ["data/gold"],
  "silent": true
}
```

`silent: true` esconde as listas do prompt; o bloqueio continua. Use
`verify_command` só para os testes da tarefa e mantenha `verify_retries=0` em
tarefa delegada; o gate completo é do coordenador.

No DSH, `forbidden_paths`/`writable_dirs` viram um wrapper de `host-spawn` no
PATH; ele bloqueia caminhos proibidos e mounts de podman fora das pastas
permitidas. `writable_dirs` também entram no `sandbox-policy` via
`additionalWritableRoots`, então as ferramentas nativas podem escrever nelas.
Se uma tool tentar usar um caminho proibido, o shim cancela o turno e registra
`policy_block` no log. O log de tools fica em
`~/.local/state/dsh-acp-mcp/sessions/<uuid>.tools.jsonl` com comando, saída e
exit code; o resultado devolve só contagem e arquivos mudados.

`verify_command` roda no `cwd` ao fim do turno. Se falhar, o erro volta para o
agente e ele tenta de novo até `verify_retries`. `deepseek_verify` faz o mesmo
sob demanda e devolve todos os códigos de saída.

> Em tarefa delegada, use só os testes do próprio trabalho e mantenha `verify_retries=0`. O gate completo do repositório continua com o coordenador antes do commit.

## Retomar após restart/crash

`session_id` (`sN`) é um alias em memória. O UUID `dsh_session_id` é durável e
sobrevive ao restart do shim/PC:

```json
deepseek_resume(dsh_session_id="<uuid>", prompt="Continue de onde parou", cwd="<cwd original>")
```

O `cwd` precisa ser o mesmo da sessão original. O histórico e os arquivos
voltam; jobs e tool calls que estavam em voo não voltam — o agente pode precisar
refazer o passo interrompido. Depois de retomar, use `deepseek_wait` normalmente.

## Modos

- `workspace-write` (default): processo ACP com `DSH_PERMISSION_MODE=workspace-write`;
  o sandbox do DSH limita escritas ao `cwd` (raiz do projeto) e o shim aceita `allow-once`.
- `read-only`: só quando pedido explicitamente em `deepseek_start`;
  **toda** permissão é rejeitada. Leitura funciona; Write/Edit/Bash que muta é negado.

## Modelo / provider

`acp-overlay.yml` replica a rota do perfil `headless`: provider
`deepseek-official`, `baseURL https://opencode.ai/zen/go/v1` (OpenCode **Go**),
`apiKeyEnv OPENCODE_GO_API_KEY` — a chave vem de `~/.dsh/.credentials.yaml`,
nunca deste diretório. Modelo **fixo**: `deepseek-v4.1-flash` (não há v4-pro).
`reasoning_effort`: `off` / `low` / `high` / `max` (default).

## Claude Code Desktop (Code tab)

O container `claude` não tem `node`; por isso o shim pode trazer um **Node 24
estático** em `node/` e o registro MCP usa o caminho absoluto desse binário.
O shim también prepende esse bin ao `PATH` do filho `dsh` (o shebang `env node`
funciona). Se o seu container já tem Node 22+, use o `node` do sistema.

O Code tab lê o mesmo `~/.claude.json` do CLI (home compartilhado), então a
entrada `local` do projeto vale para os dois. Basta abrir uma **sessão nova** no
projeto; se não aparecer, reinicie o app. O chat do Desktop é outro mecanismo
(`claude_desktop_config.json`/connectors) e não recebe estas tools.

## Chave DeepSeek (web_search)

O `web_search` do agente usa `DEEPSEEK_API_KEY` — chave da **plataforma
DeepSeek** (platform.deepseek.com), separada da `OPENCODE_GO_API_KEY`. O
`web_fetch` (URLs/DOIs) funciona sem ela.

Crie `~/.local/share/dsh-acp-mcp/.env` (modo 600, fora do repo):

```
DEEPSEEK_API_KEY=sk-...
```

O shim carrega esse arquivo no startup; depois reinicie a sessão ou rode
`/mcp reconnect dsh-acp`.

## Config

- `DSH_ACP_WORKSPACE`: raiz permitida (default: `~/Projects/chorinho-dataset`).
- `DSH_BIN`: caminho do binário `dsh` (senão procura em `~/.local/bin`, em
  `~/.local/share/dsh-stable` e, por último, num cache do `npx` já populado).
  **Não** chama `npx` para instalar: um `npm cache clean` apaga o cache e a
  inicialização passaria de 30 s. Rode `bin/install-dsh.sh`.
- `DSH_ACP_DEBUG=1`: log em stderr.

Registrado no Claude Code com escopo `local` (só neste projeto, em
`~/.claude.json`; nada no repo):

```bash
claude mcp get dsh-acp
claude mcp remove dsh-acp -s local
```

