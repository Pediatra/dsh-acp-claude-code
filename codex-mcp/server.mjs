#!/usr/bin/env node
/**
 * codex-mcp — ponte MCP (stdio) entre o Claude Code e o Codex CLI da OpenAI.
 *
 * Mesmo molde do agy-mcp: o Claude abre uma sessão, recebe um id, segue
 * trabalhando e busca o resultado depois. Diferença de arquitetura: o
 * `codex exec` é um processo por turno, então "sessão viva" aqui significa
 * guardar o `thread_id` e retomar com `codex exec resume <id>`.
 *
 * Sem chave de API: usa o login do Codex (`~/.codex/auth.json`).
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  realpathSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const VERSION = "0.1.0";
const SESSION_PREFIX = randomBytes(2).toString("hex").slice(0, 4);
let nextSession = 1;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, ".codex");
function defaultCodexBin() {
  // Ordem: env → CLI oficial instalado pelo usuário → binário extraído do app
  // (legado) → o que estiver no PATH.
  const official = join(HOME, ".local", "bin", "codex");
  if (existsSync(official)) return official;
  const legacy = join(HOME, ".local", "share", "codex-mcp", "bin", "codex");
  if (existsSync(legacy)) return legacy;
  return "codex";
}
const CODEX_BIN = process.env.CODEX_BIN || defaultCodexBin();
// O binário oficial costuma ser um symlink (~/.local/bin/codex →
// ~/.codex/packages/.../bin/codex). O code-mode host mora ao lado do binário
// REAL, não do symlink.
function codeModeHostPath() {
  const candidates = [];
  try {
    candidates.push(join(dirname(realpathSync(CODEX_BIN)), "codex-code-mode-host"));
  } catch {}
  candidates.push(join(dirname(CODEX_BIN), "codex-code-mode-host"));
  candidates.push(join(HOME, ".local", "share", "codex-mcp", "bin", "codex-code-mode-host"));
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}
const STATE_DIR = join(HOME, ".local", "state", "codex-mcp");
const SESSIONS_DIR = join(STATE_DIR, "sessions");
const ALIAS_INDEX = join(STATE_DIR, "aliases.jsonl");
const POLICY_DIR = join(STATE_DIR, "policy");
const POLICY_SCRIPT = join(POLICY_DIR, "host-spawn-policy.mjs");

// O Claude Code roda dentro do distrobox `claude`, que não tem podman nem o
// python do projeto. O DSH resolve isso executando via host-spawn (com um
// filtro de caminhos). Fazemos o mesmo: se estivermos num container e o
// host-spawn existir, o codex roda NO HOST.
const HOST_SPAWN =
  process.env.CODEX_HOST_SPAWN ||
  (existsSync("/run/.containerenv") && existsSync("/usr/bin/host-spawn") ? "/usr/bin/host-spawn" : null);

const DEFAULT_CWD = process.env.CODEX_WORKSPACE || process.cwd();
const DEFAULT_WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 21_600;
const MAX_PARALLEL = 12;
const RESULT_MAX_CHARS = 20_000;

const SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
// Rodando no host via host-spawn, a cerca passa a ser o filtro de caminhos (o
// mesmo esquema do DSH), não o landlock — sem isso o podman continua bloqueado.
const DEFAULT_SANDBOX = HOST_SPAWN ? "workspace-write" : "read-only";
const PODMAN_SOCKET = `/run/user/${typeof process.getuid === "function" ? process.getuid() : 1000}/podman/podman.sock`;
const hasPodmanSocket = () => existsSync(PODMAN_SOCKET);
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

const sessions = new Map();

// ---------------------------------------------------------------- utilidades

function log(...args) {
  if (process.env.CODEX_MCP_DEBUG) process.stderr.write(`[codex-mcp] ${args.join(" ")}\n`);
}

function ensureDirs() {
  try {
    mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
  } catch (err) {
    log("state dir unavailable:", err.message);
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function nowIso() {
  return new Date().toISOString();
}

function clampWait(explicit, fallback, max) {
  const value = Number(explicit);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(value, max));
}

function resolveWait(args) {
  if (args.wait_seconds !== undefined) return clampWait(args.wait_seconds, 0, MAX_WAIT_SECONDS);
  return args.wait ? DEFAULT_WAIT_SECONDS : 0;
}


function ensurePolicyScript() {
  try {
    mkdirSync(POLICY_DIR, { recursive: true, mode: 0o700 });
    const source = join(SCRIPT_DIR, "policy", "host-spawn-policy.mjs");
    if (!existsSync(source)) {
      log(`policy source missing at ${source}; host-spawn runs without the path filter`);
      return null;
    }
    const wanted = readFileSync(source, "utf8");
    const current = existsSync(POLICY_SCRIPT) ? readFileSync(POLICY_SCRIPT, "utf8") : "";
    if (current !== wanted) writeFileSync(POLICY_SCRIPT, wanted, { mode: 0o700 });
    return POLICY_SCRIPT;
  } catch (err) {
    log("policy script unavailable:", err.message);
    return null;
  }
}

function writePolicy(session) {
  try {
    mkdirSync(POLICY_DIR, { recursive: true, mode: 0o700 });
    const file = join(POLICY_DIR, `${session.id}.json`);
    writeJsonAtomic(file, {
      cwd: session.cwd,
      writable_dirs: session.profile?.writable_dirs ?? [],
      forbidden_paths: session.profile?.forbidden_paths ?? [],
      sandbox: session.sandbox,
      at: nowIso(),
    });
    return file;
  } catch (err) {
    log("policy write failed:", err.message);
    return "";
  }
}

function resolveCwd(raw) {
  const candidate = typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_CWD;
  const absolute = isAbsolute(candidate) ? candidate : resolve(DEFAULT_CWD, candidate);
  if (!existsSync(absolute)) throw new Error(`cwd does not exist: ${absolute}`);
  if (!statSync(absolute).isDirectory()) throw new Error(`cwd is not a directory: ${absolute}`);
  return absolute;
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function normalizeProfile(raw, cwd) {
  const profile = {
    instructions: "",
    writable_dirs: [],
    forbidden_paths: [],
    silent: false,
  };
  if (!raw || typeof raw !== "object") return profile;
  if (typeof raw.instructions === "string") profile.instructions = raw.instructions.trim();
  profile.silent = raw.silent === true;
  const pick = (value) => {
    if (!Array.isArray(value)) return [];
    return value
      .filter((entry) => typeof entry === "string" && entry.trim())
      .map((entry) => resolve(cwd, entry.trim()));
  };
  profile.writable_dirs = pick(raw.writable_dirs);
  profile.forbidden_paths = pick(raw.forbidden_paths);
  return profile;
}

function applyProfilePrompt(prompt, profile) {
  if (!profile || (!profile.instructions && !profile.forbidden_paths.length)) return prompt;
  const lines = [];
  if (profile.instructions) lines.push(profile.instructions);
  if (profile.forbidden_paths.length) {
    lines.push(
      `Não leia, não altere e não execute comandos em: ${profile.forbidden_paths.join(", ")}.`,
    );
  }
  return `${lines.join("\n\n")}\n\n---\n\n${prompt}`;
}

function profileSummary(profile) {
  return {
    instructions_chars: profile?.instructions?.length ?? 0,
    writable_dirs: profile?.writable_dirs ?? [],
    forbidden_paths: profile?.forbidden_paths ?? [],
    silent: profile?.silent ?? false,
  };
}

function truncateText(text, max = RESULT_MAX_CHARS) {
  const value = String(text ?? "");
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

// ------------------------------------------------------------------ sessão

class CodexSession {
  constructor({ cwd, model = null, effort = null, sandbox = DEFAULT_SANDBOX, profile = null, threadId = null }) {
    this.id = `s${SESSION_PREFIX}-${nextSession++}`;
    this.threadId = threadId;
    this.cwd = cwd;
    this.model = model;
    this.effort = effort;
    this.sandbox = sandbox;
    this.profile = profile;
    this.status = "idle";
    this.output = "";
    this.toolCalls = [];
    this.usage = null;
    this.error = null;
    this.stopReason = null;
    this.exitCode = null;
    this.proc = null;
    this.stdoutTail = "";
    this.stderrTail = "";
    this.turnStartedAt = null;
    this.turnEndedAt = null;
    this.errorItems = [];
    this._turnWaiters = new Set();
    this._threadWaiters = new Set();
    this.createdAt = nowIso();
  }

  get busy() {
    return this.status === "running";
  }

  argsForTurn(resume) {
    // `codex exec resume` não aceita -C nem --sandbox: o diretório vai pelo
    // cwd do processo e o sandbox por override de config. `--json` vale nos dois.
    const args = ["exec"];
    if (resume) {
      if (!this.threadId) throw new Error("session has no thread_id to resume");
      args.push("resume", this.threadId);
    }
    args.push("--json", "--skip-git-repo-check");
    args.push("-c", `sandbox_mode="${this.sandbox}"`);
    // Em `codex exec` não há humano para aprovar: sem isso, comando que o Codex
    // classifica como escalação (socket/rede) é rejeitado antes de rodar.
    args.push("-c", 'approval_policy="never"');
    if (this.model) args.push("-m", this.model);
    if (this.effort) args.push("-c", `model_reasoning_effort="${this.effort}"`);
    if (this.sandbox === "workspace-write") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
      // O bwrap do Codex falha ANTES de rodar qualquer comando se um dos roots
      // não existir ("não encontra o destino de montagem"). Só passamos os que
      // existem e registramos os descartados no payload.
      const wanted = [...(this.profile?.writable_dirs ?? []), `/run/user/${uid}`, join(HOME, ".local", "share", "containers")];
      const existing = [];
      const skipped = [];
      for (const root of [...new Set(wanted)]) {
        if (existsSync(root)) existing.push(root);
        else skipped.push(root);
      }
      this.writableRootsSkipped = skipped;
      args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(existing)}`);
      // O podman remoto fala por socket unix; sem rede liberada o Codex bloqueia.
      args.push("-c", 'sandbox_workspace_write.network_access=true');
    } else {
      this.writableRootsSkipped = [];
    }
    args.push("-");
    return args;
  }

  async startTurn({ prompt, resume = false }) {
    if (this.busy) {
      throw new Error(
        `session ${this.id} is busy; wait with codex_wait or interrupt with codex_cancel first`,
      );
    }
    await this.reapPrevious();
    this.status = "running";
    this.output = "";
    this.toolCalls = [];
    this.usage = null;
    this.error = null;
    this.stopReason = null;
    this.exitCode = null;
    this.stdoutTail = "";
    this.stderrTail = "";
    this.errorItems = [];
    this.turnStartedAt = Date.now();
    this.turnEndedAt = null;
    this.writeState();

    const args = this.argsForTurn(resume);
    let text = applyProfilePrompt(String(prompt ?? ""), this.profile);
    if (this.sandbox === "workspace-write" && hasPodmanSocket()) {
      text =
        "Containers: use `podman --remote ...` (socket do host em " +
        PODMAN_SOCKET +
        "; `podman` sem --remote falha dentro do sandbox).\n\n" +
        text;
    }
    const env = {
      ...process.env,
      NO_COLOR: "1",
      CODEX_HOME: process.env.CODEX_HOME || CODEX_HOME,
    };
    if (this.sandbox === "workspace-write" && hasPodmanSocket()) {
      // Delegar ao podman.service do host: dentro do sandbox o newuidmap é
      // barrado por PR_SET_NO_NEW_PRIVS (por isso o socket).
      env.CONTAINER_HOST = `unix://${PODMAN_SOCKET}`;
    }

    // Dentro do container o codex não tem podman nem o python do projeto; via
    // host-spawn ele roda no host, com o filtro de caminhos como cerca.
    let command = CODEX_BIN;
    let commandArgs = args;
    if (HOST_SPAWN) {
      // Projetos com venv: sem isso o python do host não tem numpy/pytest.
      const venvBin = join(this.cwd, ".venv", "bin");
      if (existsSync(venvBin)) env.PATH = `${venvBin}:${env.PATH ?? ""}`;
      // O shebang não resolve: o container do Claude não tem `node` no PATH.
      const script = ensurePolicyScript();
      if (script) {
        env.CODEX_REAL_HOST_SPAWN = HOST_SPAWN;
        env.CODEX_POLICY_FILE = writePolicy(this);
        command = process.execPath;
        commandArgs = [script, "-no-pty", CODEX_BIN, ...args];
      } else {
        // Sem o filtro, ainda executa no host — mas o payload deixa isso explícito.
        this.policyMissing = true;
        command = HOST_SPAWN;
        commandArgs = ["-no-pty", CODEX_BIN, ...args];
      }
    }

    this.proc = spawn(command, commandArgs, { cwd: this.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdin.on("error", () => {});
    this.proc.stdin.end(text);
    this.proc.stdout.setEncoding("utf8");
    let buffer = "";
    this.proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        this.stdoutTail = (this.stdoutTail + line).slice(-4000);
        this.onEventLine(line);
      }
    });
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    this.proc.on("error", (err) => {
      this.error = `failed to spawn ${CODEX_BIN}: ${err.message}`;
      this.finishTurn("spawn_error");
    });
    this.proc.on("close", (code) => {
      if (buffer.trim()) this.onEventLine(buffer.trim());
      this.exitCode = code;
      if (this.busy) this.finishTurn(code === 0 ? "end_turn" : `exit_${code}`);
    });
    return this;
  }

  onEventLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log("unparsed stdout:", line.slice(0, 120));
      return;
    }
    const type = msg.type;
    if (type === "thread.started") {
      this.threadId = msg.thread_id || this.threadId;
      recordAlias(this);
      this.writeState();
      for (const resolve of this._threadWaiters) resolve();
      this._threadWaiters.clear();
      return;
    }
    if (type === "turn.started") return;
    if (type === "turn.completed") {
      this.usage = msg.usage || this.usage;
      this.finishTurn("end_turn");
      return;
    }
    if (type === "turn.failed") {
      this.error = msg.error?.message || "turn failed";
      this.finishTurn("turn_failed");
      return;
    }
    if (type === "error") {
      this.error = msg.message || "error";
      this.noteError(this.error);
      return;
    }
    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = msg.item || {};
      this.onItem(item, type === "item.completed" ? "completed" : "in_progress");
    }
  }

  onItem(item, phase) {
    const itemType = item.type;
    if (itemType === "agent_message") {
      if (phase === "completed" && typeof item.text === "string" && item.text.trim()) {
        this.output = this.output ? `${this.output}\n${item.text}` : item.text;
      }
      return;
    }
    if (itemType === "error") {
      // "Code Mode host not found" é ruído conhecido do build alpha.
      const message = String(item.message || "");
      if (/code mode/i.test(message)) return;
      this.noteError(message);
      return;
    }
    if (itemType === "command_execution") {
      this.recordTool({
        title: "bash",
        command: item.command ?? null,
        status: phase === "completed" ? item.status ?? "completed" : "in_progress",
        exit_code: item.exit_code ?? null,
      });
      return;
    }
    if (itemType === "file_change") {
      this.recordTool({
        title: "file_change",
        command: null,
        status: item.status ?? phase,
        exit_code: null,
        paths: item.changes ?? item.paths ?? null,
      });
      return;
    }
    if (itemType === "custom_tool_call") {
      // O code-mode do Codex emite `custom_tool_call` (ex.: exec com
      // tools.write_stdin); sem isso a sessão ficava com tools=0 enquanto
      // trabalhava.
      this.recordTool({
        title: item.name || "custom_tool_call",
        command: item.input ?? item.arguments ?? null,
        status: phase,
        exit_code: null,
      });
      return;
    }
    if (itemType === "mcp_tool_call" || itemType === "web_search" || itemType === "collab_tool_call") {
      this.recordTool({
        title: itemType,
        command: item.name ?? item.query ?? null,
        status: phase,
        exit_code: null,
      });
    }
  }

  recordTool(entry) {
    const existing = entry.command
      ? this.toolCalls.find((call) => call.command === entry.command && call.status === "in_progress")
      : null;
    if (existing) {
      Object.assign(existing, entry);
      this.writeState();
      return;
    }
    this.toolCalls.push({ ...entry, at: nowIso() });
    // Estado ao vivo: o painel/aguardar lê o arquivo durante o turno.
    if (this.threadId) this.writeState();
  }

  noteError(message) {
    if (!message) return;
    this.errorItems.push(message);
    if (!this.error) this.error = message;
  }

  finishTurn(stopReason) {
    if (!this.busy) return;
    this.stopReason = stopReason;
    this.turnEndedAt = Date.now();
    const child = this.proc;
    if (child) {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    // O `codex exec` segura um lock do thread-store até sair. Só liberamos o
    // status quando o processo realmente terminou, senão o próximo turno deste
    // mesmo thread morre com "already has an active writer".
    const done = () => {
      if (this.status !== "running") return;
      this.status = "idle";
      this.proc = null;
      this.writeState();
      this.writeOutput();
      for (const resolve of this._turnWaiters) resolve();
      this._turnWaiters.clear();
    };
    if (!child || child.exitCode !== null) return done();
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 4000);
    child.once("close", () => {
      clearTimeout(timer);
      done();
    });
  }

  /** Garante que o processo do turno anterior saiu antes de abrir outro. */
  async reapPrevious() {
    const child = this.proc;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 3000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Espera até o turno terminar OU o tempo esgotar; nunca resolve por outro evento. */
  waitForTurn(seconds, onChange) {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      let ticker = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        if (ticker) clearInterval(ticker);
        this._turnWaiters.delete(done);
        resolve();
      };
      this._turnWaiters.add(done);
      if (!(seconds > 0)) return done();
      timer = setTimeout(done, seconds * 1000);
      if (onChange) ticker = setInterval(() => onChange(this), 5000);
    });
  }

  /** Espera o thread_id aparecer (primeiro evento) sem aguardar o turno inteiro. */
  waitForThreadId(ms) {
    const deadline = Date.now() + ms;
    const step = () =>
      new Promise((resolve) => {
        if (this.threadId || !this.busy || Date.now() >= deadline) return resolve();
        const finish = () => {
          this._threadWaiters.delete(finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(300, Math.max(0, deadline - Date.now())));
        this._threadWaiters.add(finish);
      });
    return (async () => {
      while (!this.threadId && this.busy && Date.now() < deadline) {
        await step();
      }
    })();
  }

  elapsedSeconds() {
    if (!this.turnStartedAt) return 0;
    const end = this.turnEndedAt ?? Date.now();
    return Math.round((end - this.turnStartedAt) / 1000);
  }

  basePayload() {
    return {
      session_id: this.id,
      thread_id: this.threadId,
      status: this.status,
      cwd: this.cwd,
      model: this.model,
      reasoning_effort: this.effort,
      sandbox: this.sandbox,
      profile: profileSummary(this.profile),
      elapsed_seconds: this.elapsedSeconds(),
      stop_reason: this.stopReason,
      exit_code: this.exitCode,
      last_tool: this.toolCalls.length ? this.toolCalls[this.toolCalls.length - 1] : null,
      tool_calls_count: this.toolCalls.length,
      output_chars: this.output.length,
      usage: this.usage,
      error: this.error,
      owner_pid: process.pid,
      code_mode_host: Boolean(codeModeHostPath()) && existsSync(codeModeHostPath()),
      ...(this.writableRootsSkipped?.length ? { writable_roots_skipped: this.writableRootsSkipped } : {}),
      ...(this.policyMissing ? { policy_warning: "path filter unavailable: commands run on the host without the forbidden-path check" } : {}),
      state_file: this.threadId ? statePath(this.threadId) : null,
      resume_command: this.threadId ? `codex exec resume ${this.threadId}` : null,
    };
  }

  statusPayload() {
    const payload = this.basePayload();
    payload.has_result = this.output.length > 0;
    payload.partial = this.busy;
    if (this.output.length > 0) {
      payload.output_preview = this.output.length > 400 ? this.output.slice(0, 400) : this.output;
      payload.output_preview_truncated = this.output.length > 400;
    }
    if (this.errorItems.length) payload.diagnostics = this.errorItems.slice(0, 5);
    return payload;
  }

  resultPayload(maxChars = RESULT_MAX_CHARS) {
    const payload = this.basePayload();
    const { text, truncated } = truncateText(this.output, maxChars);
    payload.output = text;
    payload.truncated = truncated;
    payload.has_result = this.output.length > 0;
    if (!this.output && this.stderrTail.trim()) {
      payload.stderr_tail = this.stderrTail.trim().slice(-1200);
    }
    if (this.errorItems.length) payload.diagnostics = this.errorItems.slice(0, 5);
    return payload;
  }

  writeState() {
    if (!this.threadId) return;
    try {
      writeJsonAtomic(statePath(this.threadId), {
        ...this.basePayload(),
        updated_at: nowIso(),
      });
    } catch (err) {
      log("state write failed:", err.message);
    }
  }

  writeOutput() {
    if (!this.threadId) return;
    try {
      writeFileSync(outputPath(this.threadId), this.output || "", { mode: 0o600 });
    } catch (err) {
      log("output write failed:", err.message);
    }
  }

  cancel() {
    const child = this.proc;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
      this.proc = null;
    }
    if (this.busy) {
      this.status = "idle";
      this.stopReason = "cancelled";
      this.turnEndedAt = Date.now();
      this.writeState();
      this.writeOutput();
      for (const resolve of this._turnWaiters) resolve();
      this._turnWaiters.clear();
    }
  }

  close() {
    this.cancel();
    this.status = "closed";
    this.writeState();
  }
}

function statePath(threadId) {
  return join(SESSIONS_DIR, `${threadId}.json`);
}

function outputPath(threadId) {
  return join(SESSIONS_DIR, `${threadId}.out.txt`);
}

function recordAlias(session) {
  if (!session?.threadId) return;
  try {
    ensureDirs();
    appendFileSync(
      ALIAS_INDEX,
      JSON.stringify({
        alias: session.id,
        thread_id: session.threadId,
        cwd: session.cwd,
        at: nowIso(),
      }) + "\n",
      { mode: 0o600 },
    );
  } catch (err) {
    log("alias index write failed:", err.message);
  }
}

function findLiveSession(id) {
  const key = String(id ?? "").trim();
  if (!key) return null;
  for (const session of sessions.values()) {
    if (session.id === key || session.threadId === key) return session;
  }
  return null;
}

function lookupThreadFromIndex(label) {
  try {
    if (!existsSync(ALIAS_INDEX)) return null;
    const lines = readFileSync(ALIAS_INDEX, "utf8").trim().split("\n").slice(-500);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = JSON.parse(lines[index]);
      if (entry.alias === label || entry.thread_id === label) return entry;
    }
  } catch {}
  return null;
}

function needSession(id) {
  const session = findLiveSession(id);
  if (session) return session;
  const indexed = lookupThreadFromIndex(String(id ?? "").trim());
  const hint = indexed
    ? ` Esse alias pertenceu a ${indexed.thread_id}; use codex_resume(thread_id="${indexed.thread_id}", ...).`
    : "";
  throw new Error(
    `unknown session_id: ${id}. Aliases (sN) only live inside the bridge process that minted them.${hint}`,
  );
}

// ------------------------------------------------------------------- tools

function normalizeEffort(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = String(raw).trim().toLowerCase();
  if (!EFFORTS.has(value)) {
    throw new Error(`effort must be one of ${[...EFFORTS].join(", ")} (got ${raw})`);
  }
  return value;
}

function normalizeSandbox(raw, fallback = DEFAULT_SANDBOX) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = String(raw).trim();
  if (!SANDBOXES.has(value)) {
    throw new Error(`sandbox must be one of ${[...SANDBOXES].join(", ")} (got ${raw})`);
  }
  return value;
}

async function createSession(args, { threadId = null } = {}) {
  const cwd = resolveCwd(args.cwd);
  const sandbox = normalizeSandbox(args.sandbox);
  const effort = normalizeEffort(args.effort);
  const profile = normalizeProfile(args.profile, cwd);
  if (threadId) {
    for (const existing of sessions.values()) {
      if (existing.threadId === threadId) {
        throw new Error(
          `thread ${threadId} is already open as ${existing.id}; use that session or close it first`,
        );
      }
    }
  }
  const session = new CodexSession({ cwd, model: args.model ?? null, effort, sandbox, profile, threadId });
  sessions.set(session.id, session);
  await session.startTurn({ prompt: String(args.prompt ?? ""), resume: Boolean(threadId) });
  return session;
}

async function toolStart(args, progressToken) {
  const session = await createSession(args);
  await session.waitForThreadId(5000);
  const wait = resolveWait(args);
  if (wait > 0) await waitAndVerify(session, args, wait, progressToken, "codex_start");
  const payload = finishPayload(session);
  if (!existsSync(codeModeHostPath())) {
    payload.warning =
      `codex-code-mode-host not found next to ${CODEX_BIN}: the agent can chat but cannot run tools. ` +
      "Run bin/install-codex.sh to copy it from the Codex app.";
  }
  return payload;
}

async function toolStartMany(args) {
  const tasks = Array.isArray(args.tasks) ? args.tasks : [];
  if (!tasks.length) throw new Error("tasks[] is required");
  if (tasks.length > MAX_PARALLEL) throw new Error(`at most ${MAX_PARALLEL} tasks per call`);
  const started = await Promise.allSettled(
    tasks.map((task) => createSession({ ...task, wait: false, wait_seconds: 0, verify_command: undefined })),
  );
  const results = [];
  for (let index = 0; index < started.length; index += 1) {
    const outcome = started[index];
    if (outcome.status === "fulfilled") {
      await outcome.value.waitForThreadId(5000);
      results.push(outcome.value.statusPayload());
    } else {
      results.push({ index, error: String(outcome.reason?.message ?? outcome.reason) });
    }
  }
  return { sessions: results, count: results.filter((row) => row.session_id).length };
}

async function toolSend(args, progressToken) {
  let session = findLiveSession(args.session_id);
  const effort = normalizeEffort(args.effort);
  const sandbox = args.sandbox ? normalizeSandbox(args.sandbox) : null;
  let reattached = null;

  if (!session) {
    const indexed = lookupThreadFromIndex(String(args.session_id ?? "").trim());
    if (!indexed) throw needSessionError(args.session_id);
    session = await createSession(
      {
        cwd: args.cwd || indexed.cwd,
        prompt: String(args.message ?? ""),
        model: args.model,
        effort: args.effort,
        sandbox: args.sandbox,
        profile: indexed.profile,
      },
      { threadId: indexed.thread_id },
    );
    reattached = { reason: "thread was not live here; resumed from the alias index", thread_id: indexed.thread_id, alias: session.id };
  }

  if (!reattached && session.busy) {
    return {
      ...session.statusPayload(),
      busy: true,
      note: "a turn is still in flight; this message was NOT queued and model/effort were NOT changed. Wait with codex_wait or interrupt with codex_cancel first.",
    };
  }

  let modelChange = null;
  if (!reattached) {
    const before = { model: session.model, effort: session.effort, sandbox: session.sandbox };
    if (args.model) session.model = String(args.model);
    if (effort !== null) session.effort = effort;
    if (sandbox) session.sandbox = sandbox;
    if (before.model !== session.model || before.effort !== session.effort || before.sandbox !== session.sandbox) {
      modelChange = { previous: before, now: { model: session.model, effort: session.effort, sandbox: session.sandbox } };
    }
    await session.startTurn({ prompt: String(args.message ?? ""), resume: true });
  }

  const wait = resolveWait(args);
  if (wait > 0) await waitAndVerify(session, args, wait, progressToken, "codex_send");
  const payload = finishPayload(session);
  if (reattached) payload.reattached = reattached;
  if (modelChange) payload.model_change = modelChange;
  return payload;
}

function needSessionError(id) {
  const indexed = lookupThreadFromIndex(String(id ?? "").trim());
  if (indexed) {
    return new Error(
      `unknown session_id: ${id}; that alias belonged to thread ${indexed.thread_id}. Use codex_resume(thread_id="${indexed.thread_id}", ...).`,
    );
  }
  return new Error(
    `unknown session_id: ${id}. Aliases (sN) die with the bridge process; resume with codex_resume(thread_id="<uuid>").`,
  );
}

async function toolResume(args, progressToken) {
  const threadId = String(args.thread_id || args.session_id || "").trim();
  if (!threadId) throw new Error("thread_id is required");
  if (!args.prompt || !String(args.prompt).trim()) throw new Error("prompt is required");
  if (findLiveSession(threadId)) {
    throw new Error(`thread ${threadId} is already open; use codex_send instead`);
  }
  const session = await createSession(args, { threadId });
  await session.waitForThreadId(3000);
  const wait = resolveWait(args);
  if (wait > 0) await waitAndVerify(session, args, wait, progressToken, "codex_resume");
  return finishPayload(session);
}

async function waitAndVerify(session, args, wait, progressToken, label) {
  await session.waitForTurn(wait, (current) => sendProgress(progressToken, current, label));
  if (!args.verify_command) return;
  if (session.busy) return;
  await verifySession(session, {
    command: args.verify_command,
    retries: args.verify_retries,
    timeout: args.verify_timeout_seconds,
    wait,
  }, progressToken, `${label}: verify`);
}

function finishPayload(session) {
  return session.busy ? session.statusPayload() : session.resultPayload();
}

async function toolWait(args, progressToken) {
  const session = needSession(args.session_id);
  const wait = clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (current) => sendProgress(progressToken, current, "codex_wait"));
  return session.busy ? session.statusPayload() : session.resultPayload();
}

async function toolWaitAll(args, progressToken) {
  const ids = Array.isArray(args.session_ids) ? args.session_ids : [];
  if (!ids.length) throw new Error("session_ids[] is required");
  const list = ids.map((id) => needSession(id));
  const wait = clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
  await Promise.all(list.map((session) => session.waitForTurn(wait, (current) => sendProgress(progressToken, current, "codex_wait_all"))));
  const full = args.full === true;
  return {
    sessions: list.map((session) => (full ? session.resultPayload() : session.statusPayload())),
    count: list.length,
    all_done: list.every((session) => !session.busy),
  };
}

async function toolStatus(args, progressToken) {
  const session = needSession(args.session_id);
  const wait = clampWait(args.wait_seconds, 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (current) => sendProgress(progressToken, current, "codex_status"));
  return session.statusPayload();
}

async function toolResult(args) {
  const session = needSession(args.session_id);
  const max = Math.max(200, Math.min(Number(args.max_chars) || RESULT_MAX_CHARS, 200_000));
  return session.resultPayload(max);
}

async function toolCancel(args) {
  const session = needSession(args.session_id);
  const wasRunning = session.busy;
  session.cancel();
  return {
    ...session.resultPayload(),
    cancelled: wasRunning,
    note: wasRunning
      ? "process terminated; the thread survives and can be resumed with codex_resume"
      : "session was idle; nothing to cancel",
  };
}

async function toolClose(args) {
  const session = needSession(args.session_id);
  const payload = session.resultPayload();
  session.close();
  sessions.delete(session.id);
  return {
    ...payload,
    status: "closed",
    closed: true,
    note: "session forgotten; resume the thread later with codex_resume(thread_id=...)",
  };
}

function toolList() {
  return {
    sessions: [...sessions.values()].map((session) => session.statusPayload()),
    count: sessions.size,
  };
}

function listPersistedThreads(cwd, limit) {
  const root = join(CODEX_HOME, "sessions");
  if (!existsSync(root)) return [];
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(entry.name);
      if (!match) continue;
      try {
        const stat = statSync(full);
        found.push({ thread_id: match[1], file: full, mtime: stat.mtime.toISOString(), bytes: stat.size });
      } catch {}
    }
  };
  walk(root, 0);
  found.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return found.slice(0, Math.max(1, Math.min(limit, 200)));
}

function toolThreads(args) {
  const limit = Number(args.limit) || 20;
  const rows = listPersistedThreads(args.cwd, limit);
  return {
    threads: rows,
    count: rows.length,
    note: "Threads live under ~/.codex/sessions. Resume one with codex_resume(thread_id=\"<uuid>\", prompt=\"...\").",
  };
}

function sendProgress(progressToken, session, label) {
  if (progressToken === undefined || progressToken === null) return;
  const elapsed = session.elapsedSeconds();
  const last = session.toolCalls.length ? session.toolCalls[session.toolCalls.length - 1] : null;
  mcpSend({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress: elapsed,
      message: `${label}: session ${session.id} running ${elapsed}s${last?.title ? ` last_tool=${last.title}` : ""}`,
    },
  });
}

function runCommand(command, cwd, timeoutSeconds) {
  return new Promise((resolvePromise) => {
    const child = spawn("/bin/bash", ["-lc", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.length > 100_000) output = output.slice(-100_000);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      if (output.length > 100_000) output = output.slice(-100_000);
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, Math.max(1, timeoutSeconds) * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exit_code: code, output: output.slice(-8000) });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ exit_code: null, output: String(err.message) });
    });
  });
}

async function verifySession(session, opts, progressToken, label) {
  const retries = Math.max(0, Math.min(Number(opts.retries) || 0, 5));
  const timeout = Number(opts.timeout) || 600;
  let attempt = 0;
  let last = null;
  while (attempt <= retries) {
    const result = await runCommand(opts.command, session.cwd, timeout);
    last = { command: opts.command, attempt, ...result };
    if (result.exit_code === 0) return { ok: true, ...last };
    if (attempt === retries) break;
    attempt += 1;
    if (!session.busy) {
      await session.startTurn({
        resume: true,
        prompt:
          `O comando de verificação "${opts.command}" falhou (exit ${result.exit_code}). Saída:\n\n` +
          result.output.slice(-4000) +
          "\n\nCorrija o problema e pare quando o teste passar.",
      });
    }
    await session.waitForTurn(opts.wait ?? DEFAULT_WAIT_SECONDS, (current) => sendProgress(progressToken, current, label));
  }
  return { ok: false, ...last };
}

// ------------------------------------------------------------------ MCP

const PROFILE_SCHEMA = {
  type: "object",
  properties: {
    instructions: { type: "string", description: "Texto fixo prefixado em todo prompt desta sessão." },
    writable_dirs: {
      type: "array",
      items: { type: "string" },
      description: "Com sandbox=workspace-write, viram sandbox_workspace_write.writable_roots.",
    },
    forbidden_paths: {
      type: "array",
      items: { type: "string" },
      description: "Que entram no prompt como proibição explícita (o sandbox do Codex não tem lista de bloqueio por caminho).",
    },
    silent: { type: "boolean" },
  },
};

const TOOLS = [
  {
    name: "codex_start",
    description:
      "Start ONE Codex (OpenAI) session and return quickly with session_id + thread_id. Follow with codex_wait. " +
      "Uses the Codex login in ~/.codex (no API key). Default sandbox is read-only; pass sandbox='workspace-write' " +
      "for edits. Because `codex exec` is one process per turn, the thread is what survives: resume it later with " +
      "codex_resume(thread_id=...).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Self-contained task. Name files by path." },
        cwd: { type: "string", description: "Working directory (default: CODEX_WORKSPACE or the bridge cwd)." },
        model: { type: "string", description: "Codex model id; omit to inherit ~/.codex/config.toml." },
        effort: { type: "string", enum: [...EFFORTS], description: "model_reasoning_effort for the turn." },
        sandbox: { type: "string", enum: [...SANDBOXES], description: "read-only (default) or workspace-write." },
        profile: PROFILE_SCHEMA,
        verify_command: { type: "string" },
        verify_retries: { type: "number" },
        verify_timeout_seconds: { type: "number" },
        wait: { type: "boolean" },
        wait_seconds: { type: "number" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_start_many",
    description:
      "Start N Codex sessions in one call (max 12). Each task takes the same fields as codex_start. " +
      "Start all of them before waiting; a codex_wait between starts serializes the work.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: { type: "object" },
          description: "Array of codex_start arguments.",
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "codex_resume",
    description:
      "Resume a persisted thread by thread_id (the UUID returned by codex_start) and send a prompt. " +
      "This is the after-restart path: the thread and its files are on disk; a turn in flight at crash time is lost.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        prompt: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: [...EFFORTS] },
        sandbox: { type: "string", enum: [...SANDBOXES] },
        profile: PROFILE_SCHEMA,
        verify_command: { type: "string" },
        verify_retries: { type: "number" },
        verify_timeout_seconds: { type: "number" },
        wait: { type: "boolean" },
        wait_seconds: { type: "number" },
      },
      required: ["thread_id", "prompt"],
    },
  },
  {
    name: "codex_send",
    description:
      "Send a follow-up to an existing session (resumes the thread). Returns busy if a turn is still running — " +
      "the message is not queued. Passing model/effort/sandbox on an IDLE session applies to the next turn and " +
      "the reply carries model_change=...; mid-turn they are refused, never applied silently.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "sN alias or thread_id." },
        message: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: [...EFFORTS] },
        sandbox: { type: "string", enum: [...SANDBOXES] },
        wait: { type: "boolean" },
        wait_seconds: { type: "number" },
      },
      required: ["session_id", "message"],
    },
  },
  {
    name: "codex_wait",
    description:
      "Block until ONE session's turn finishes (default 10 min, max 6h) and return the result. " +
      "For several sessions use codex_wait_all. Claude Code moves a call still running after a few seconds to a " +
      "background task and wakes you when it settles.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        wait_seconds: { type: "number" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "codex_wait_all",
    description: "Wait for every listed session concurrently (time = the slowest, not the sum).",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: { type: "array", items: { type: "string" } },
        wait_seconds: { type: "number" },
        full: { type: "boolean", description: "true = full output per session." },
      },
      required: ["session_ids"],
    },
  },
  {
    name: "codex_status",
    description: "Compact state: status, elapsed, last tool, usage, tool call count and a ~400 char preview.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        wait_seconds: { type: "number" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "codex_result",
    description: "Full accumulated output of the session (default 20k chars), including partial output.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        max_chars: { type: "number" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "codex_verify",
    description: "Run a test command in the session cwd, return its exit code and feed the failure back to the agent.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        command: { type: "string" },
        retries: { type: "number" },
        timeout_seconds: { type: "number" },
        wait_seconds: { type: "number" },
      },
      required: ["session_id", "command"],
    },
  },
  {
    name: "codex_cancel",
    description: "Interrupt the running turn (kills the codex process) and return the partial output; the thread stays resumable.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "codex_close",
    description: "Forget the session (does not delete the thread). Resumable with codex_resume.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "codex_list",
    description: "Live sessions in THIS bridge process.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "codex_threads",
    description: "Threads persisted on disk under ~/.codex/sessions (survive restarts).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
];

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function dispatch(name, args, progressToken) {
  switch (name) {
    case "codex_start": return textResult(await toolStart(args, progressToken));
    case "codex_start_many": return textResult(await toolStartMany(args));
    case "codex_resume": return textResult(await toolResume(args, progressToken));
    case "codex_send": return textResult(await toolSend(args, progressToken));
    case "codex_wait": return textResult(await toolWait(args, progressToken));
    case "codex_wait_all": return textResult(await toolWaitAll(args, progressToken));
    case "codex_status": return textResult(await toolStatus(args, progressToken));
    case "codex_result": return textResult(await toolResult(args));
    case "codex_verify": {
      const session = needSession(args.session_id);
      const verification = await verifySession(session, {
        command: args.command,
        retries: args.retries,
        timeout: args.timeout_seconds,
        wait: clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
      }, progressToken, "codex_verify");
      return textResult({ ...session.statusPayload(), verification });
    }
    case "codex_cancel": return textResult(await toolCancel(args));
    case "codex_close": return textResult(await toolClose(args));
    case "codex_list": return textResult(toolList());
    case "codex_threads": return textResult(toolThreads(args));
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function mcpSend(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function reply(id, result) {
  mcpSend({ jsonrpc: "2.0", id, result });
}

function replyError(id, error) {
  mcpSend({ jsonrpc: "2.0", id, error: { code: -32000, message: String(error?.message ?? error) } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    // Clientes recentes validam protocolVersion como string (spec date). Ecoar o
    // que o cliente pediu evita recusa; o fallback é a revisão que usamos.
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : null;
    return reply(id, {
      protocolVersion: requested || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "codex-mcp", version: VERSION },
    });
  }
  if (method === "tools/list") {
    return reply(id, { tools: TOOLS });
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const progressToken = params?._meta?.progressToken;
    try {
      const result = await dispatch(name, args, progressToken);
      return reply(id, result);
    } catch (err) {
      return replyError(id, err);
    }
  }
  if (method === "ping") return reply(id, {});
  if (method && method.startsWith("notifications/")) return;
  if (id !== undefined) replyError(id, new Error(`unknown method: ${method}`));
}

function main() {
  ensureDirs();
  if (!existsSync(CODEX_BIN)) {
    log(`codex binary not found at ${CODEX_BIN}; run bin/install-codex.sh`);
  } else if (!existsSync(codeModeHostPath())) {
    log(`codex-code-mode-host not found next to ${CODEX_BIN}; tool execution will fail closed`);
  }
  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log("unparsed request:", line.slice(0, 120));
        continue;
      }
      handleRequest(msg).catch((err) => log("request failed:", err.message));
    }
  });
  process.on("SIGTERM", () => {
    for (const session of sessions.values()) {
      try {
        session.cancel();
      } catch {}
    }
    process.exit(0);
  });
}

main();
