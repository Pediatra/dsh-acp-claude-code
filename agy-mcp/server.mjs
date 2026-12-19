#!/usr/bin/env node
/**
 * agy-mcp — expose the Antigravity CLI (`agy`) to Claude Code over MCP.
 *
 * Transport: `agy --print= --input-format stream-json --output-format stream-json`
 * (newline-delimited JSON, multiple turns per process).
 *
 * Read-only uses bubblewrap with `/` read-only and only ~/.gemini + ~/.cache
 * writable (plus /tmp). Workspace-write makes the workspace writable and adds
 * --dangerously-skip-permissions so commands can run; everything else stays
 * read-only.
 */

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const WORKSPACE = path.resolve(process.env.AGY_WORKSPACE || process.cwd());
const BWRAP = process.env.AGY_BWRAP || "/usr/bin/bwrap";
// Auto routing: try the primary model first and, only when its quota/credits
// are exhausted, respawn the same prompt on the fallback model.
const AUTO_MODEL = "auto";
// Sonnet always runs at medium and the Gemini family always at high, no matter
// what the caller asks for. normalizeModel() enforces this.
const PRIMARY_MODEL = process.env.AGY_PRIMARY_MODEL || "claude-sonnet-5-5-medium";
const FALLBACK_MODEL = process.env.AGY_FALLBACK_MODEL || "gemini-3.8-flash-high";
const DEFAULT_MODEL = process.env.AGY_MODEL || AUTO_MODEL;
const DEFAULT_EFFORT = process.env.AGY_EFFORT || "high";
// No hardcoded model list: the catalog is read from `agy models` (see
// modelCatalog) because it follows the signed-in account.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const DEBUG = process.env.AGY_DEBUG === "1";
// Hard gate used by orchestrators (e.g. DSH in read-only mode): when set to
// "0", every workspace-write request is downgraded to read-only, so a parent
// agent cannot escape its own sandbox by delegating to agy.
const ALLOW_WRITE = process.env.AGY_ALLOW_WRITE !== "0";

// Long-turn / cleanup behaviour, mirroring dsh-acp. agy sessions are usually
// short, so the default wait is 10 min (max 1h). Idle sessions close after the
// TTL; a later agy_send respawns with --conversation and keeps the context.
const DEFAULT_WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 3_600;
const PROGRESS_INTERVAL_MS = 20_000;
const IDLE_TTL_SECONDS = (() => {
  const n = Number(process.env.AGY_IDLE_TTL_SECONDS ?? 1800);
  return Number.isFinite(n) && n >= 0 ? n : 1800;
})();

const log = (...a) => {
  if (DEBUG) process.stderr.write("[agy-mcp] " + a.join(" ") + "\n");
};

/* ------------------------------------------------------------------ */
/* Durable per-session state (for the out-of-band agy-wait command)   */
/* ------------------------------------------------------------------ */

const STATE_DIR = path.resolve(
  process.env.AGY_STATE_DIR || path.join(HOME, ".local", "state", "agy-mcp"),
);
const STATE_SESSIONS_DIR = path.join(STATE_DIR, "sessions");
/**
 * Append-only alias → conversation id index. The per-session state file is
 * keyed by conversation id and rewritten on every alias change, so it loses the
 * previous label; this log is the only durable record that `glj1u-1` once meant
 * a given conversation.
 */
const ALIAS_INDEX = path.join(STATE_DIR, "aliases.jsonl");

/* ------------------------------------------------------------------ */
/* start_revisor: conversa fixa do agy, com auto-compactação          */
/* ------------------------------------------------------------------ */

// O revisor é UMA conversa que já existe: modelo e effort são os que a
// conversa usa, e o chamador não pode trocá-los (o schema nem os expõe).
// Quando o uso acumulado reportado pelo agy passa do teto, a ponte compacta a
// conversa — o próprio CLI guarda um backup pré-compactação.
// No modo read-only o CLI nega TODO comando sem --dangerously-skip-permissions,
// e o retry "sem comandos" volta vazio. Quem barra escrita é o bwrap (workspace
// ro-bind); comandos de leitura (ls, git show, python de contagem) passam.
// AGY_READONLY_COMMANDS=0 volta ao comportamento antigo.
const ALLOW_READONLY_COMMANDS = process.env.AGY_READONLY_COMMANDS !== "0";

const REVISOR_CONVERSATION = process.env.AGY_REVISOR_CONVERSATION || "1f757cbf-edbf-4691-afe2-db3991f41d90";
const REVISOR_CONTEXT_LIMIT = Math.max(1_000, Number(process.env.AGY_REVISOR_CONTEXT_LIMIT || 400_000) || 400_000);
// Modelo do revisor: neon-high em TODAS as conversas do send_revisor (novas e
// retomadas). AGY_REVISOR_MODEL="" volta a usar o default do CLI.
const REVISOR_MODEL = process.env.AGY_REVISOR_MODEL === "" ? null : (process.env.AGY_REVISOR_MODEL || "gemini-4-neon-high");
// Fallback do revisor quando a cota do modelo primário (o Neon da conversa)
// acaba: o revisor passa a rodar no Codex CLI com outro modelo, numa thread
// própria por key. Desligue com AGY_REVISOR_FALLBACK_MODEL="".
const REVISOR_FALLBACK_MODEL = process.env.AGY_REVISOR_FALLBACK_MODEL === ""
  ? null
  : (process.env.AGY_REVISOR_FALLBACK_MODEL || "gpt-6.3-astra");
const REVISOR_FALLBACK_EFFORT = process.env.AGY_REVISOR_FALLBACK_EFFORT || "high";
// Depois deste tempo, send_revisor volta a tentar o modelo primário.
const REVISOR_FALLBACK_TTL_MS = Math.max(1, Number(process.env.AGY_REVISOR_FALLBACK_TTL_MINUTES || 60) || 60) * 60_000;
const CODEX = (() => {
  const explicit = process.env.AGY_REVISOR_FALLBACK_CODEX;
  if (explicit) return explicit;
  const local = path.join(HOME, ".local", "bin", "codex");
  return existsSync(local) ? local : "codex";
})();
const REVISOR_STATE_DIR = path.join(STATE_DIR, "revisor");
const REVISOR_HANDOFF = path.join(REVISOR_STATE_DIR, "handoff.md");
const REVISOR_FORKS = path.join(REVISOR_STATE_DIR, "forks.json");

function revisorStatePath(conversationId) {
  return path.join(REVISOR_STATE_DIR, `${safeStateId(conversationId)}.json`);
}

function readRevisorState(conversationId) {
  try {
    return JSON.parse(readFileSync(revisorStatePath(conversationId), "utf8"));
  } catch {
    return { context_tokens: 0, compactions: 0, last_compaction: null };
  }
}

function readRevisorForks() {
  try {
    return JSON.parse(readFileSync(REVISOR_FORKS, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeRevisorForks(forks) {
  try {
    mkdirSync(REVISOR_STATE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(REVISOR_FORKS, JSON.stringify(forks, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    log("revisor forks write failed:", err.message);
  }
}

/** Merge fields into one key's fork record without clobbering concurrent writes. */
function updateRevisorFork(key, patch) {
  const forks = readRevisorForks();
  const current = forks[key] || {
    conversation_id: null,
    base: REVISOR_CONVERSATION,
    created_at: new Date().toISOString(),
  };
  forks[key] = { ...current, ...patch };
  writeRevisorForks(forks);
  return forks[key];
}

// Uma key só pode ter UM fork sendo criado por vez: duas chamadas concorrentes
// com a mesma key esperam a primeira em vez de criar conversas duplicadas.
const revisorPending = new Map();

function revisorHandoff() {
  try {
    return readFileSync(REVISOR_HANDOFF, "utf8").trim();
  } catch {
    return "";
  }
}

/** Espera o init do agy para saber o conversation_id do fork recém-criado. */
async function waitForConversation(session, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!session.conversationId && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return session.conversationId || null;
}

/** Chave do chamador: argumento explícito, sessão do DSH ou o pid da ponte. */
function revisorKey(args) {
  const raw = args?.key ?? process.env.DSH_SESSION_ID ?? `pid-${process.pid}`;
  return String(raw).trim() || `pid-${process.pid}`;
}

function writeRevisorState(conversationId, state) {
  try {
    mkdirSync(REVISOR_STATE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(revisorStatePath(conversationId), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    log("revisor state write failed:", err.message);
  }
}

/* Lock por conversa: dois processos de ponte (duas sessões Claude) não podem
 * rodar turnos na mesma conversa ao mesmo tempo. O lock é um arquivo com pid;
 * dono morto ou lock com mais de 1h é roubado. */
function revisorLockPath(conversationId) {
  return path.join(REVISOR_STATE_DIR, `${safeStateId(conversationId)}.lock`);
}

function readLockOwner(lockPath) {
  try { return JSON.parse(readFileSync(lockPath, "utf8")); } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireRevisorLock(conversationId) {
  mkdirSync(REVISOR_STATE_DIR, { recursive: true, mode: 0o700 });
  const lockPath = revisorLockPath(conversationId);
  const body = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    started_at: new Date().toISOString(),
    conversation_id: conversationId,
  }) + "\n";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, body);
      closeSync(fd);
      return {
        path: lockPath,
        release: () => { try { unlinkSync(lockPath); } catch {} },
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const owner = readLockOwner(lockPath);
      let stale = !owner || !pidAlive(owner.pid);
      if (!stale) {
        try { stale = Date.now() - statSync(lockPath).mtimeMs > 60 * 60 * 1000; } catch { stale = true; }
      }
      if (!stale) return { busy: true, owner, path: lockPath };
      try { unlinkSync(lockPath); } catch {}
    }
  }
  return { busy: true, owner: readLockOwner(lockPath), path: lockPath };
}

const safeStateId = (id) => {
  if (!/^[A-Za-z0-9._-]+$/.test(String(id))) throw new Error(`invalid session id for state: ${id}`);
  return String(id);
};
const statePath = (id) => path.join(STATE_SESSIONS_DIR, `${safeStateId(id)}.json`);
const outputPath = (id) => path.join(STATE_SESSIONS_DIR, `${safeStateId(id)}.out.txt`);
const toolLogPath = (id) => path.join(STATE_SESSIONS_DIR, `${safeStateId(id)}.tools.jsonl`);
const eventsPath = (id) => path.join(STATE_SESSIONS_DIR, `${safeStateId(id)}.events.jsonl`);

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function extractToolCommand(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  for (const key of ["CommandLine", "command", "cmd", "script", "code"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return null;
}

function extractToolPaths(input) {
  const found = new Set();
  const visit = (value, key) => {
    if (typeof value === "string") {
      if (/path|file|dir|target|destination|filename|output/i.test(key) && value.trim()) {
        found.add(value);
      }
      if (/^(command|CommandLine)$/.test(key)) {
        for (const match of value.matchAll(/(?:^|\s)(\/[^\s"'`;|&<>]+)/g)) {
          found.add(match[1].replace(/[,:]+$/, ""));
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(input, "");
  return [...found].slice(0, 50);
}

function compactToolInput(input) {
  if (input == null) return null;
  try {
    const text = JSON.stringify(input);
    if (text.length <= 4_000) return input;
    return { truncated: true, chars: text.length, preview: text.slice(0, 4_000) };
  } catch {
    return null;
  }
}

function parseExitCode(text) {
  if (!text) return null;
  const match = /(?:exited with code|exit code:?)\s*(-?\d+)/i.exec(text)
    || /\[exit code:\s*(-?\d+)\]/i.exec(text);
  return match ? Number(match[1]) : null;
}

// Signals agy uses when the model's plan quota / AI credits are gone.
// The canonical one is the gRPC-ish `INSUFFICIENT_G1_CREDITS_BALANCE`, but the
// CLI also prints human text such as "AI: Out of credits".
const CREDIT_EXHAUSTED_RE = new RegExp([
  "INSUFFICIENT_[A-Z0-9_]*CREDIT",
  "insufficient[^\\n]{0,40}credit",
  "credit[^\\n]{0,40}(?:exhaust|insufficient|balance|depleted|out of)",
  "(?:out of|no)[^\\n]{0,20}credits?",
  "quota[^\\n]{0,40}(?:exceed|exhaust)",
  "RESOURCE_EXHAUSTED",
].join("|"), "i");

function isCreditExhaustion(text) {
  return CREDIT_EXHAUSTED_RE.test(String(text || ""));
}

// O revisor cai para o Codex também em mensagens de "quota/limite" que não
// batem no regex de créditos do agy (ex.: limite do plano do modelo Gemini).
const REVISOR_QUOTA_RE = new RegExp([
  CREDIT_EXHAUSTED_RE.source,
  "(?:hit|reach|reached|exceed|exceeded|exceeds)[^\\n]{0,40}(?:quota|limit)",
  "(?:quota|usage|plan|rate)[^\\n]{0,30}(?:limit|exceed|exhaust|reached)",
  "usage limit",
  "limit[^\\n]{0,20}(?:reached|exceeded)",
  "out of credits?",
  "no credits?",
  "credits?[^\\n]{0,20}(?:ran out|exhaust|deplet|empty|0)",
  "429",
  "too many requests",
].join("|"), "i");

function isRevisorQuotaExhaustion(text) {
  return REVISOR_QUOTA_RE.test(String(text || ""));
}

function resultErrorText(result) {
  if (!result || typeof result !== "object") return "";
  return [
    result.status,
    result.error,
    result.short_error,
    result.message,
    result.response,
  ].filter(Boolean).join(" | ");
}

function normalizeProfile(raw, cwd) {
  if (!raw || typeof raw !== "object") {
    return { instructions: "", writable_dirs: [], forbidden_paths: [] };
  }
  const resolve = (value) => path.resolve(cwd, String(value));
  const writable = Array.isArray(raw.writable_dirs) ? raw.writable_dirs.map(resolve) : [];
  const forbidden = Array.isArray(raw.forbidden_paths) ? raw.forbidden_paths.map(resolve) : [];
  for (const dir of writable) {
    try { mkdirSync(dir, { recursive: true }); } catch {}
  }
  return {
    instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
    writable_dirs: [...new Set(writable)],
    forbidden_paths: [...new Set(forbidden)],
    silent: raw.silent === true,
  };
}

function applyProfilePrompt(prompt, profile) {
  if (!profile || (!profile.instructions && profile.writable_dirs.length === 0 && profile.forbidden_paths.length === 0)) {
    return prompt;
  }
  const lines = ["[PERFIL DA SESSÃO]"];
  if (profile.instructions) lines.push(profile.instructions);
  if (!profile.silent) {
    if (profile.writable_dirs.length > 0) lines.push(`Pastas graváveis: ${profile.writable_dirs.join(", ")}`);
    if (profile.forbidden_paths.length > 0) lines.push(`Caminhos proibidos: ${profile.forbidden_paths.join(", ")}`);
  }
  if (lines.length === 1) return prompt;
  lines.push("[FIM DO PERFIL]", "", prompt);
  return lines.join("\n");
}

function profileSummary(profile) {
  if (!profile) return null;
  return {
    instructions_chars: profile.instructions.length,
    writable_dirs: profile.writable_dirs,
    forbidden_paths: profile.forbidden_paths,
    silent: profile.silent === true,
  };
}

try {
  mkdirSync(STATE_SESSIONS_DIR, { recursive: true, mode: 0o700 });
} catch (err) {
  log("state dir unavailable:", err.message);
}

function findAgy() {
  const explicit = process.env.AGY_BIN;
  if (explicit && existsSync(explicit)) return explicit;
  const local = path.join(HOME, ".local", "bin", "agy");
  if (existsSync(local)) return local;
  return "agy";
}
const AGY = findAgy();

/* ------------------------------------------------------------------ */
/* Model catalog                                                      */
/* ------------------------------------------------------------------ */

/**
 * `agy models` is per account: the same machine can list Gemini 4 Hydrogen
 * today and only Flash tomorrow after an account switch. Hardcoding ids makes
 * the bridge reject a valid model (or accept a dead one) until someone edits
 * the file, so the catalog is read from the CLI and cached for a few minutes.
 * A failure to read it is not fatal: we then let the CLI speak for itself.
 */
let modelCatalogCache = null;

function modelCatalog({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && modelCatalogCache && now - modelCatalogCache.at < 300_000) {
    return modelCatalogCache.ids;
  }
  try {
    const out = execFileSync(AGY, ["models"], {
      encoding: "utf8",
      timeout: 20_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: process.env,
    });
    const ids = new Set();
    for (const line of out.split("\n")) {
      const id = line.split("\t")[0].trim();
      if (id && !/^Fetching/i.test(id)) ids.add(id);
    }
    modelCatalogCache = { ids, at: now };
    return ids;
  } catch (err) {
    log("model catalog unavailable:", err.message);
    return null;
  }
}

/** First candidate the account actually offers (the first one wins when unknown). */
function pickAvailable(candidates) {
  const catalog = modelCatalog();
  if (!catalog || catalog.size === 0) return candidates[0] ?? null;
  return candidates.find((id) => catalog.has(id)) ?? null;
}

/**
 * Resolve an id inside a family: keep it when the account has it, otherwise use
 * whatever the account offers for that family, preferring the same level.
 * Returns the requested id when the family is gone, so the caller can explain.
 */
function familyModel(wanted, family, fallbackId) {
  const catalog = modelCatalog();
  if (!catalog || catalog.size === 0) return wanted || fallbackId;
  if (catalog.has(wanted)) return wanted;
  const level = /-(low|medium|high|xhigh)$/.exec(wanted || "")?.[1];
  const matches = [...catalog].filter((id) => id === family || id.startsWith(`${family}-`));
  if (matches.length === 0) return wanted;
  if (level) return matches.find((id) => id.endsWith(`-${level}`)) ?? matches[0];
  return matches.find((id) => id.endsWith("-high")) ?? matches[0];
}

/** Turn the CLI's terse refusal into the list of models this account has. */
function assertModelAvailable(model) {
  const catalog = modelCatalog();
  if (!catalog || catalog.size === 0 || catalog.has(model)) return;
  const prefix = model.split("-").slice(0, 2).join("-");
  const same = [...catalog].filter((id) => id.startsWith(prefix));
  throw new Error(
    [
      `model "${model}" is not available in the current agy account.`,
      same.length ? `Same family available: ${same.join(", ")}.` : null,
      `Available: ${[...catalog].join(", ")}.`,
      "The model list follows the signed-in account; run `agy models` or switch accounts.",
    ].filter(Boolean).join("\n"),
  );
}

/** Claude models in this CLI reject --effort; Gemini models accept it. */
const modelTakesEffort = (model) => !/^claude-/i.test(String(model || ""));

/* ------------------------------------------------------------------ */
/* Command construction                                               */
/* ------------------------------------------------------------------ */

function buildSpawn({ mode, model, effort, cwd, conversationId, profile }) {
  const agyArgs = [
    "--print=",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--mode", "accept-edits",
  ];
  // start_revisor passa model=null de propósito: sem --model/--effort, quem
  // manda no modelo é a própria conversa fixa.
  if (model) agyArgs.push("--model", model);
  // Claude models here refuse --effort ("--effort is not supported for model
  // ..."), and the CLI reports that before checking the model name, which made
  // a missing model look like an effort bug. Only ask for effort where it is
  // accepted.
  if (model && modelTakesEffort(model)) agyArgs.push("--effort", effort);
  if (conversationId) agyArgs.push("--conversation", conversationId);
  if (mode === "workspace-write" || (mode === "read-only" && ALLOW_READONLY_COMMANDS)) {
    agyArgs.push("--dangerously-skip-permissions");
  }

  if (!existsSync(BWRAP)) {
    if (mode === "read-only") {
      throw new Error("read-only mode requires bubblewrap (bwrap) at " + BWRAP);
    }
    return { cmd: AGY, args: agyArgs, cwd };
  }

  const gemini = path.join(HOME, ".gemini");
  const cache = path.join(HOME, ".cache");
  for (const d of [gemini, cache]) {
    try { mkdirSync(d, { recursive: true }); } catch {}
  }

  const bwrapArgs = [
    "--ro-bind", "/", "/",
    "--bind", gemini, gemini,
    "--bind", cache, cache,
    "--dev", "/dev",
    "--proc", "/proc",
    "--bind", "/tmp", "/tmp",
  ];
  if (mode === "workspace-write") {
    bwrapArgs.push("--bind", cwd, cwd);
  } else {
    bwrapArgs.push("--ro-bind", cwd, cwd);
  }
  for (const dir of profile?.writable_dirs || []) {
    if (dir === cwd) continue;
    bwrapArgs.push("--bind", dir, dir);
  }
  for (const forbidden of profile?.forbidden_paths || []) {
    if (!existsSync(forbidden)) continue;
    let isDir = false;
    try { isDir = statSync(forbidden).isDirectory(); } catch {}
    if (isDir) bwrapArgs.push("--tmpfs", forbidden);
    else bwrapArgs.push("--ro-bind", "/dev/null", forbidden);
  }
  bwrapArgs.push("--chdir", cwd, AGY, ...agyArgs);
  return { cmd: BWRAP, args: bwrapArgs, cwd };
}

/* ------------------------------------------------------------------ */
/* Session                                                           */
/* ------------------------------------------------------------------ */

let nextSession = 1;
const SESSION_PREFIX = (process.env.AGY_SESSION_PREFIX || Math.random().toString(36).slice(2, 6))
  .replace(/[^a-z0-9]/gi, "")
  .slice(0, 6) || "x";

class AgySession {
  constructor({ mode, modeRequested, cwd, model, modelRequested = null, modelNote = null, effort, effortSource = "default", conversationId = null, profile = null, router = null, revisor = false, revisorKey = null, revisorSeededPrompt = false }) {
    this.id = `g${SESSION_PREFIX}-${nextSession++}`;
    this.mode = mode;
    this.modeRequested = modeRequested || mode;
    this.cwd = cwd;
    this.model = model;
    this.modelRequested = modelRequested || model;
    this.modelNote = modelNote;
    this.router = router;
    this.effort = effort;
    this.effortSource = effortSource;
    this.profile = profile;
    this.revisor = Boolean(revisor);
    this.backend = "agy";
    this.revisorKey = revisorKey;
    this.revisorSeededPrompt = Boolean(revisorSeededPrompt);
    this.fallbackActive = false;
    this.codexThreadId = null;
    this.codexRun = null;
    this.contextLimit = REVISOR_CONTEXT_LIMIT;
    this.contextTokens = this.revisor ? Number(readRevisorState(conversationId).context_tokens || 0) : 0;
    this.compactions = this.revisor ? Number(readRevisorState(conversationId).compactions || 0) : 0;
    this.lastCompaction = this.revisor ? readRevisorState(conversationId).last_compaction ?? null : null;
    this.compacting = false;
    this.status = "starting";
    this.conversationId = conversationId;
    this.permissionMode = null;
    this.proc = null;
    this.buf = "";
    this.stderrTail = "";
    this.output = "";
    this.streamText = "";
    this.currentPrompt = null;
    this.turnCount = 0;
    this.lastTool = null;
    this.toolCalls = [];
    this.activeTools = new Map();
    this.usage = null;
    this.denied = null;
    this.stopReason = null;
    this.error = null;
    this.turnStartedAt = null;
    this.turnDone = null;
    this.turnResolve = null;
    this.cancelled = false;
    this.closed = false;
    this.emptyRetryUsed = false;
    this.retryNote = null;
    this.idleTimer = null;
    this.stateWriteTimer = null;
    this.lastStateWriteAt = 0;
    // Normalized append-only event log consumed by the session viewer.
    this.pendingEvents = [];
    this.initLogged = false;
    this.turnActive = false;
    this.stepTexts = new Map();
    this.stepReasoning = new Map();
    this.turnAssistantLogged = false;
    this.usageLoggedForTurn = false;
  }

  spawnProcess() {
    const { cmd, args, cwd } = buildSpawn({
      mode: this.mode,
      model: this.model,
      effort: this.effort,
      cwd: this.cwd,
      conversationId: this.conversationId,
      profile: this.profile,
    });
    const proc = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${path.join(HOME, ".local", "bin")}:${process.env.PATH ?? ""}`,
        NO_COLOR: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d) => {
      if (this.proc === proc) this.onData(d);
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => {
      if (this.proc !== proc) return;
      this.stderrTail = (this.stderrTail + d).slice(-8192);
      log("agy stderr:", d.trim());
      // O CLI do agy às vezes morre com erro de invariante do executor
      // ("expected pending tool step ... CORTEX_STEP_STATUS_CANCELED") e fica
      // pendurado segurando a conversa sem emitir result. Sem isso a sessão
      // fica "running" para sempre e o agy-wait espera horas.
      if (/agent executor error|expected pending tool step|CORTEX_STEP_STATUS_CANCELED/i.test(String(d))) {
        if (this.status === "running") {
          this.status = "error";
          this.stopReason = "executor_error";
          this.error = `agy executor error: ${String(d).trim().slice(0, 300)}`;
          this.writeOutput();
          this.writeState();
          this.finishTurn();
          this.close().catch(() => {});
        }
      }
    });
    proc.on("error", (e) => {
      if (this.proc === proc) this.fail(e);
    });
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      if (this.cancelled) return;
      if (this.status === "running") {
        this.fail(new Error(`agy exited (code=${code} signal=${signal})`));
      }
    });
  }

  ensureProcess() {
    if (!this.proc || this.proc.exitCode !== null) {
      this.cancelled = false;
      this.closed = false;
      this.spawnProcess();
    }
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { log("bad agy line:", line.slice(0, 200)); continue; }
      this.onMessage(m);
    }
  }

  onMessage(m) {
    if (m.event === "init") {
      this.conversationId = m.conversation_id || this.conversationId;
      this.permissionMode = m.init?.permission_mode || this.permissionMode;
      if (m.init?.model) this.model = m.init.model;
      if (!this.initLogged && this.conversationId) {
        this.initLogged = true;
        this.appendEvent({
          type: "session/init",
          time: Date.now(),
          conversation_id: this.conversationId,
          model: this.model,
          cwd: this.cwd,
          mode: this.mode,
          permission_mode: this.permissionMode,
        });
        this.flushPendingEvents();
      }
      recordAlias(this);
      this.writeState();
      return;
    }
    if (m.event === "step_update") {
      const u = m.step_update;
      if (!u) return;
      if (u.step_type === "tool") {
        const key = `${u.step_index}:${u.tool_name}`;
        const params = u.tool_info?.parameters;
        if (u.state === "ACTIVE") {
          const command = extractToolCommand(params);
          const paths = extractToolPaths(params);
          this.activeTools.set(key, {
            tool_name: u.tool_name,
            state: "ACTIVE",
            command,
            paths,
            exit_code: null,
          });
          this.lastTool = { name: u.tool_name, state: u.state, command };
          this.recordEvent("tool/call", {
            turn: this.turnCount,
            step: u.step_index,
            call_id: `${this.turnCount}:${u.step_index}`,
            name: u.tool_name,
            command,
            paths,
            parameters: compactToolInput(params),
            state: u.state,
          });
          this.recordTool({
            event: "tool_call",
            step_index: u.step_index,
            tool_name: u.tool_name,
            state: u.state,
            command,
            paths,
            parameters: compactToolInput(params),
          });
        } else if (u.state === "DONE") {
          const output = u.tool_info?.output || "";
          const exitCode = parseExitCode(output);
          const active = this.activeTools.get(key) || {};
          this.toolCalls.push({
            ...active,
            tool_name: u.tool_name,
            state: "DONE",
            exit_code: exitCode,
            output_chars: output.length,
          });
          this.activeTools.delete(key);
          this.lastTool = {
            name: u.tool_name,
            state: u.state,
            command: active.command,
            exit_code: exitCode,
          };
          this.recordEvent("tool/result", {
            turn: this.turnCount,
            step: u.step_index,
            call_id: `${this.turnCount}:${u.step_index}`,
            name: u.tool_name,
            command: active.command ?? null,
            exit_code: exitCode,
            is_error: exitCode !== null && exitCode !== 0,
            output: typeof output === "string" ? output : JSON.stringify(output),
            state: u.state,
          });
          this.recordTool({
            event: "tool_call_update",
            step_index: u.step_index,
            tool_name: u.tool_name,
            state: u.state,
            exit_code: exitCode,
            output_chars: output.length,
            output_preview: output.slice(0, 4_000),
          });
        }
      } else if (u.step_type === "agent_response") {
        if (typeof u.text_delta === "string") {
          this.streamText += u.text_delta;
          if (Number.isInteger(u.step_index)) {
            this.stepTexts.set(u.step_index, (this.stepTexts.get(u.step_index) ?? "") + u.text_delta);
          }
        }
        if (u.state === "DONE") {
          const stepText = Number.isInteger(u.step_index)
            ? (this.stepTexts.get(u.step_index) ?? "")
            : "";
          if (stepText.trim().length > 0) {
            this.recordEvent("assistant/text", {
              turn: this.turnCount,
              step: u.step_index,
              text: stepText,
            });
            this.turnAssistantLogged = true;
          }
        }
      } else if (u.step_type === "agent_thought" || u.step_type === "reasoning") {
        const delta = typeof u.text_delta === "string"
          ? u.text_delta
          : typeof u.thinking_delta === "string" ? u.thinking_delta : "";
        if (delta) {
          if (Number.isInteger(u.step_index)) {
            this.stepReasoning.set(u.step_index, (this.stepReasoning.get(u.step_index) ?? "") + delta);
          }
        }
        if (u.state === "DONE" && Number.isInteger(u.step_index)) {
          const text = this.stepReasoning.get(u.step_index) ?? "";
          if (text.trim().length > 0) {
            this.recordEvent("reasoning", { turn: this.turnCount, step: u.step_index, text });
          }
        }
      }
      if (u.usage) this.usage = u.usage;
      return;
    }
    if (m.event === "result") {
      const r = m.result || {};
      this.conversationId = r.conversation_id || this.conversationId;
      this.output = r.response || this.streamText;
      this.usage = r.usage || this.usage;
      this.stopReason = r.status || null;
      this.denied = r.denied_actions || null;
      const text = this.output || this.streamText || "";
      const denied = Array.isArray(this.denied) ? this.denied : [];

      if (!this.initLogged && this.conversationId) {
        this.initLogged = true;
        this.appendEvent({
          type: "session/init",
          time: Date.now(),
          conversation_id: this.conversationId,
          model: this.model,
          cwd: this.cwd,
          mode: this.mode,
          permission_mode: this.permissionMode,
        });
        this.flushPendingEvents();
      }
      if (r.status === "SUCCESS" && !this.turnAssistantLogged) {
        const finalText = r.response || this.output || this.streamText || "";
        if (String(finalText).trim().length > 0) {
          this.recordEvent("assistant/text", {
            turn: this.turnCount,
            step: null,
            text: finalText,
          });
          this.turnAssistantLogged = true;
        }
      }
      if (r.usage && !this.usageLoggedForTurn) {
        this.recordEvent("usage", {
          turn: this.turnCount,
          model: this.model,
          usage: r.usage,
        });
        this.usageLoggedForTurn = true;
      }

      if (r.status !== "SUCCESS" && this.tryRevisorFallback(resultErrorText(r))) {
        return;
      }
      if (r.status !== "SUCCESS" && this.tryCreditFallback(resultErrorText(r))) {
        return;
      }

      if (r.status === "SUCCESS" && !String(text).trim()) {
        this.status = "error";
        const deniedLabel = denied
          .map((d) => (typeof d === "string" ? d : [d?.display_name, d?.action, d?.command].filter(Boolean).join(": ")))
          .filter(Boolean)
          .join("; ");
        this.error = denied.length > 0
          ? `agy returned SUCCESS with empty text after denied action(s): ${deniedLabel || "desconhecida"}`
          : "agy returned SUCCESS with empty text";
        if (!this.emptyRetryUsed && denied.length > 0) {
          this.emptyRetryUsed = true;
          this.retryNote = "empty SUCCESS after a denied action; retrying once without commands";
          this.writeOutput();
          this.writeState();
          this.finishTurn();
          setTimeout(() => {
            if (this.closed || this.status === "running") return;
            this.startTurn(
              "A resposta anterior veio vazia porque uma ação foi negada. Responda agora apenas com o texto final, sem executar comandos.",
              { internal: true },
            );
          }, 100);
          return;
        }
        this.retryNote = this.emptyRetryUsed ? "empty SUCCESS persisted after one retry" : null;
        this.writeOutput();
        this.writeState();
        this.finishTurn();
        return;
      }

      this.status = r.status === "SUCCESS" ? "idle" : "error";
      if (r.status !== "SUCCESS") this.error = r.error || r.status || "agy error";
      else this.error = null;
      this.retryNote = null;
      this.writeOutput();
      this.writeState();
      this.finishTurn();
      if (this.revisor) this.maybeCompactRevisor();
    }
  }

  /**
   * Fallback do revisor: quando o CLI do agy reporta cota/créditos esgotados
   * (o Neon da conversa), a mesma sessão continua no Codex CLI com o modelo e
   * effort de fallback, numa thread própria por key, e o resultado é entregue
   * no mesmo session_id (agy_wait/agy_status funcionam normalmente).
   */
  tryRevisorFallback(reasonText) {
    if (!this.revisor || !REVISOR_FALLBACK_MODEL || this.fallbackActive) return false;
    const combined = `${reasonText || ""}\n${this.stderrTail || ""}`;
    if (!isRevisorQuotaExhaustion(combined)) return false;
    this.startRevisorCodexFallback(reasonText || combined);
    return true;
  }

  startRevisorCodexFallback(reasonText) {
    if (this.fallbackActive) return;
    this.fallbackActive = true;
    this.backend = "codex";
    const primary = this.model || REVISOR_MODEL || "primário";
    this.modelNote = `fallback: ${primary} sem cota; usando ${REVISOR_FALLBACK_MODEL} (effort ${REVISOR_FALLBACK_EFFORT})`;
    const prompt = this.currentPrompt || "";
    const key = this.revisorKey || `conversation-${this.conversationId || "desconhecida"}`;
    // Mata o agy sem deixar o exit handler marcar erro; a sessão fica viva.
    this.cancelled = true;
    try { this.proc?.kill("SIGKILL"); } catch {}
    this.proc = null;
    this.buf = "";
    this.stderrTail = "";
    this.error = null;
    this.stopReason = null;
    this.output = "";
    this.streamText = "";
    this.usage = null;
    log(`revisor fallback (${key}): ${String(reasonText || "credit exhaustion").replace(/\s+/g, " ").slice(0, 160)} -> ${REVISOR_FALLBACK_MODEL} (${REVISOR_FALLBACK_EFFORT})`);
    try {
      updateRevisorFork(key, { primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS });
    } catch (err) { log("revisor fork update failed:", err.message); }
    const run = runCodexRevisorTurn({
      key,
      prompt,
      cwd: this.cwd,
      mode: this.mode,
      alreadySeeded: Boolean(this.revisorSeededPrompt),
      onThreadId: (tid) => {
        if (!tid) return;
        this.codexThreadId = tid;
        try {
          updateRevisorFork(key, {
            codex_thread_id: tid,
            primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS,
          });
        } catch (err) { log("revisor fork update failed:", err.message); }
      },
    });
    this.codexRun = run;
    run.promise.then((r) => {
      if (this.closed) return;
      this.codexThreadId = r.threadId || this.codexThreadId;
      this.model = REVISOR_FALLBACK_MODEL;
      this.modelRequested = REVISOR_FALLBACK_MODEL;
      this.effort = REVISOR_FALLBACK_EFFORT;
      this.effortSource = "fallback-model";
      this.output = r.text || "";
      this.streamText = this.output;
      this.usage = r.usage || null;
      if (r.ok && this.output.trim()) {
        this.status = "idle";
        this.error = null;
        this.stopReason = null;
      } else {
        this.status = "error";
        this.error = r.error || "codex revisor fallback failed";
        this.stopReason = "fallback_error";
      }
      if (this.codexThreadId) {
        try {
          updateRevisorFork(key, {
            codex_thread_id: this.codexThreadId,
            primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS,
          });
        } catch (err) { log("revisor fork update failed:", err.message); }
      }
      this.writeOutput();
      this.writeState();
      this.finishTurn();
    }).catch((err) => {
      if (this.closed) return;
      this.status = "error";
      this.error = err?.message || String(err);
      this.stopReason = "fallback_error";
      this.writeOutput();
      this.writeState();
      this.finishTurn();
    });
  }

  /**
   * start_revisor: quando o uso acumulado da conversa passa do teto, compacta
   * a conversa com `agy conversations compact <id> --yes`. O CLI exige a
   * conversa ociosa, então fechamos o processo do agy antes.
   */
  maybeCompactRevisor() {
    if (!this.revisor || this.compacting || !this.conversationId) return;
    const total = Number(this.usage?.total_tokens || 0);
    const previous = Number(readRevisorState(this.conversationId).context_tokens || 0);
    const current = Math.max(total, previous);
    this.contextTokens = current;
    const persisted = readRevisorState(this.conversationId);
    persisted.context_tokens = current;
    writeRevisorState(this.conversationId, persisted);
    if (current < this.contextLimit) return;

    // Evita duas compactações simultâneas: o compact do CLI roda em outro
    // processo e pode levar minutos numa conversa grande.
    const lockAt = persisted.compacting_started_at ? Date.parse(persisted.compacting_started_at) : 0;
    if (persisted.compacting_started_at && Date.now() - lockAt < 10 * 60_000) {
      this.compacting = true;
      this.compactionsNote = "compaction already running";
      return;
    }
    persisted.compacting_started_at = new Date().toISOString();
    writeRevisorState(this.conversationId, persisted);

    this.compacting = true;
    const before = current;
    const conversationId = this.conversationId;
    log(`revisor: contexto ${before} >= ${this.contextLimit}; compactando ${conversationId}`);
    try { this.close(); } catch {}
    // Flags ANTES dos ids: `compact <id> --yes` faz o CLI ler "--yes" como id.
    const child = spawn(AGY, ["conversations", "compact", "--yes", conversationId], {
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (err) => {
      this.compacting = false;
      this.compactionsNote = `compact spawn failed: ${err.message}`;
      log("revisor compact spawn failed:", err.message);
    });
    child.on("exit", (code) => {
      this.compacting = false;
      const ok = code === 0;
      if (ok) this.compactions += 1;
      this.contextTokens = ok ? 0 : before;
      this.lastCompaction = {
        ok,
        exit_code: code,
        context_before: before,
        at: new Date().toISOString(),
        error: ok ? null : stderr.trim().slice(0, 1000) || `exit ${code}`,
      };
      const state = readRevisorState(conversationId);
      state.context_tokens = this.contextTokens;
      state.compactions = this.compactions;
      state.last_compaction = this.lastCompaction;
      delete state.compacting_started_at;
      writeRevisorState(conversationId, state);
      log(`revisor: compact ${ok ? "ok" : "falhou"} (exit ${code})`);
    });
  }

  /** Switch an auto-routed session to the fallback model and replay the turn. */
  tryCreditFallback(reasonText) {
    if (!this.router || this.router.used_fallback || !this.currentPrompt) return false;
    const combined = `${reasonText || ""}\n${this.stderrTail || ""}`;
    if (!isCreditExhaustion(combined)) return false;
    this.restartWithFallback(reasonText || combined);
    return true;
  }

  restartWithFallback(reasonText) {
    this.logTurnEnd("error", reasonText || this.error || "credit exhaustion");
    this.initLogged = false;
    const from = this.model;
    const prompt = this.currentPrompt;
    this.router.used_fallback = true;
    this.router.from = from;
    this.router.to = FALLBACK_MODEL;
    this.router.reason = String(reasonText || "").replace(/\s+/g, " ").slice(0, 500);
    this.router.at = new Date().toISOString();
    this.model = FALLBACK_MODEL;
    const level = effortFromModel(FALLBACK_MODEL);
    if (level) {
      this.effort = level;
      this.effortSource = "model";
    }
    this.modelNote = `auto: ${from} sem créditos; caiu para ${FALLBACK_MODEL}`;
    log(`credit fallback on ${this.id}: ${from} -> ${FALLBACK_MODEL} (${this.router.reason})`);
    const replay = this.turnCount > 1
      ? `[A sessão anterior ficou sem créditos e foi reiniciada no modelo ${FALLBACK_MODEL}; o contexto anterior não está disponível. Refaça a tarefa a partir do estado atual dos arquivos.]\n\n${prompt}`
      : prompt;

    // Drop the failed process without letting its exit handler report an error.
    this.cancelled = true;
    try { this.proc?.kill("SIGKILL"); } catch {}
    this.proc = null;
    this.buf = "";
    this.conversationId = null;
    this.stderrTail = "";
    this.output = "";
    this.streamText = "";
    this.lastTool = null;
    this.toolCalls = [];
    this.activeTools = new Map();
    this.denied = null;
    this.stopReason = null;
    this.error = null;
    this.status = "starting";

    setTimeout(() => {
      if (this.closed || this.status !== "starting" || !prompt) return;
      try {
        this.ensureProcess();
        this.startTurn(replay, { internal: true, keepTurn: true });
      } catch (err) {
        this.fail(err);
      }
    }, 800);
  }

  /**
   * Append a normalized event for the session viewer. Events emitted before
   * the CLI's init supplies the conversation id are buffered and flushed once
   * that id is known.
   */
  appendEvent(event) {
    try {
      appendFileSync(eventsPath(this.conversationId), JSON.stringify(event) + "\n", { mode: 0o600 });
    } catch (err) {
      log("event log write failed:", err.message);
    }
  }

  recordEvent(type, fields = {}) {
    const event = { type, time: Date.now(), ...fields };
    if (!this.conversationId) {
      this.pendingEvents.push(event);
      return;
    }
    this.appendEvent(event);
  }

  flushPendingEvents() {
    if (!this.conversationId || this.pendingEvents.length === 0) return;
    const pending = this.pendingEvents;
    this.pendingEvents = [];
    for (const event of pending) this.appendEvent(event);
  }

  logTurnEnd(kind, detail = "") {
    if (!this.turnActive) return;
    this.turnActive = false;
    const reason = { kind };
    if (detail) reason.message = String(detail).slice(0, 800);
    this.recordEvent("turn/end", { turn: this.turnCount, reason });
  }

  /** Persist the state the out-of-band agy-wait command reads. */
  writeState(extra = {}) {
    if (!this.conversationId) return;
    this.lastStateWriteAt = Date.now();
    try {
      writeJsonAtomic(statePath(this.conversationId), {
        ...this.basePayload(),
        wait_command: `agy-wait ${this.conversationId}`,
        output_file: outputPath(this.conversationId),
        tool_log: toolLogPath(this.conversationId),
        events_file: eventsPath(this.conversationId),
        shim_pid: process.pid,
        agy_pid: this.proc?.pid ?? null,
        updated_at: new Date().toISOString(),
        ...extra,
      });
    } catch (err) {
      log("state write failed:", err.message);
    }
  }

  /** Refresh the state file while tools run, at most once per interval. */
  scheduleStateWrite(minIntervalMs = 2000) {
    if (this.stateWriteTimer) return;
    const wait = Math.max(0, minIntervalMs - (Date.now() - this.lastStateWriteAt));
    if (wait === 0) {
      this.writeState();
      return;
    }
    this.stateWriteTimer = setTimeout(() => {
      this.stateWriteTimer = null;
      this.writeState();
    }, wait);
    this.stateWriteTimer.unref?.();
  }

  clearStateWrite() {
    if (!this.stateWriteTimer) return;
    clearTimeout(this.stateWriteTimer);
    this.stateWriteTimer = null;
  }

  writeOutput() {
    if (!this.conversationId) return;
    try {
      writeFileSync(outputPath(this.conversationId), this.output || this.streamText || "", { mode: 0o600 });
    } catch (err) {
      log("output write failed:", err.message);
    }
  }

  recordTool(entry) {
    if (!this.conversationId) return;
    try {
      appendFileSync(toolLogPath(this.conversationId), JSON.stringify({
        time: new Date().toISOString(),
        session_id: this.id,
        conversation_id: this.conversationId,
        ...entry,
      }) + "\n", { mode: 0o600 });
      this.scheduleStateWrite();
    } catch (err) {
      log("tool log write failed:", err.message);
    }
  }

  toolSummary() {
    const byStatus = {};
    for (const t of this.toolCalls) {
      const status = t.state || "unknown";
      byStatus[status] = (byStatus[status] || 0) + 1;
    }
    const files = [...new Set(this.toolCalls.flatMap((t) => t.paths || []))];
    return {
      count: this.toolCalls.length,
      by_status: byStatus,
      changed_files: files.slice(0, 50),
      changed_files_truncated: files.length > 50,
      log: this.conversationId ? toolLogPath(this.conversationId) : null,
    };
  }

  fail(err) {
    if (this.status === "error") return;
    const message = err?.message || String(err);
    if (this.tryRevisorFallback(message)) return;
    if (this.tryCreditFallback(message)) return;
    this.status = "error";
    this.error = message;
    this.writeOutput();
    this.writeState();
    this.finishTurn();
  }

  finishTurn() {
    // Turno terminou: solta o lock da conversa para a próxima ponte poder usar.
    if (this.turnActive) {
      if (this.status === "idle") this.logTurnEnd("completed");
      else if (this.status === "cancelled" || this.status === "closed") {
        this.logTurnEnd("aborted", this.stopReason || this.status);
      } else this.logTurnEnd("error", this.error || this.stopReason || this.status);
    }
    if (this.status !== "running") this.releaseRevisorLock();
    if (this.turnResolve) {
      const r = this.turnResolve;
      this.turnResolve = null;
      this.turnDone = null;
      r();
    }
    this.scheduleIdleClose();
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Free the agy process after idle; a later send resumes via --conversation. */
  scheduleIdleClose() {
    this.clearIdleTimer();
    if (this.closed || IDLE_TTL_SECONDS <= 0 || this.status === "running") return;
    this.idleTimer = setTimeout(() => {
      if (this.closed || this.status === "running") return;
      log(`idle TTL (${IDLE_TTL_SECONDS}s): closing ${this.id}`);
      this.close();
    }, IDLE_TTL_SECONDS * 1000);
    this.idleTimer.unref?.();
  }

  startTurn(text, { internal = false, keepTurn = false } = {}) {
    if (this.status === "running") throw new Error("session is busy; wait for the current turn");
    this.fallbackActive = false;
    if (!internal) {
      this.emptyRetryUsed = false;
      this.retryNote = null;
    }
    this.clearIdleTimer();
    this.closed = false;
    this.ensureProcess();
    this.currentPrompt = text;
    this.turnCount = (this.turnCount || 0) + 1;
    this.output = "";
    this.streamText = "";
    this.lastTool = null;
    this.toolCalls = [];
    this.activeTools = new Map();
    this.denied = null;
    this.error = null;
    this.stopReason = null;
    this.turnStartedAt = Date.now();
    this.status = "running";
    this.stepTexts = new Map();
    this.stepReasoning = new Map();
    this.turnAssistantLogged = false;
    this.usageLoggedForTurn = false;
    this.turnActive = true;
    this.recordEvent("turn/start", { turn: this.turnCount });
    this.recordEvent("user/message", {
      turn: this.turnCount,
      content: [{ type: "text", text }],
    });
    if (!keepTurn) {
      this.turnDone = new Promise((resolve) => { this.turnResolve = resolve; });
    }
    this.writeState();
    this.proc.stdin.write(JSON.stringify({
      event: "user",
      message: { role: "user", content: text },
    }) + "\n");
  }

  async waitForTurn(seconds, onTick) {
    if (!this.turnDone || seconds <= 0) return;
    const deadline = Date.now() + seconds * 1000;
    while (this.turnDone) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await Promise.race([
        this.turnDone,
        new Promise((r) => setTimeout(r, Math.min(remaining, PROGRESS_INTERVAL_MS))),
      ]);
      if (!this.turnDone || Date.now() >= deadline) return;
      onTick?.(this);
    }
  }

  elapsedSeconds() {
    return this.turnStartedAt ? Math.max(0, Math.round((Date.now() - this.turnStartedAt) / 1000)) : 0;
  }

  basePayload() {
    const p = {
      session_id: this.id,
      conversation_id: this.conversationId,
      status: this.status,
      mode: this.mode,
      cwd: this.cwd,
      model: this.model,
      model_requested: this.modelRequested,
      model_note: this.modelNote,
      router: this.router,
      effort: this.effort,
      effort_source: this.effortSource,
      profile: profileSummary(this.profile),
      closed: this.closed,
      elapsed_seconds: this.elapsedSeconds(),
      stop_reason: this.stopReason,
      last_tool: this.lastTool,
      output_chars: (this.output || this.streamText).length,
      usage: this.usage,
      denied_actions: this.denied,
      error: this.error,
      empty_retry_used: this.emptyRetryUsed,
      retry_note: this.retryNote,
      revisor: this.revisor || undefined,
      revisor_backend: this.revisor ? (this.backend || "agy") : undefined,
      context_tokens: this.revisor ? this.contextTokens : undefined,
      context_limit: this.revisor ? this.contextLimit : undefined,
      compactions: this.revisor ? this.compactions : undefined,
      compacting: this.revisor ? this.compacting : undefined,
      last_compaction: this.revisor ? this.lastCompaction : undefined,
      wait_command: this.conversationId ? `agy-wait ${this.conversationId}` : null,
      state_file: this.conversationId ? statePath(this.conversationId) : null,
    };
    if (this.mode === "read-only" && ALLOW_READONLY_COMMANDS) {
      p.commands_note = "read-only: comandos liberados (leitura), escrita barrada pelo bwrap";
    }
    if (this.modeRequested !== this.mode) {
      p.mode_requested = this.modeRequested;
      p.mode_note = "AGY_ALLOW_WRITE=0: write access is disabled by the orchestrator; ran read-only";
    }
    return p;
  }

  statusPayload() {
    const p = this.basePayload();
    p.has_result = this.output.length > 0 || this.streamText.length > 0;
    if (this.status !== "running") {
      const text = this.output || this.streamText;
      if (text.length > 0) {
        const max = 400;
        p.output_preview = text.length > max ? text.slice(0, max) : text;
        if (text.length > max) p.output_preview_truncated = true;
      }
    }
    return p;
  }

  resultPayload(maxChars = 20_000) {
    const p = this.basePayload();
    const text = this.output || this.streamText;
    p.output = text.length > maxChars ? text.slice(0, maxChars) : text;
    p.truncated = text.length > maxChars;
    const tools = this.toolSummary();
    p.tool_calls_count = tools.count;
    p.tool_calls_by_status = tools.by_status;
    p.changed_files = tools.changed_files;
    p.changed_files_truncated = tools.changed_files_truncated;
    p.tool_log = tools.log;
    p.has_result = text.length > 0;
    return p;
  }

  cancel() {
    this.cancelled = true;
    this.clearStateWrite();
    try { this.proc?.kill("SIGKILL"); } catch {}
    try { this.codexRun?.cancel(); } catch {}
    this.proc = null;
    this.status = "cancelled";
    this.stopReason = "cancelled";
    this.writeOutput();
    this.writeState();
    this.finishTurn();
  }

  releaseRevisorLock() {
    if (!this.revisorLock) return;
    const lock = this.revisorLock;
    this.revisorLock = null;
    try { lock.release(); } catch {}
  }

  close() {
    this.releaseRevisorLock();
    this.closed = true;
    this.clearIdleTimer();
    this.clearStateWrite();
    this.cancelled = true;
    this.status = "closed";
    this.stopReason = "closed";
    this.writeOutput();
    this.writeState();
    try { this.proc?.kill("SIGKILL"); } catch {}
    try { this.codexRun?.cancel(); } catch {}
    this.proc = null;
    this.finishTurn();
  }
}


/* ------------------------------------------------------------------ */
/* Revisor fallback: Codex CLI (quando o Neon fica sem cota)          */
/* ------------------------------------------------------------------ */

function buildRevisorCodexSeed({ key, prompt, alreadySeeded = false }) {
  const fork = readRevisorForks()[key] || {};
  const threadId = fork.codex_thread_id || null;
  if (threadId) return { threadId, input: String(prompt) };
  const note = `[Fallback do revisor: o modelo primário está sem cota; esta conversa está rodando em ${REVISOR_FALLBACK_MODEL} (effort ${REVISOR_FALLBACK_EFFORT})${fork.conversation_id ? "; o histórico anterior com o Neon não está disponível aqui" : ""}. Use o handoff e a mensagem atual.]`;
  const handoff = revisorHandoff();
  const base = alreadySeeded
    ? String(prompt)
    : `${handoff ? handoff + "\n\n---\n\n" : ""}${String(prompt)}`;
  return { threadId: null, input: `${note}\n\n${base}` };
}

/**
 * Roda um turno do revisor no `codex exec` (modelo/effort de fallback) e
 * resolve com { ok, text, error, usage, threadId }. O thread_id é persistido
 * pelo caller em forks.json para os próximos turnos usarem `exec resume`.
 */
function runCodexRevisorTurn({ key, prompt, cwd, mode, alreadySeeded = false, onThreadId }) {
  const { threadId: initialThreadId, input } = buildRevisorCodexSeed({ key, prompt, alreadySeeded });
  let threadId = initialThreadId;
  const args = ["exec"];
  if (initialThreadId) args.push("resume", initialThreadId);
  args.push("--json", "--skip-git-repo-check");
  const sandbox = mode === "workspace-write" ? "workspace-write" : "read-only";
  args.push("-c", `sandbox_mode="${sandbox}"`);
  args.push("-c", 'approval_policy="never"');
  if (REVISOR_FALLBACK_MODEL) args.push("-m", REVISOR_FALLBACK_MODEL);
  if (REVISOR_FALLBACK_EFFORT) args.push("-c", `model_reasoning_effort="${REVISOR_FALLBACK_EFFORT}"`);
  args.push("-");

  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  let settled = false;
  let buf = "";
  let stderr = "";
  let text = "";
  let usage = null;
  let error = null;
  let child;
  try {
    child = spawn(CODEX, args, {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    resolvePromise({ ok: false, text: "", error: err.message || String(err), usage: null, threadId });
    return { promise, cancel: () => {}, pid: null };
  }
  const finish = (result) => {
    if (settled) return;
    settled = true;
    resolvePromise(result);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === "thread.started" && ev.thread_id) {
        threadId = ev.thread_id;
        try { onThreadId?.(threadId); } catch {}
      } else if (ev.type === "item.completed" && ev.item) {
        if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
          text += (text ? "\n" : "") + ev.item.text;
        } else if (ev.item.type === "error") {
          error = ev.item.message || error || "codex item error";
        }
      } else if (ev.type === "turn.completed" && ev.usage) {
        const u = ev.usage;
        usage = {
          input_tokens: u.input_tokens || 0,
          output_tokens: u.output_tokens || 0,
          total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0),
          cache_read_tokens: u.cached_input_tokens || 0,
          reasoning_tokens: u.reasoning_output_tokens || 0,
        };
      } else if (ev.type === "turn.failed") {
        error = ev.error?.message || ev.message || error || "codex turn failed";
      } else if (ev.type === "error") {
        error = ev.message || ev.error?.message || error || "codex error";
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  try { child.stdin.on("error", () => {}); } catch {}
  child.on("error", (err) => {
    finish({ ok: false, text, error: err.message || String(err), usage, threadId });
  });
  child.on("close", (code, signal) => {
    if (settled) return;
    let err = error;
    if (!err && code !== 0) err = stderr.trim().slice(-500) || `codex exited (code=${code} signal=${signal})`;
    if (!err && !text.trim()) err = "codex returned empty text";
    finish({
      ok: !err && Boolean(text.trim()),
      text: text.trim(),
      error: err || null,
      usage,
      threadId,
      exitCode: code,
    });
  });
  try {
    child.stdin.write(input);
    child.stdin.end();
  } catch {}
  return {
    promise,
    pid: child.pid,
    cancel: () => { settled = true; try { child.kill("SIGKILL"); } catch {} },
  };
}

class CodexRevisorSession {
  constructor({ key, cwd, mode, modeRequested, profile = null, fork = null }) {
    this.id = `g${SESSION_PREFIX}-${nextSession++}`;
    this.backend = "codex";
    this.kind = "codex-revisor";
    this.revisor = true;
    this.revisorKey = key;
    this.mode = mode;
    this.modeRequested = modeRequested || mode;
    this.cwd = cwd;
    this.profile = profile;
    this.model = REVISOR_FALLBACK_MODEL;
    this.modelRequested = REVISOR_FALLBACK_MODEL;
    this.modelNote = `fallback do revisor: ${REVISOR_MODEL || "modelo da conversa"} sem cota; usando ${REVISOR_FALLBACK_MODEL} (effort ${REVISOR_FALLBACK_EFFORT})`;
    this.effort = REVISOR_FALLBACK_EFFORT;
    this.effortSource = "fallback-model";
    this.router = null;
    this.conversationId = fork?.conversation_id || null;
    this.codexThreadId = fork?.codex_thread_id || null;
    this.contextLimit = REVISOR_CONTEXT_LIMIT;
    this.contextTokens = this.conversationId ? Number(readRevisorState(this.conversationId).context_tokens || 0) : 0;
    this.compactions = this.conversationId ? Number(readRevisorState(this.conversationId).compactions || 0) : 0;
    this.lastCompaction = this.conversationId ? readRevisorState(this.conversationId).last_compaction ?? null : null;
    this.compacting = false;
    this.status = "idle";
    this.permissionMode = null;
    this.output = "";
    this.streamText = "";
    this.usage = null;
    this.error = null;
    this.stopReason = null;
    this.denied = null;
    this.lastTool = null;
    this.toolCalls = [];
    this.turnCount = 0;
    this.currentPrompt = null;
    this.turnStartedAt = null;
    this.turnDone = null;
    this.turnResolve = null;
    this.cancelled = false;
    this.closed = false;
    this.revisorLock = null;
    this.turnActive = false;
    this.codexRun = null;
  }

  elapsedSeconds() {
    return this.turnStartedAt ? Math.max(0, Math.round((Date.now() - this.turnStartedAt) / 1000)) : 0;
  }

  toolSummary() {
    return { count: 0, by_status: {}, changed_files: [], changed_files_truncated: false, log: null };
  }

  stateId() {
    return this.conversationId || this.codexThreadId || this.id;
  }

  basePayload() {
    return {
      session_id: this.id,
      conversation_id: this.conversationId,
      codex_thread_id: this.codexThreadId || undefined,
      status: this.status,
      mode: this.mode,
      cwd: this.cwd,
      model: this.model,
      model_requested: this.modelRequested,
      model_note: this.modelNote,
      router: this.router,
      effort: this.effort,
      effort_source: this.effortSource,
      profile: profileSummary(this.profile),
      closed: this.closed,
      elapsed_seconds: this.elapsedSeconds(),
      stop_reason: this.stopReason,
      last_tool: this.lastTool,
      output_chars: (this.output || this.streamText).length,
      usage: this.usage,
      denied_actions: this.denied,
      error: this.error,
      revisor: true,
      revisor_backend: "codex",
      context_tokens: this.contextTokens,
      context_limit: this.contextLimit,
      compactions: this.compactions,
      compacting: this.compacting,
      last_compaction: this.lastCompaction,
      wait_command: null,
      state_file: statePath(this.stateId()),
    };
  }

  statusPayload() {
    const p = this.basePayload();
    p.has_result = this.output.length > 0 || this.streamText.length > 0;
    if (this.status !== "running") {
      const text = this.output || this.streamText;
      if (text.length > 0) {
        const max = 400;
        p.output_preview = text.length > max ? text.slice(0, max) : text;
        if (text.length > max) p.output_preview_truncated = true;
      }
    }
    return p;
  }

  resultPayload(maxChars = 20_000) {
    const p = this.basePayload();
    const text = this.output || this.streamText;
    p.output = text.length > maxChars ? text.slice(0, maxChars) : text;
    p.truncated = text.length > maxChars;
    p.tool_calls_count = 0;
    p.tool_calls_by_status = {};
    p.changed_files = [];
    p.changed_files_truncated = false;
    p.tool_log = null;
    p.has_result = text.length > 0;
    return p;
  }

  writeOutput() {
    const id = this.conversationId || this.codexThreadId;
    if (!id) return;
    try {
      writeFileSync(outputPath(id), this.output || this.streamText || "", { mode: 0o600 });
    } catch (err) {
      log("output write failed:", err.message);
    }
  }

  writeState() {
    const id = this.stateId();
    if (!id) return;
    try {
      writeJsonAtomic(statePath(id), {
        ...this.basePayload(),
        wait_command: `agy-wait ${id}`,
        output_file: outputPath(id),
        tool_log: toolLogPath(id),
        events_file: eventsPath(id),
        shim_pid: process.pid,
        agy_pid: this.codexRun?.pid ?? null,
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      log("state write failed:", err.message);
    }
  }

  startTurn(text) {
    if (this.status === "running") throw new Error("session is busy; wait for the current turn");
    this.closed = false;
    this.cancelled = false;
    this.currentPrompt = text;
    this.turnCount += 1;
    this.output = "";
    this.streamText = "";
    this.usage = null;
    this.error = null;
    this.stopReason = null;
    this.denied = null;
    this.turnStartedAt = Date.now();
    this.status = "running";
    this.turnActive = true;
    this.turnDone = new Promise((resolve) => { this.turnResolve = resolve; });
    try {
      updateRevisorFork(this.revisorKey, { primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS });
    } catch (err) { log("revisor fork update failed:", err.message); }
    const key = this.revisorKey;
    const run = runCodexRevisorTurn({
      key,
      prompt: text,
      cwd: this.cwd,
      mode: this.mode,
      alreadySeeded: false,
      onThreadId: (tid) => {
        if (!tid) return;
        this.codexThreadId = tid;
        try {
          updateRevisorFork(key, {
            codex_thread_id: tid,
            primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS,
          });
        } catch (err) { log("revisor fork update failed:", err.message); }
      },
    });
    this.codexRun = run;
    run.promise.then((r) => {
      if (this.cancelled || this.closed) { this.finishTurn(); return; }
      this.codexThreadId = r.threadId || this.codexThreadId;
      this.output = r.text || "";
      this.streamText = this.output;
      this.usage = r.usage || null;
      if (r.ok && this.output.trim()) {
        this.status = "idle";
        this.error = null;
      } else {
        this.status = "error";
        this.error = r.error || "codex revisor fallback failed";
        this.stopReason = "fallback_error";
      }
      if (this.codexThreadId) {
        try {
          updateRevisorFork(key, {
            codex_thread_id: this.codexThreadId,
            primary_down_until: Date.now() + REVISOR_FALLBACK_TTL_MS,
          });
        } catch (err) { log("revisor fork update failed:", err.message); }
      }
      this.writeOutput();
      this.writeState();
      this.finishTurn();
    }).catch((err) => {
      if (this.cancelled || this.closed) { this.finishTurn(); return; }
      this.status = "error";
      this.error = err?.message || String(err);
      this.stopReason = "fallback_error";
      this.writeOutput();
      this.writeState();
      this.finishTurn();
    });
    this.writeState();
  }

  async waitForTurn(seconds, onTick) {
    if (!this.turnDone || seconds <= 0) return;
    const deadline = Date.now() + seconds * 1000;
    while (this.turnDone) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await Promise.race([
        this.turnDone,
        new Promise((r) => setTimeout(r, Math.min(remaining, PROGRESS_INTERVAL_MS))),
      ]);
      if (!this.turnDone || Date.now() >= deadline) return;
      onTick?.(this);
    }
  }

  releaseRevisorLock() {
    if (!this.revisorLock) return;
    const lock = this.revisorLock;
    this.revisorLock = null;
    try { lock.release(); } catch {}
  }

  finishTurn() {
    if (this.turnActive) {
      this.turnActive = false;
    }
    if (this.status !== "running") this.releaseRevisorLock();
    if (this.turnResolve) {
      const r = this.turnResolve;
      this.turnResolve = null;
      this.turnDone = null;
      r();
    }
  }

  cancel() {
    this.cancelled = true;
    try { this.codexRun?.cancel(); } catch {}
    this.status = "cancelled";
    this.stopReason = "cancelled";
    this.writeOutput();
    this.writeState();
    this.finishTurn();
  }

  close() {
    this.releaseRevisorLock();
    this.closed = true;
    this.cancelled = true;
    this.status = "closed";
    this.stopReason = "closed";
    try { this.codexRun?.cancel(); } catch {}
    this.writeOutput();
    this.writeState();
    this.finishTurn();
  }
}

/* ------------------------------------------------------------------ */
/* Tools                                                             */
/* ------------------------------------------------------------------ */

const sessions = new Map();

function clampWait(explicit, fallback, max) {
  const n = Number(explicit ?? fallback);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(n, max));
}

function resolveCwd(raw) {
  const requested = raw ? path.resolve(raw) : WORKSPACE;
  let real;
  try { real = realpathSync(requested); }
  catch { throw new Error(`cwd does not exist: ${requested}`); }
  const root = realpathSync(WORKSPACE);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error(`cwd must be inside ${root}`);
  }
  return real;
}

function normalizeMode(raw) {
  return raw === "read-only" ? "read-only" : "workspace-write";
}

function normalizeModel(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MODEL;
  const wanted = String(raw).trim();
  if (wanted === AUTO_MODEL) return AUTO_MODEL;
  // Fixed level per family, but the id itself always comes from `agy models`:
  // the catalog follows the signed-in account and the versioned names change
  // (claude-sonnet-5-5-* became claude-sonnet-4-6, Hydrogen disappeared...).
  if (/^claude-sonnet(?:-|$)/.test(wanted)) return familyModel(wanted, "claude-sonnet", PRIMARY_MODEL);
  if (/^gemini-4-argon(?:-|$)/.test(wanted)) return familyModel(wanted, "gemini-4-argon", "gemini-4-argon-high");
  // Gemini 4 families where the caller picks the level per task: the suffix
  // wins, and a bare id falls back to high.
  const leveled = /^gemini-4-(hydrogen|neon)(?:-(low|medium|high|xhigh))?$/.exec(wanted);
  if (leveled) {
    const family = `gemini-4-${leveled[1]}`;
    return familyModel(`${family}-${leveled[2] ?? "high"}`, family, `${family}-high`);
  }
  const carbon = /^gemini-4-carbon(?:-(low|medium|high|xhigh))?$/.exec(wanted);
  if (carbon) {
    return familyModel(`gemini-4-carbon-${carbon[1] ?? "high"}`, "gemini-4-carbon", "gemini-4-carbon-high");
  }
  if (/^gemini-3\.8-flash(?:-|$)/.test(wanted)) return familyModel(wanted, "gemini-3.8-flash", "gemini-3.8-flash-high");
  // Unrecognized id: pass it through so assertModelAvailable can say what the
  // account offers. Silently routing it to "auto" would run the wrong model.
  return wanted;
}

function normalizeEffort(raw) {
  return EFFORTS.includes(raw) ? raw : DEFAULT_EFFORT;
}

function effortFromModel(model) {
  const match = /-(low|medium|high|xhigh)$/.exec(model || "");
  return match ? match[1] : null;
}

function sendProgress(progressToken, session, label) {
  if (progressToken === undefined || progressToken === null) return;
  const elapsed = session.elapsedSeconds();
  const last = session.lastTool?.name ? ` last_tool=${session.lastTool.name}` : "";
  mcpSend({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress: elapsed,
      message: `${label}: session ${session.id} running ${elapsed}s${last}`,
    },
  });
}

async function createSession(args, { conversationId = null, revisor = false, newConversation = false, revisorKey = null } = {}) {
  const modeRequested = normalizeMode(args.mode);
  let mode = modeRequested;
  if (mode === "workspace-write" && !ALLOW_WRITE) {
    mode = "read-only";
    log("workspace-write requested but AGY_ALLOW_WRITE=0; downgrading to read-only");
  }
  const cwd = resolveCwd(args.cwd);
  if (revisor) {
    // Conversa fixa: sem --model/--effort, sem roteamento automático.
    const profile = normalizeProfile(args.profile, cwd);
    const session = new AgySession({
      mode,
      modeRequested,
      cwd,
      model: REVISOR_MODEL,
      modelRequested: null,
      modelNote: REVISOR_MODEL
        ? `modelo fixo do fork: ${REVISOR_MODEL}`
        : "fixo da conversa: send_revisor não aceita model/effort",
      effort: REVISOR_MODEL ? effortFromModel(REVISOR_MODEL) : null,
      effortSource: REVISOR_MODEL ? "fixed-model" : "fixed",
      conversationId: newConversation ? null : (conversationId || REVISOR_CONVERSATION),
      profile,
      revisor: true,
      revisorKey,
      revisorSeededPrompt: Boolean(newConversation),
    });
    sessions.set(session.id, session);
    try {
      session.spawnProcess();
      await new Promise((r) => setTimeout(r, 800));
      session.startTurn(applyProfilePrompt(String(args.prompt), profile));
      return session;
    } catch (err) {
      sessions.delete(session.id);
      session.close();
      throw err;
    }
  }
  const requestedModel = normalizeModel(args.model);
  const autoRoute = requestedModel === AUTO_MODEL;
  let model = autoRoute ? PRIMARY_MODEL : requestedModel;
  if (autoRoute) {
    // The configured primary may be gone after an account switch; auto must
    // degrade to something the account actually offers, never to a dead id.
    const catalog = modelCatalog();
    const preferred = pickAvailable([PRIMARY_MODEL, FALLBACK_MODEL]);
    if (preferred) {
      model = preferred;
    } else if (catalog && catalog.size > 0) {
      model = [...catalog].find((id) => /^gemini-.+-(high|xhigh)$/.test(id)) ?? [...catalog][0];
    }
  } else {
    assertModelAvailable(model);
  }
  const router = autoRoute
    ? { mode: "auto", primary: model, configured_primary: PRIMARY_MODEL, fallback: FALLBACK_MODEL, used_fallback: false }
    : null;
  let modelNote = null;
  if (autoRoute) {
    modelNote = model === PRIMARY_MODEL
      ? `auto: tenta ${PRIMARY_MODEL}; cai para ${FALLBACK_MODEL} se os créditos acabarem`
      : `auto: ${PRIMARY_MODEL} indisponível nesta conta; usando ${model}`;
  } else if (args.model && args.model !== requestedModel) {
    modelNote = `model ${args.model} normalized to ${requestedModel} (fixed level per family; Hydrogen accepts low/medium/high/xhigh)`;
  }
  const modelLevel = effortFromModel(model);
  const effort = modelLevel || normalizeEffort(args.effort);
  const effortSource = modelLevel ? "model" : (args.effort !== undefined ? "argument" : "default");
  const profile = normalizeProfile(args.profile, cwd);
  const session = new AgySession({ mode, modeRequested, cwd, model, modelRequested: requestedModel, modelNote, router, effort, effortSource, conversationId, profile });
  sessions.set(session.id, session);
  try {
    session.spawnProcess();
    // Wait briefly for the init event / session bootstrap.
    await new Promise((r) => setTimeout(r, 800));
    session.startTurn(applyProfilePrompt(String(args.prompt), profile));
    return session;
  } catch (err) {
    sessions.delete(session.id);
    session.close();
    throw err;
  }
}

function truncateText(text, max = 20_000) {
  return text.length > max ? text.slice(0, max) + "\n…[truncated]" : text;
}

function runCommandCapture(command, cwd, timeoutSeconds = 600) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timer = null;
    let settled = false;
    const finish = (exitCode, timedOut = false, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        command,
        exit_code: exitCode,
        timed_out: timedOut,
        stdout: truncateText(stdout),
        stderr: truncateText(stderr || spawnError || ""),
        duration_ms: Date.now() - started,
      });
    };
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => finish(127, false, err.message));
    child.on("exit", (code, signal) => finish(code ?? (signal ? 128 : 1)));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(124, true);
    }, Math.max(1, timeoutSeconds) * 1000);
  });
}

async function verifySession(session, options, progressToken, label) {
  const command = String(options.command || "").trim();
  if (!command) return null;
  const retries = Math.max(0, Math.min(Number(options.retries) || 0, 5));
  const timeout = Math.max(1, Math.min(Number(options.timeout) || 600, 3600));
  const wait = Math.max(1, Math.min(Number(options.wait) || DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS));
  const attempts = [];

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (session.status === "running") {
      await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, `${label}: wait`));
    }
    if (session.status === "running") {
      return { command, ok: false, pending: true, exit_code: attempts.at(-1)?.exit_code ?? null, attempts, note: "session still running; call agy_verify again or agy_wait" };
    }
    if (session.status !== "idle") {
      return { command, ok: false, exit_code: attempts.at(-1)?.exit_code ?? null, attempts, note: `session status=${session.status}` };
    }
    const result = await runCommandCapture(command, session.cwd, timeout);
    attempts.push(result);
    if (result.exit_code === 0) {
      return { command, ok: true, exit_code: 0, attempts };
    }
    if (attempt === retries) {
      return { command, ok: false, exit_code: result.exit_code, attempts };
    }
    session.startTurn(
      `A verificação automática falhou (exit ${result.exit_code}). Corrija e termine o trabalho.\n` +
      `Comando: ${command}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return { command, ok: false, attempts };
}

async function toolStart(args, progressToken) {
  const session = await createSession(args);
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, "agy_start"));
  let verification = null;
  if (args.verify_command) {
    verification = wait > 0
      ? await verifySession(session, {
        command: args.verify_command,
        retries: args.verify_retries,
        timeout: args.verify_timeout_seconds,
        wait,
      }, progressToken, "agy_start: verify")
      : { command: args.verify_command, pending: true, note: "set wait_seconds>0 or call agy_verify after the turn" };
  }
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  if (verification) payload.verification = verification;
  return payload;
}

/**
 * send_revisor: cada CHAMADOR (key) tem a sua própria conversa de revisor.
 * A primeira chamada cria uma conversa nova semeada com o handoff da conversa
 * base (agy não permite fork real: o histórico vive no backend, não no .db);
 * as seguintes continuam aquela conversa via agy_send. Modelo/effort seguem
 * fixos e não são aceitos.
 */
async function sendRevisorAgyTurn(args, key, fork, progressToken) {
  const conversationId = fork?.conversation_id;
  const live = [...sessions.values()].find(
    (s) => s.revisor && s.backend !== "codex" && !s.closed && s.conversationId === conversationId,
  );
  const lock = live?.revisorLock || acquireRevisorLock(REVISOR_CONVERSATION);
  if (lock.busy) {
    return {
      session_id: null,
      conversation_id: conversationId || REVISOR_CONVERSATION,
      status: "busy",
      mode: args.mode ? normalizeMode(args.mode) : null,
      revisor: true,
      busy: true,
      lock_file: lock.path,
      note:
        "revisor em uso por outra sessão (pid " + (lock.owner?.pid ?? "?") +
        " desde " + (lock.owner?.started_at ?? "?") + "); a mensagem NÃO foi enfileirada",
    };
  }
  if (live && live.status === "running") {
    live.revisorKey = key;
    if (!live.revisorLock) live.revisorLock = lock;
    else lock.release?.();
    return { ...live.statusPayload(), busy: true, note: "a turn is still in flight; this message was NOT queued." };
  }
  let session = live;
  try {
    if (!session) {
      session = await createSession(
        { cwd: args.cwd, mode: args.mode, profile: args.profile, prompt: String(args.prompt) },
        { conversationId, revisor: true, revisorKey: key },
      );
    } else {
      session.revisorKey = key;
      session.startTurn(String(args.prompt));
    }
  } catch (err) {
    if (!live?.revisorLock) lock.release?.();
    throw err;
  }
  if (!session.revisorLock) session.revisorLock = lock;
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, "send_revisor"));
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  payload.revisor_key = key;
  payload.revisor_conversation = conversationId;
  payload.revisor_forked = false;
  return payload;
}

async function sendRevisorCodex(args, key, fork, progressToken) {
  const prompt = String(args.prompt);
  const live = [...sessions.values()].find(
    (s) => s.revisor && s.kind === "codex-revisor" && s.revisorKey === key && !s.closed,
  );
  const lock = live?.revisorLock || acquireRevisorLock(REVISOR_CONVERSATION);
  if (lock.busy) {
    return {
      session_id: null,
      conversation_id: fork?.conversation_id || null,
      status: "busy",
      mode: args.mode ? normalizeMode(args.mode) : null,
      revisor: true,
      revisor_backend: "codex",
      busy: true,
      lock_file: lock.path,
      note:
        "revisor em uso por outra sessão (pid " + (lock.owner?.pid ?? "?") +
        " desde " + (lock.owner?.started_at ?? "?") + "); a mensagem NÃO foi enfileirada",
    };
  }
  if (live && live.status === "running") {
    if (!live.revisorLock) live.revisorLock = lock;
    else lock.release?.();
    return { ...live.statusPayload(), busy: true, note: "a turn is still in flight; this message was NOT queued." };
  }
  let session = live;
  const created = !session;
  try {
    if (created) {
      const cwd = resolveCwd(args.cwd);
      const modeRequested = normalizeMode(args.mode);
      let mode = modeRequested;
      if (mode === "workspace-write" && !ALLOW_WRITE) mode = "read-only";
      const profile = normalizeProfile(args.profile, cwd);
      session = new CodexRevisorSession({ key, cwd, mode, modeRequested, profile, fork });
      sessions.set(session.id, session);
    }
    session.startTurn(prompt);
  } catch (err) {
    if (created && session) sessions.delete(session.id);
    if (!live?.revisorLock) lock.release?.();
    throw err;
  }
  if (!session.revisorLock) session.revisorLock = lock;
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, "send_revisor"));
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  payload.revisor_key = key;
  payload.revisor_conversation = fork?.conversation_id || session.codexThreadId || null;
  payload.revisor_forked = false;
  payload.revisor_backend = "codex";
  return payload;
}

async function toolSendRevisor(args, progressToken) {
  if (args.model !== undefined || args.effort !== undefined) {
    throw new Error(
      "send_revisor: model e effort são fixos nesta conversa e não podem ser alterados; " +
      "remova os campos (use agy_start para um agente novo).",
    );
  }
  if (!args.prompt || !String(args.prompt).trim()) throw new Error("prompt is required");
  const key = revisorKey(args);
  const forks = readRevisorForks();
  const fork = forks[key];

  // Fallback ativo (Codex) para esta key: a cota do modelo primário acabou.
  if (fork?.primary_down_until && Date.now() < Number(fork.primary_down_until) && REVISOR_FALLBACK_MODEL) {
    return sendRevisorCodex(args, key, fork, progressToken);
  }

  if (fork?.conversation_id) {
    const payload = await sendRevisorAgyTurn(args, key, fork, progressToken);
    if (payload && payload.revisor_backend !== "codex" && payload.status === "idle" && fork.primary_down_until) {
      try { updateRevisorFork(key, { primary_down_until: 0 }); } catch {}
    }
    return payload;
  }

  // Primeiro uso desta key: conversa nova, semeada com o handoff.
  if (revisorPending.has(key)) {
    // Outra chamada da mesma key já está criando o fork: espera e refaz o
    // roteamento com o estado atualizado (agy ou fallback Codex).
    await revisorPending.get(key).catch(() => null);
    return toolSendRevisor(args, progressToken);
  }
  const handoff = revisorHandoff();
  const seeded = handoff ? `${handoff}\n\n---\n\n${String(args.prompt)}` : String(args.prompt);
  const creation = (async () => {
    const session = await createSession(
      { ...args, prompt: seeded },
      { revisor: true, newConversation: true, revisorKey: key },
    );
    const conversationId = await waitForConversation(session);
    if (conversationId) {
      updateRevisorFork(key, {
        conversation_id: conversationId,
        base: REVISOR_CONVERSATION,
        created_at: readRevisorForks()[key]?.created_at || new Date().toISOString(),
      });
    }
    return { session, conversationId };
  })();
  revisorPending.set(key, creation.then((r) => r.conversationId || r.session?.codexThreadId || null).catch(() => null));
  let created;
  try {
    created = await creation;
  } finally {
    revisorPending.delete(key);
  }
  const { session, conversationId } = created;
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, "send_revisor"));
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  payload.revisor_key = key;
  payload.revisor_conversation = conversationId || payload.codex_thread_id || null;
  payload.revisor_forked = true;
  payload.revisor_handoff = handoff ? "usado" : "ausente (crie ~/.local/state/agy-mcp/revisor/handoff.md)";
  return payload;
}

/**
 * Reattach to a persisted agy conversation with --conversation and send the
 * first prompt of the new process. The gN aliases are in-memory; the UUID
 * survives in agy's conversation store.
 */
async function toolResume(args, progressToken) {
  const conversationId = String(args.conversation_id || "").trim();
  if (!conversationId) throw new Error("conversation_id is required");
  if (!args.prompt || !String(args.prompt).trim()) throw new Error("prompt is required");
  const session = await createSession(args, { conversationId });
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await session.waitForTurn(wait, (s) => sendProgress(progressToken, s, "agy_resume"));
  let verification = null;
  if (args.verify_command) {
    verification = wait > 0
      ? await verifySession(session, {
        command: args.verify_command,
        retries: args.verify_retries,
        timeout: args.verify_timeout_seconds,
        wait,
      }, progressToken, "agy_resume: verify")
      : { command: args.verify_command, pending: true, note: "set wait_seconds>0 or call agy_verify after the turn" };
  }
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  if (verification) payload.verification = verification;
  return payload;
}

async function toolVerify(args, progressToken) {
  const session = needSession(args.session_id);
  const verification = await verifySession(session, {
    command: args.command,
    retries: args.retries,
    timeout: args.timeout_seconds,
    wait: clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
  }, progressToken, "agy_verify");
  const payload = session.status !== "running" ? session.resultPayload() : session.statusPayload();
  payload.verification = verification;
  return payload;
}

/** Start every task concurrently, in one call, so N agents really run together. */
async function toolStartMany(args) {
  const tasks = Array.isArray(args.tasks) ? args.tasks : [];
  if (tasks.length === 0) throw new Error("tasks must be a non-empty array");
  if (tasks.length > 12) throw new Error("at most 12 tasks per call (each one is a bwrap+agy process)");
  for (const [i, task] of tasks.entries()) {
    if (!task || typeof task.prompt !== "string" || !task.prompt.trim()) {
      throw new Error(`tasks[${i}].prompt is required`);
    }
  }
  const started = await Promise.all(tasks.map(async (task, index) => {
    try {
      const s = await createSession(task);
      return { index, ok: true, ...s.statusPayload() };
    } catch (err) {
      return { index, ok: false, error: err?.message || String(err) };
    }
  }));
  const ids = started.filter((x) => x.ok).map((x) => x.session_id);
  if (ids.length === 0) {
    return { sessions: started, started: 0, error: "no session could be started" };
  }
  return {
    sessions: started,
    started: ids.length,
    session_ids: ids,
    next: `agy_wait_all(session_ids=${JSON.stringify(ids)}, wait_seconds=${DEFAULT_WAIT_SECONDS})`,
  };
}

/** Record alias → conversation id as soon as the CLI reports the conversation. */
function recordAlias(session) {
  if (!session?.conversationId) return;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(
      ALIAS_INDEX,
      JSON.stringify({
        alias: session.id,
        conversation_id: session.conversationId,
        cwd: session.cwd,
        mode: session.mode,
        shim_pid: process.pid,
        at: new Date().toISOString(),
      }) + "\n",
      { mode: 0o600 },
    );
  } catch (err) {
    log("alias index write failed:", err.message);
  }
}

/** Newest index row for a label (alias or conversation id), or null. */
function lookupAliasIndex(label) {
  const key = String(label ?? "").trim().toLowerCase();
  if (!key) return null;
  let lines;
  try {
    lines = readFileSync(ALIAS_INDEX, "utf8").split("\n");
  } catch {
    return null;
  }
  let hit = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (String(row.alias).toLowerCase() === key || String(row.conversation_id).toLowerCase() === key) hit = row;
  }
  return hit;
}

const isConversationId = (id) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id ?? "").trim());

/** Live session by alias or by durable conversation id. */
function findLiveSession(id) {
  const key = String(id ?? "").trim();
  if (!key) return undefined;
  const direct = sessions.get(key);
  if (direct) return direct;
  const lower = key.toLowerCase();
  for (const s of sessions.values()) {
    if (String(s.conversationId || "").toLowerCase() === lower) return s;
  }
  return undefined;
}

/** Everything still knowable about a conversation that is not live here. */
function describeMissingSession(id) {
  const row = lookupAliasIndex(id);
  const conversationId = row?.conversation_id || (isConversationId(id) ? String(id).trim() : null);
  if (!conversationId) return { conversation_id: null };
  const info = {
    conversation_id: conversationId,
    cwd: row?.cwd || null,
    mode: row?.mode || null,
    profile: null,
    known_alias: row?.alias || null,
  };
  try {
    const state = JSON.parse(readFileSync(statePath(conversationId), "utf8"));
    info.cwd = state.cwd || info.cwd;
    info.mode = state.mode || info.mode;
    info.profile = state.profile || info.profile;
  } catch {}
  return info;
}

/**
 * Resolve a session id, accepting the live `sN` alias or the durable
 * conversation id.
 *
 * Inside one bridge process an idle-closed session still answers (the object
 * survives and startTurn respawns with `--conversation`). What does NOT survive
 * is the alias: it is minted per process, so after a restart the caller is left
 * with a bare "unknown session_id" unless the error points at the conversation
 * id and the way back.
 */
function needSession(id) {
  const live = findLiveSession(id);
  if (live) return live;

  const info = describeMissingSession(id);
  const lines = [
    `unknown session_id: ${id}`,
    "An alias (sN) lives only inside the bridge process that minted it: it dies when the bridge restarts. The conversation_id is durable.",
  ];
  if (info.conversation_id) {
    lines.push(
      `"${id}"${info.known_alias && info.known_alias !== id ? ` (alias of ${info.known_alias})` : ""} is conversation_id ${info.conversation_id}${info.cwd ? ` — cwd ${info.cwd}` : ""}.`,
      `Recover it with: agy_resume(conversation_id="${info.conversation_id}"${info.cwd ? `, cwd="${info.cwd}"` : ""}, prompt="<your next message>")`,
      "agy_send also accepts that conversation_id directly and reattaches by itself.",
    );
  } else {
    lines.push(
      `No alias index entry for "${id}". List persisted conversations with agy_conversations() and resume one by its conversation_id.`,
    );
  }
  const liveIds = [...sessions.values()].map((s) => `${s.id}${s.status === "running" ? " (running)" : ""}`);
  lines.push(liveIds.length ? `Live now in this process: ${liveIds.join(", ")}` : "No live sessions in this process.");
  throw new Error(lines.join("\n"));
}

async function toolConversations(args) {
  const cwd = args.cwd ? resolveCwd(args.cwd) : null;
  const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (err) {
    throw new Error("node:sqlite is unavailable: " + err.message);
  }
  const dbPath = path.join(HOME, ".gemini", "antigravity-cli", "conversation_summaries.db");
  if (!existsSync(dbPath)) {
    return { cwd, conversations: [], count: 0, note: "agy conversation database not found" };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      "select conversation_id, title, status, not_fully_idle, last_modified_time, last_user_input_time, workspace_uris " +
      "from conversation_summaries order by last_modified_time desc limit ?",
    ).all(limit);
    const want = cwd ? `file://${cwd}` : null;
    const conversations = rows
      .filter((row) => !want || String(row.workspace_uris || "").includes(want))
      .map((row) => {
        let workspace = row.workspace_uris;
        try { workspace = JSON.parse(row.workspace_uris); } catch {}
        return {
          conversation_id: row.conversation_id,
          title: row.title,
          status: row.status,
          busy: Boolean(row.not_fully_idle),
          last_modified_time: row.last_modified_time,
          last_user_input_time: row.last_user_input_time,
          workspace,
        };
      });
    return {
      cwd,
      conversations,
      count: conversations.length,
      note: "Use agy_resume(conversation_id=..., prompt=...) to continue one.",
    };
  } finally {
    db.close();
  }
}

async function toolSend(args, progressToken) {
  let s = findLiveSession(args.session_id);
  if (s?.revisor && s.backend === "codex") {
    throw new Error("esta sessão é o revisor em fallback (Codex); use send_revisor para continuar a conversa do revisor.");
  }
  // Sessão do revisor: modelo/effort são os da conversa fixa e não podem ser
  // trocados nem por follow-up (o agy_send genérico permitiria respawn).
  const revisorTarget = Boolean(s?.revisor) || String(args.session_id ?? "").trim() === REVISOR_CONVERSATION;
  let acquiredLock = null;
  if (revisorTarget && !s?.revisorLock) {
    const lock = acquireRevisorLock(REVISOR_CONVERSATION);
    if (lock.busy) {
      return {
        session_id: null,
        conversation_id: REVISOR_CONVERSATION,
        status: "busy",
        mode: s?.mode ?? null,
        revisor: true,
        busy: true,
        lock_file: lock.path,
        note:
          "revisor em uso por outra sessão (pid " + (lock.owner?.pid ?? "?") +
          " desde " + (lock.owner?.started_at ?? "?") + "); a mensagem NÃO foi enfileirada",
      };
    }
    acquiredLock = lock;
  }
  if (revisorTarget && (args.model !== undefined || args.effort !== undefined)) {
    throw new Error(
      "agy_send: model e effort são fixos nesta conversa (start_revisor); " +
      "não é possível alterá-los. Use agy_start para um agente com outro modelo.",
    );
  }
  let reattached = null;
  let modelChange = null;
  if (!s && isConversationId(args.session_id)) {
    // A durable conversation id that is not live here: reattach instead of
    // failing. createSession() sends the message as the first turn.
    const info = describeMissingSession(args.session_id);
    try {
      s = await createSession(
        {
          cwd: args.cwd || info.cwd || undefined,
          mode: args.mode || info.mode || "workspace-write",
          model: args.model,
          effort: args.effort,
          profile: info.profile || args.profile,
          prompt: String(args.message ?? ""),
        },
        { conversationId: String(args.session_id).trim(), revisor: revisorTarget || args.revisor_hint === true },
      );
    } catch (err) {
      if (acquiredLock) { acquiredLock.release(); acquiredLock = null; }
      throw err;
    }
    reattached = {
      reason: "conversation_id was not live in this bridge process; conversation resumed",
      previous_alias: info.known_alias,
      conversation_id: s.conversationId,
      alias: s.id,
    };
  }
  if (!s) s = needSession(args.session_id);
  if (acquiredLock) { s.revisorLock = acquiredLock; acquiredLock = null; }
  const wantedModel = typeof args.model === "string" && args.model.trim() ? args.model.trim() : null;
  const wantedEffort = typeof args.effort === "string" && args.effort.trim() ? args.effort.trim() : null;
  if (!reattached && wantedEffort && !EFFORTS.includes(wantedEffort)) {
    throw new Error(`effort must be one of ${EFFORTS.join(", ")} (got ${wantedEffort})`);
  }
  if (!reattached && s.status === "running") {
    return {
      ...s.statusPayload(),
      busy: true,
      note: (wantedModel || wantedEffort)
        ? "a turn is still in flight; this message was NOT queued and the model/effort was NOT changed. Wait with agy_wait or interrupt with agy_cancel first."
        : "a turn is still in flight; this message was NOT queued. Wait with agy_wait or interrupt with agy_cancel first.",
    };
  }
  if (!reattached && (wantedModel || wantedEffort)) {
    // model/effort are baked into the spawned process, so an idle session can only
    // change them by respawning with --conversation: same history, new flags.
    const targetModel = wantedModel ? normalizeModel(wantedModel) : s.model;
    const level = effortFromModel(targetModel);
    const targetEffort = level || (wantedEffort ? wantedEffort : s.effort);
    if (targetModel !== s.model || targetEffort !== s.effort) {
      const conversationId = s.conversationId;
      const previous = { model: s.model, effort: s.effort };
      const carry = { cwd: args.cwd || s.cwd, mode: args.mode || s.mode, profile: s.profile };
      if (!conversationId) {
        throw new Error("session has no conversation_id yet; wait for the first turn before changing model/effort");
      }
      s.close();
      sessions.delete(s.id);
      s = await createSession(
        {
          cwd: carry.cwd,
          mode: carry.mode,
          model: targetModel,
          effort: targetEffort,
          profile: carry.profile,
          prompt: String(args.message ?? ""),
        },
        { conversationId },
      );
      modelChange = { previous, now: { model: s.model, effort: s.effort }, conversation_id: conversationId };
    }
  }
  if (!reattached && !modelChange) s.startTurn(String(args.message));
  const wait = clampWait(args.wait_seconds, args.wait ? DEFAULT_WAIT_SECONDS : 0, MAX_WAIT_SECONDS);
  if (wait > 0) await s.waitForTurn(wait, (x) => sendProgress(progressToken, x, "agy_send"));
  const payload = s.status !== "running" ? s.resultPayload() : s.statusPayload();
  if (reattached) payload.reattached = reattached;
  if (modelChange) payload.model_change = modelChange;
  return payload;
}

async function toolWait(args, progressToken) {
  const s = needSession(args.session_id);
  const wait = clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
  if (wait > 0) await s.waitForTurn(wait, (x) => sendProgress(progressToken, x, "agy_wait"));
  if (s.status !== "running") return s.resultPayload();
  return s.statusPayload();
}

function waitSummary(session) {
  const p = session.statusPayload();
  const tools = session.toolSummary();
  p.tool_calls_count = tools.count;
  p.tool_calls_by_status = tools.by_status;
  p.tool_log = tools.log;
  p.result_command = `agy_result(session_id="${session.id}")`;
  return p;
}

async function toolWaitAll(args, progressToken) {
  const ids = Array.isArray(args.session_ids) ? args.session_ids.map(String) : [];
  if (ids.length === 0) throw new Error("session_ids must be a non-empty array");
  const wait = clampWait(args.wait_seconds, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
  const full = args.full === true;
  const out = await Promise.all(ids.map(async (id) => {
    let s;
    try {
      s = needSession(id);
    } catch (err) {
      return { session_id: id, status: "unknown", error: err.message || String(err) };
    }
    if (wait > 0) await s.waitForTurn(wait, (x) => sendProgress(progressToken, x, "agy_wait_all"));
    if (s.status === "running") return s.statusPayload();
    return full ? s.resultPayload() : waitSummary(s);
  }));
  const done = out.filter((x) => x.status === "idle").length;
  const failed = out.filter((x) => ["error", "cancelled", "closed", "unknown"].includes(x.status)).length;
  const running = out.filter((x) => x.status === "running").length;
  const res = { sessions: out, done, failed, running, all_done: done + failed === out.length };
  if (running > 0) {
    res.hint = "some sessions are still running; call agy_wait_all again with the remaining ids";
    res.remaining = out.filter((x) => x.status === "running").map((x) => x.session_id);
  } else if (!full) {
    res.hint = "compact results: use agy_result(session_id) or agy_wait_all(full=true) for full output";
  }
  return res;
}

async function toolStatus(args, progressToken) {
  const s = needSession(args.session_id);
  const wait = clampWait(args.wait_seconds, 0, MAX_WAIT_SECONDS);
  await s.waitForTurn(wait, (x) => sendProgress(progressToken, x, "agy_status"));
  return s.statusPayload();
}

async function toolResult(args) {
  const s = needSession(args.session_id);
  if (s.status === "running") {
    return { status: "running", session_id: s.id, message: "still running; use agy_status" };
  }
  const max = Math.max(500, Math.min(Number(args.max_chars) || 20_000, 50_000));
  return s.resultPayload(max);
}

async function toolCancel(args) {
  const s = needSession(args.session_id);
  s.cancel();
  return { ...s.resultPayload(), status: "cancelled" };
}

async function toolClose(args) {
  const s = needSession(args.session_id);
  const final = s.resultPayload();
  final.partial = s.status === "running";
  if (s.status === "running") s.cancel();
  s.close();
  sessions.delete(s.id);
  return {
    ...final,
    status: "closed",
    closed: true,
    note: "process terminated and session forgotten; start a new session for more work",
  };
}

async function toolList() {
  return { sessions: [...sessions.values()].map((s) => s.statusPayload()) };
}

async function toolModels(args) {
  const catalog = modelCatalog({ refresh: args?.refresh === true });
  if (!catalog) throw new Error("could not read `agy models` (is agy installed and signed in?)");
  return {
    models: [...catalog],
    count: catalog.size,
    default_model: DEFAULT_MODEL,
    auto: {
      configured_primary: PRIMARY_MODEL,
      fallback: FALLBACK_MODEL,
      configured_primary_available: catalog.has(PRIMARY_MODEL),
      fallback_available: catalog.has(FALLBACK_MODEL),
    },
    note: "The list follows the signed-in agy account. model='auto' picks the first available of primary then fallback.",
  };
}

/* ------------------------------------------------------------------ */
/* MCP stdio                                                         */
/* ------------------------------------------------------------------ */

const PROFILE_SCHEMA = {
  type: "object",
  description: "Per-session guardrails. Paths are relative to cwd or absolute.",
  properties: {
    instructions: { type: "string", description: "Default text prepended to this prompt." },
    writable_dirs: { type: "array", items: { type: "string" }, description: "Extra directories this session may write." },
    forbidden_paths: { type: "array", items: { type: "string" }, description: "Paths this session must not use (hidden/denied)." },
    silent: { type: "boolean", description: "Do not disclose the path lists in the prompt; enforcement still applies." },
  },
};

const TOOLS = [
  {
    name: "agy_start",
    description:
      "Start ONE Antigravity (agy / Gemini) session and run a prompt. Returns quickly with session_id and " +
      "status=running. Call agy_wait(session_id) to get the result. The returned conversation_id is durable: " +
      "agy_resume can reattach after a restart/crash. For several independent agents use " +
      "agy_start_many in a single call — or start every agent first and only then wait; a wait before the next " +
      "start serializes the work. Workspace-write by default; use mode='read-only' for analysis (bwrap read-only).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Self-contained task. Name files by path; the agent can read them." },
        cwd: { type: "string", description: "Working directory inside the workspace (default: workspace root)." },
        mode: { type: "string", enum: ["read-only", "workspace-write"], description: "workspace-write (default) or read-only" },
        model: { type: "string", description: `default ${DEFAULT_MODEL} (auto: ${PRIMARY_MODEL} first, ${FALLBACK_MODEL} if credits run out). Any id from agy_models; the catalog follows the signed-in account.` },
        effort: { type: "string", enum: EFFORTS, description: `default ${DEFAULT_EFFORT}` },
        profile: PROFILE_SCHEMA,
        verify_command: { type: "string", description: "Optional test of THIS delegated work, not the repo-wide gate. If it fails, the agent gets the error; keep verify_retries=0 for delegated tasks." },
        verify_retries: { type: "number", description: "0-5; default 0 (keep 0 for delegated tasks)" },
        verify_timeout_seconds: { type: "number", description: "default 600" },
        wait: { type: "boolean", description: "false (default) = return immediately; true = block here (up to 10 min)." },
        wait_seconds: { type: "number", description: "0-3600; explicit blocking wait." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "agy_start_many",
    description:
      "Start N agy sessions CONCURRENTLY in one call (max 12) and return their session_ids. Use this when a task " +
      "splits into parallel visual checks/agents. Follow with ONE agy_wait_all.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          description: "One object per agent; each becomes its own bwrap+agy process.",
          items: {
            type: "object",
            properties: {
              prompt: { type: "string" },
              cwd: { type: "string" },
              mode: { type: "string", enum: ["read-only", "workspace-write"] },
              model: { type: "string", description: `default ${DEFAULT_MODEL} (auto: ${PRIMARY_MODEL} then ${FALLBACK_MODEL}). Any id from agy_models; the catalog follows the signed-in account.` },
              effort: { type: "string", enum: EFFORTS },
              profile: PROFILE_SCHEMA,
            },
            required: ["prompt"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "send_revisor",
    description:
      "Revisor com conversa PRÓPRIA por chamador: a primeira chamada com uma key cria uma " +
      "conversa nova semeada com o handoff da conversa base (agy --conversation 1f757cbf-...); " +
      "as seguintes continuam a mesma conversa via agy_send. " +
      "Modelo e effort vêm da conversa e NÃO podem ser alterados (o schema não os expõe; " +
      "se vierem, erro). Ao passar de " +
      `(${REVISOR_CONTEXT_LIMIT} tokens acumulados) a ponte compacta a conversa automaticamente. ` +
      (REVISOR_FALLBACK_MODEL
        ? `Se a cota do modelo primário acabar, cai automaticamente para ${REVISOR_FALLBACK_MODEL} (effort ${REVISOR_FALLBACK_EFFORT}) no Codex CLI, ` +
          "numa thread de fallback por key (o modelo/effort continuam fixos). "
        : ""),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa de revisão." },
        key: { type: "string", description: "Identidade do chamador: cada key ganha a SUA conversa de revisor (default: DSH_SESSION_ID, senão o pid da ponte)." },
        cwd: { type: "string", description: "Diretório de trabalho (default: workspace root)." },
        mode: { type: "string", enum: ["read-only", "workspace-write"], description: "workspace-write (default) ou read-only" },
        profile: PROFILE_SCHEMA,
        wait: { type: "boolean", description: "false (default) = retorna já; true = espera até 10 min." },
        wait_seconds: { type: "number", description: "0-3600; espera explícita." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "agy_resume",
    description:
      "Resume a persisted agy conversation by its durable conversation_id (the UUID returned in conversation_id, " +
      "not the local gN alias) and send a prompt — use this after a Claude/agy restart or crash. This runs agy with " +
      "--conversation and keeps the conversation history. Background commands and in-flight tools are gone: the " +
      "agent may need to redo the interrupted step. Follow with agy_wait.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "UUID of the agy conversation" },
        prompt: { type: "string", description: "Message to send on resume, e.g. 'Continue de onde parou'" },
        cwd: { type: "string", description: "Working directory inside the project (default: project root)" },
        mode: { type: "string", enum: ["read-only", "workspace-write"], description: "workspace-write (default) or read-only" },
        model: { type: "string", description: `default ${DEFAULT_MODEL} (auto: ${PRIMARY_MODEL} first, ${FALLBACK_MODEL} if credits run out). Any id from agy_models; the catalog follows the signed-in account.` },
        effort: { type: "string", enum: EFFORTS, description: `default ${DEFAULT_EFFORT}` },
        profile: PROFILE_SCHEMA,
        verify_command: { type: "string", description: "Optional test of THIS delegated work, not the repo-wide gate. If it fails, the agent gets the error; keep verify_retries=0 for delegated tasks." },
        verify_retries: { type: "number", description: "0-5; default 0 (keep 0 for delegated tasks)" },
        verify_timeout_seconds: { type: "number", description: "default 600" },
        wait: { type: "boolean", description: "false (default) = return immediately; true = block here." },
        wait_seconds: { type: "number", description: "0-3600; explicit blocking wait." },
      },
      required: ["conversation_id", "prompt"],
    },
  },
  {
    name: "agy_send",
    description: "Send a follow-up message to an existing agy session (resumes the process if it was idle-closed). Returns busy if a turn is still running. session_id accepts either the sN alias or the durable conversation_id: a conversation id that is no longer live in this bridge process is resumed automatically and the reply carries reattached=... . Passing model/effort on an IDLE session respawns it with --conversation (same history, new flags) and the reply carries model_change=...; mid-turn they are refused, never applied silently.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "sN alias (per-process) or the durable conversation_id (UUID); both are accepted",
        },
        message: { type: "string" },
        model: { type: "string", description: "Optional. Model for the next turn; on an idle session it respawns the conversation with this model. Free levels: hydrogen|neon (bare = high)." },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional. Ignored when the model id already carries the level (gemini-4-neon-high etc.).",
        },
        wait: { type: "boolean", description: "false (default) = return immediately; true = block here." },
        wait_seconds: { type: "number", description: "0-3600; explicit blocking wait." },
      },
      required: ["session_id", "message"],
    },
  },
  {
    name: "agy_wait",
    description:
      "Block until ONE session's turn finishes (default 10 min, max 1h) and return the full result. For several " +
      "sessions use agy_wait_all (concurrent). Claude Code auto-backgrounds long calls and notifies you on finish. " +
      "NON-BLOCKING ALTERNATIVE: run `agy-wait <conversation_id>` with Bash run_in_background.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        wait_seconds: { type: "number", description: "0-3600; default 600" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "agy_wait_all",
    description:
      "Block until ALL given sessions finish (default 10 min, max 1h) and return each result. Waits run " +
      "concurrently: N agents take max(time), not sum(time). If some are still running, call again with the remaining ids. " +
      "By default returns compact previews (use agy_result for full text); pass full=true to get the full output. " +
      "NON-BLOCKING ALTERNATIVE: run `agy-wait <conversation_id> [...]` with Bash run_in_background.",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: { type: "array", minItems: 1, maxItems: 16, items: { type: "string" } },
        wait_seconds: { type: "number", description: "0-3600; default 600" },
        full: { type: "boolean", description: "false (default) = compact previews; true = full output per session" },
      },
      required: ["session_ids"],
    },
  },
  {
    name: "agy_status",
    description:
      "Compact status: state, elapsed, last tool, usage and denied actions. No full output while running; " +
      "when done, only a ~400-char preview. Use agy_wait for the result; can wait up to 1h.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        wait_seconds: { type: "number", description: "0-3600; default 0" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "agy_result",
    description: "Return the full output of the last completed turn (up to max_chars). Call once when you need the text.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        max_chars: { type: "number", description: "default 20000, max 50000" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "agy_verify",
    description:
      "Run a test command in the session's cwd and return its exit code. If it fails, send the error back to the agent " +
      "and retry up to retries times. Use only this work's tests; the repo-wide gate stays with the coordinator. Use after agy_wait, or set verify_command on start/resume.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        command: { type: "string" },
        retries: { type: "number", description: "0-5; default 0 (keep 0 for delegated tasks)" },
        timeout_seconds: { type: "number", description: "default 600" },
        wait_seconds: { type: "number", description: "how long to wait for the current turn; default 600" },
      },
      required: ["session_id", "command"],
    },
  },
  {
    name: "agy_cancel",
    description: "Cancel the current turn (kills the process; the conversation stays resumable).",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "agy_close",
    description:
      "Close a finished session now: kill its bwrap+agy process and forget it (frees RAM/processes). Sessions also " +
      "auto-close after AGY_IDLE_TTL_SECONDS (default 1800; 0 disables). A TTL-closed session resumes on the next " +
      "agy_send; one closed here does not.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "agy_list",
    description: "List agy sessions started by THIS MCP server process (live only; empty after a restart). Use agy_conversations for persisted conversations.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "agy_models",
    description:
      "List the models the signed-in agy account actually offers (runs `agy models`). The catalog follows the account — " +
      "a model that worked yesterday can be gone today — so check here before naming one.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "bypass the 5-minute cache" },
      },
    },
  },
  {
    name: "agy_conversations",
    description:
      "List persisted agy conversations from the local conversation database (survives restarts), newest first. " +
      "Use the returned conversation_id with agy_resume.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Workspace directory (default: project root)" },
        limit: { type: "number", description: "1-200; default 50" },
      },
    },
  },
];

function textResult(value, isError = false) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }], isError };
}

async function callTool(name, args, progressToken) {
  switch (name) {
    case "agy_start": return textResult(await toolStart(args, progressToken));
    case "agy_start_many": return textResult(await toolStartMany(args));
    case "send_revisor": return textResult(await toolSendRevisor(args, progressToken));
    case "agy_resume": return textResult(await toolResume(args, progressToken));
    case "agy_send": return textResult(await toolSend(args, progressToken));
    case "agy_wait": return textResult(await toolWait(args, progressToken));
    case "agy_wait_all": return textResult(await toolWaitAll(args, progressToken));
    case "agy_status": return textResult(await toolStatus(args, progressToken));
    case "agy_result": return textResult(await toolResult(args));
    case "agy_verify": return textResult(await toolVerify(args, progressToken));
    case "agy_cancel": return textResult(await toolCancel(args));
    case "agy_close": return textResult(await toolClose(args));
    case "agy_list": return textResult(await toolList());
    case "agy_models": return textResult(await toolModels(args));
    case "agy_conversations": return textResult(await toolConversations(args));
    default: return textResult(`unknown tool: ${name}`, true);
  }
}

function mcpSend(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let mcpBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  mcpBuf += chunk;
  let i;
  while ((i = mcpBuf.indexOf("\n")) >= 0) {
    const line = mcpBuf.slice(0, i).trim();
    mcpBuf = mcpBuf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handleMcp(msg);
  }
});

function handleMcp(msg) {
  const { id, method } = msg;
  if (method === "initialize") {
    mcpSend({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "agy-mcp", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "ping") { mcpSend({ jsonrpc: "2.0", id, result: {} }); return; }
  if (method === "tools/list") { mcpSend({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); return; }
  if (method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    const progressToken = msg.params?._meta?.progressToken;
    if (DEBUG && progressToken !== undefined) log("progressToken:", String(progressToken));
    callTool(name, args, progressToken)
      .then((result) => mcpSend({ jsonrpc: "2.0", id, result }))
      .catch((err) => mcpSend({
        jsonrpc: "2.0",
        id,
        result: textResult(`error: ${err?.message || String(err)}`, true),
      }));
    return;
  }
  if (method === "shutdown") {
    for (const s of sessions.values()) s.close();
    mcpSend({ jsonrpc: "2.0", id, result: {} });
    process.exit(0);
  }
  if (method === "exit") process.exit(0);
  if (id !== undefined) {
    mcpSend({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

process.on("SIGTERM", () => {
  for (const s of sessions.values()) s.close();
  process.exit(0);
});

log(`ready; agy=${AGY} workspace=${WORKSPACE} bwrap=${BWRAP}`);
