/**
 * Leitura somente-leitura das sessões Codex (rollouts JSONL + /proc).
 *
 * O visor só expõe sessões vivas ou recentes: um processo `codex` com o
 * rollout aberto em /proc/<pid>/fd, ou um rollout alterado nos últimos
 * minutos. Nunca escreve no arquivo do rollout nem no thread-store.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionNotFoundError } from "./store.mjs";
import { itemForEvent } from "./view.mjs";

const DEFAULT_RECENT_MS = 10 * 60_000;
const DEFAULT_IDLE_MS = 10_000;
const PROCESS_CACHE_MS = 1_000;
const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 256 * 1024;
const PROC_CONCURRENCY = 64;
const MAX_ITEMS = 30_000;
const ROLLOUT_RE = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** @param {string} value */
function oneLine(value, max = 120) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** @param {unknown} value */
function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** @param {string} file */
function threadIdFromPath(file) {
  const match = ROLLOUT_RE.exec(file);
  return match === null ? null : match[1];
}

/** @param {unknown} content */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const text = block.text;
    if (typeof text === "string" && text.length > 0) parts.push(text);
  }
  return parts.join("");
}

/** @param {unknown} payload */
function reasoningText(payload) {
  if (payload === null || typeof payload !== "object") return "";
  const parts = [];
  for (const key of ["summary", "content"]) {
    const list = payload[key];
    if (!Array.isArray(list)) continue;
    for (const block of list) {
      if (block === null || typeof block !== "object") continue;
      const text = block.text;
      if (typeof text === "string" && text.trim().length > 0) parts.push(text);
    }
  }
  return parts.join("\n");
}

/** @param {unknown} output */
function toolOutputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const text = contentText(output);
    if (text.length > 0) return text;
    try { return JSON.stringify(output); } catch { return String(output); }
  }
  if (output === null || output === undefined) return "";
  try { return JSON.stringify(output); } catch { return String(output); }
}

/** @param {string} text */
function isSyntheticUserContext(text) {
  const trimmed = String(text).trimStart();
  return trimmed.startsWith("# AGENTS.md instructions")
    || trimmed.startsWith("<environment_context>")
    || trimmed.startsWith("<user_instructions>")
    || trimmed.startsWith("<permissions instructions>");
}

/**
 * Remove o preâmbulo de guardrails que as pontes MCP colocam antes do prompt
 * real, para o título e a mensagem exibidos serem os do usuário.
 * @param {string} text
 */
function stripProfilePrompt(text) {
  let value = String(text ?? "");
  if (value.startsWith("[PERFIL DA SESSÃO]")) {
    const marker = "[FIM DO PERFIL]";
    const at = value.indexOf(marker);
    if (at >= 0) {
      const rest = value.slice(at + marker.length).replace(/^\s+/u, "");
      if (rest.trim().length > 0) value = rest;
    }
  }
  if (/^Não leia, não altere e não execute comandos em:/u.test(value)) {
    const at = value.search(/\n\s*---\s*\n/u);
    if (at >= 0) {
      const rest = value.slice(at).replace(/^\s*---\s*/u, "").trimStart();
      if (rest.trim().length > 0) value = rest;
    }
  }
  return value;
}

/** @param {object} record */
function recordTime(record) {
  return timestampMs(record?.timestamp)
    ?? timestampMs(record?.payload?.started_at)
    ?? null;
}

/** @param {string} name @param {string} raw @param {unknown} args */
function toolArgumentsString(args) {
  if (typeof args === "string") return args;
  try { return JSON.stringify(args ?? {}); } catch { return ""; }
}

/**
 * @param {{
 *   homeDir?: string,
 *   codexHome?: string,
 *   stateRoot?: string,
 *   procRoot?: string,
 *   binaryPath?: string,
 *   now?: () => number,
 *   recentMs?: number,
 *   idleMs?: number,
 * }} [options]
 */
export function createCodexSource(options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? path.join(homeDir, ".codex");
  const sessionsRoot = path.join(codexHome, "sessions");
  const sessionIdFromPath = threadIdFromPath;
  const stateRoot = options.stateRoot ?? path.join(homeDir, ".local", "state", "codex-mcp", "sessions");
  const procRoot = options.procRoot ?? "/proc";
  const binaryPath = options.binaryPath ?? process.env.CODEX_BIN ?? path.join(homeDir, ".local", "bin", "codex");
  const nowMs = options.now ?? Date.now;
  const recentMs = options.recentMs ?? DEFAULT_RECENT_MS;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  /** @type {Map<string, {at: number, paths: Map<string, object[]>}>} */
  let processCache = { at: 0, paths: new Map() };
  /** @type {Map<string, {size: number, mtimeMs: number, info: object}>} */
  const headCache = new Map();
  /** @type {Map<string, object>} */
  const states = new Map();
  /** @type {Map<string, {path: string, stat: object}>|null} */
  let fileCache = null;
  let fileCacheAt = 0;

  async function statOrNull(file) {
    try { return await fs.stat(file); } catch { return null; }
  }

  async function readBinaryState(threadId) {
    const file = path.join(stateRoot, `${threadId}.json`);
    try {
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      return value !== null && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  async function readHeadInfo(file, stat) {
    const cached = headCache.get(file);
    if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.info;
    }
    const length = Math.min(stat.size, HEAD_BYTES);
    let info = { threadId: null, cwd: null, title: null, createdAt: null, model: null };
    if (length > 0) {
      let handle;
      try {
        handle = await fs.open(file, "r");
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, 0);
        let text = buffer.toString("utf8");
        const lines = text.split("\n");
        // A última linha pode estar cortada; não a considere.
        if (length < stat.size) lines.pop();
        for (const line of lines) {
          if (line.trim().length === 0) continue;
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          const type = record?.type;
          const payload = record?.payload;
          if (type === "session_meta" && payload !== null && typeof payload === "object") {
            if (typeof payload.cwd === "string") info.cwd = payload.cwd;
            const id = payload.session_id || payload.id;
            if (typeof id === "string") info.threadId = id;
            info.createdAt = timestampMs(payload.timestamp) ?? timestampMs(record.timestamp) ?? info.createdAt;
          } else if (type === "turn_context" && payload !== null && typeof payload === "object") {
            if (typeof payload.cwd === "string" && info.cwd === null) info.cwd = payload.cwd;
          } else if (type === "response_item" && payload?.type === "message" && payload.role === "user" && info.title === null) {
            const raw = contentText(payload.content);
            if (!isSyntheticUserContext(raw)) {
              const text = stripProfilePrompt(raw);
              if (text.trim().length > 0) info.title = oneLine(text, 120);
            }
          } else if (type === "event_msg" && payload?.type === "thread_settings_applied") {
            if (typeof payload.thread_settings?.model === "string") info.model = payload.thread_settings.model;
          } else if (type === "token_usage_record" && typeof payload?.model === "string") {
            info.model = payload.model;
          }
        }
      } catch {
        // informação parcial não impede a listagem
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    const tid = info.threadId || sessionIdFromPath(file);
    info.threadId = tid;
    headCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, info });
    return info;
  }

  async function readTailModel(file, stat) {
    if (stat.size <= 0) return null;
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const length = stat.size - start;
    let handle;
    try {
      handle = await fs.open(file, "r");
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      let text = buffer.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      let model = null;
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const payload = record?.payload;
        const candidate = record?.type === "token_usage_record"
          ? payload?.model
          : record?.type === "event_msg" && payload?.type === "thread_settings_applied"
            ? payload?.thread_settings?.model
            : null;
        if (typeof candidate === "string" && candidate.length > 0) model = candidate;
      }
      return model;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function readModel(threadId, file, stat) {
    const state = await readBinaryState(threadId);
    if (typeof state?.model === "string" && state.model.length > 0) return state.model;
    const tail = await readTailModel(file, stat);
    if (tail !== null) return tail;
    const head = await readHeadInfo(file, stat);
    return head.model ?? null;
  }

  async function scanLiveProcesses(force = false) {
    const current = nowMs();
    if (!force && current - processCache.at < PROCESS_CACHE_MS) return processCache;
    const paths = new Map();
    let pids;
    try {
      pids = (await fs.readdir(procRoot)).filter((name) => /^\d+$/.test(name));
    } catch {
      pids = [];
    }
    const prefix = sessionsRoot.endsWith(path.sep) ? sessionsRoot : sessionsRoot + path.sep;
    const readOne = async (pid) => {
      let argv;
      try {
        argv = (await fs.readFile(path.join(procRoot, pid, "cmdline")))
          .toString("utf8").split("\0").filter(Boolean);
      } catch {
        return;
      }
      if (argv.length === 0 || path.basename(argv[0]) !== "codex") return;
      let fds;
      try { fds = await fs.readdir(path.join(procRoot, pid, "fd")); } catch { return; }
      const found = new Set();
      for (const fd of fds) {
        let target;
        try { target = await fs.readlink(path.join(procRoot, pid, "fd", fd)); } catch { continue; }
        if (!target.startsWith(prefix) || !target.endsWith(".jsonl")) continue;
        const stat = await statOrNull(target);
        if (stat !== null) found.add(target);
      }
      for (const file of found) {
        const list = paths.get(file) ?? [];
        list.push({ pid: Number(pid), label: "codex", comm: "codex" });
        paths.set(file, list);
      }
    };
    let cursor = 0;
    const workers = Array.from({ length: Math.min(PROC_CONCURRENCY, pids.length) }, async () => {
      while (cursor < pids.length) {
        const index = cursor;
        cursor += 1;
        await readOne(pids[index]);
      }
    });
    await Promise.all(workers);
    processCache = { at: nowMs(), paths };
    return processCache;
  }

  async function findRecentFiles() {
    const files = new Map();
    const current = new Date(nowMs());
    for (let offset = 0; offset <= 1; offset += 1) {
      const day = new Date(current.getFullYear(), current.getMonth(), current.getDate() - offset);
      const year = String(day.getFullYear());
      const month = String(day.getMonth() + 1).padStart(2, "0");
      const date = String(day.getDate()).padStart(2, "0");
      const dir = path.join(sessionsRoot, year, month, date);
      let names;
      try { names = await fs.readdir(dir); } catch { continue; }
      for (const name of names) {
        if (!/^rollout-.*\.jsonl$/u.test(name)) continue;
        const file = path.join(dir, name);
        const stat = await statOrNull(file);
        if (stat === null || nowMs() - stat.mtimeMs > recentMs) continue;
        const tid = sessionIdFromPath(file);
        if (tid === null) continue;
        const previous = files.get(tid);
        if (previous === undefined || stat.mtimeMs > previous.stat.mtimeMs) {
          files.set(tid, { path: file, stat });
        }
      }
    }
    return files;
  }

  async function scanFileIndex(force = false) {
    if (!force && fileCache !== null && nowMs() - fileCacheAt < 2_000) return fileCache;
    const live = await scanLiveProcesses(force);
    const recent = await findRecentFiles();
    const files = new Map();
    for (const [tid, entry] of recent) files.set(tid, entry);
    for (const file of live.paths.keys()) {
      const tid = sessionIdFromPath(file);
      if (tid === null) continue;
      const stat = await statOrNull(file);
      if (stat === null) continue;
      const previous = files.get(tid);
      if (previous === undefined || live.paths.has(previous.path) === false || stat.mtimeMs > previous.stat.mtimeMs) {
        files.set(tid, { path: file, stat });
      }
    }
    fileCache = files;
    fileCacheAt = nowMs();
    return files;
  }

  async function listSessions() {
    const live = await scanLiveProcesses(false);
    const files = await scanFileIndex(false);
    const rows = [];
    for (const [tid, entry] of files) {
      const { path: file, stat } = entry;
      const liveOwners = live.paths.get(file) ?? [];
      const fresh = nowMs() - stat.mtimeMs <= recentMs;
      if (liveOwners.length === 0 && !fresh) continue;
      const head = await readHeadInfo(file, stat);
      const model = await readModel(tid, file, stat);
      const state = states.get(`codex:${tid}`);
      const mtimeMs = stat.mtimeMs;
      rows.push({
        id: `codex:${tid}`,
        dirName: "codex",
        cwd: head.cwd ?? state?.cwd ?? null,
        cwdFromDir: head.cwd ?? state?.cwd ?? "",
        title: state?.title ?? head.title ?? null,
        hasLog: true,
        logName: path.basename(file),
        logSize: stat.size,
        logMtimeMs: stat.mtimeMs,
        dirMtimeMs: stat.mtimeMs,
        mtimeMs,
        lockExists: false,
        owner: liveOwners.length > 0 ? liveOwners : null,
        ownerPids: liveOwners.map((item) => item.pid),
        live: state?.lastEventTime ? nowMs() - state.lastEventTime <= idleMs : nowMs() - stat.mtimeMs <= idleMs,
        lastSeq: state?.lastSeq ?? 0,
        generation: state?.generation ?? 0,
        empty: state?.items ? state.items.length === 0 : false,
        source: "codex",
        model,
      });
    }
    rows.sort((left, right) => (right.mtimeMs ?? 0) - (left.mtimeMs ?? 0));
    return rows;
  }

  function resetState(state, file, generation = 0) {
    state.path = file;
    state.readOffset = 0;
    state.partial = Buffer.alloc(0);
    state.items = [];
    state.lastSeq = 0;
    state.seq = 0;
    state.generation = generation;
    state.currentTurn = 0;
    state.turnCounter = 0;
    state.turnMap = new Map();
    state.turnEnded = new Set();
    state.usageByTurn = new Map();
    state.title = null;
    state.cwd = null;
    state.createdAt = null;
    state.model = null;
    state.badLines = 0;
    state.eventCount = 0;
    state.lastEventTime = null;
    state.loaded = true;
  }

  async function getState(id, file, stat) {
    let state = states.get(id);
    if (state === undefined) {
      state = { id, path: null, ino: null, loaded: false, generation: 0 };
      states.set(id, state);
      resetState(state, file, 0);
    } else if (state.path !== file || state.ino !== stat.ino || stat.size < state.readOffset) {
      resetState(state, file, (state.generation ?? 0) + 1);
    }
    state.ino = stat.ino;
    return state;
  }

  function emit(state, type, data, time) {
    const seq = ++state.seq;
    const event = { type, seq, time: time ?? nowMs(), data };
    const item = itemForEvent(event, { currentTurn: state.currentTurn });
    if (item !== null) {
      state.items.push(item);
      state.lastSeq = seq;
      if (state.items.length > MAX_ITEMS) state.items = state.items.slice(state.items.length - MAX_ITEMS);
    }
    return item;
  }

  function turnFor(state, turnId) {
    if (typeof turnId === "string" && state.turnMap.has(turnId)) return state.turnMap.get(turnId);
    return state.currentTurn || 0;
  }

  function processRecord(state, record) {
    if (record === null || typeof record !== "object") return;
    const type = record.type;
    const payload = record.payload;
    const time = recordTime(record);
    if (time !== null) state.lastEventTime = Math.max(state.lastEventTime ?? 0, time);
    if (type === "session_meta" && payload !== null && typeof payload === "object") {
      if (typeof payload.cwd === "string") state.cwd = payload.cwd;
      if (typeof payload.timestamp === "string") state.createdAt = timestampMs(payload.timestamp);
      return;
    }
    if (type === "turn_context" && payload !== null && typeof payload === "object") {
      if (typeof payload.cwd === "string" && state.cwd === null) state.cwd = payload.cwd;
      return;
    }
    if (type === "event_msg" && payload !== null && typeof payload === "object") {
      if (payload.type === "task_started") {
        const turnId = typeof payload.turn_id === "string" ? payload.turn_id : null;
        let turn = turnId !== null ? state.turnMap.get(turnId) : undefined;
        if (turn === undefined) {
          turn = ++state.turnCounter;
          if (turnId !== null) state.turnMap.set(turnId, turn);
        }
        if (state.currentTurn && !state.turnEnded.has(state.currentTurn)) {
          emit(state, "turn/end", { turn: state.currentTurn, reason: { kind: "interrupted" } }, time);
          state.turnEnded.add(state.currentTurn);
        }
        state.currentTurn = turn;
        emit(state, "turn/start", { turn }, time);
        return;
      }
      if (payload.type === "task_complete") {
        const turn = turnFor(state, payload.turn_id);
        const usage = state.usageByTurn.get(turn);
        if (usage !== undefined) {
          emit(state, "usage", { turn, model: usage.model, usage: usage.usage }, time);
          state.usageByTurn.delete(turn);
        }
        emit(state, "turn/end", {
          turn,
          reason: { kind: "completed", message: payload.error || "" },
        }, time);
        state.turnEnded.add(turn);
        return;
      }
      if (payload.type === "thread_settings_applied") {
        if (typeof payload.thread_settings?.model === "string") state.model = payload.thread_settings.model;
      }
      return;
    }
    if (type === "response_item" && payload !== null && typeof payload === "object") {
      if (payload.type === "message") {
        const role = payload.role;
        const raw = contentText(payload.content);
        if (role === "user") {
          if (isSyntheticUserContext(raw)) return;
          const text = stripProfilePrompt(raw);
          if (text.trim().length === 0) return;
          if (state.title === null) state.title = oneLine(text, 120);
          emit(state, "user/message", {
            turn: state.currentTurn || 0,
            content: [{ type: "text", text }],
            source: { kind: "user" },
          }, time);
        } else if (role === "assistant") {
          if (raw.trim().length === 0) return;
          emit(state, "assistant/message", {
            turn: state.currentTurn || 0,
            message: {
              role: "assistant",
              content: [{ type: "text", text: raw }],
              source: { model: state.model },
            },
          }, time);
        }
        return;
      }
      if (payload.type === "reasoning") {
        const text = reasoningText(payload);
        if (text.trim().length === 0) return;
        emit(state, "assistant/message", {
          turn: state.currentTurn || 0,
          message: {
            role: "assistant",
            content: [{ type: "reasoning", text }],
            source: { model: state.model },
          },
        }, time);
        return;
      }
      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const isCustom = payload.type === "custom_tool_call";
        const name = typeof payload.name === "string" && payload.name.length > 0
          ? payload.name
          : (isCustom ? "custom_tool_call" : "function_call");
        const args = toolArgumentsString(isCustom ? payload.input : payload.arguments);
        const callId = payload.call_id || payload.id || null;
        emit(state, "tool/call", {
          turn: state.currentTurn || 0,
          callId,
          name,
          arguments: args,
        }, time);
        return;
      }
      if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        const callId = payload.call_id || payload.id || null;
        const output = toolOutputText(payload.output);
        emit(state, "tool/result", {
          turn: state.currentTurn || 0,
          message: {
            role: "tool",
            toolCallId: callId,
            content: [{ type: "text", text: output }],
            isError: false,
          },
        }, time);
      }
      return;
    }
    if (type === "token_usage_record" && payload !== null && typeof payload === "object") {
      if (typeof payload.model === "string") state.model = payload.model;
      const turn = turnFor(state, payload.turn_id || payload.root_turn_id);
      const usage = payload.turn_token_usage || payload.usage;
      if (turn && usage !== null && typeof usage === "object") {
        state.usageByTurn.set(turn, { model: payload.model || state.model, usage });
      }
    }
  }

  function processLine(state, line) {
    state.eventCount += 1;
    let record;
    try { record = JSON.parse(line); } catch {
      state.badLines += 1;
      return;
    }
    processRecord(state, record);
  }

  async function readSession(id, readOptions = {}) {
    const tid = id.startsWith("codex:") ? id.slice("codex:".length) : id;
    const files = await scanFileIndex(false);
    let entry = files.get(tid);
    if (entry === undefined) {
      // A sessão pode ter saído da janela recente entre a listagem e o clique.
      const live = await scanLiveProcesses(true);
      for (const file of live.paths.keys()) {
        if (sessionIdFromPath(file) === tid) {
          const stat = await statOrNull(file);
          if (stat !== null) { entry = { path: file, stat }; break; }
        }
      }
    }
    if (entry === undefined) {
      const all = await scanFileIndex(true);
      entry = all.get(tid);
    }
    if (entry === undefined) throw new SessionNotFoundError(id);
    const stat = await statOrNull(entry.path);
    if (stat === null) throw new SessionNotFoundError(id);
    const state = await getState(id, entry.path, stat);

    if (stat.size > state.readOffset) {
      let handle;
      try {
        handle = await fs.open(entry.path, "r");
        const length = stat.size - state.readOffset;
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, state.readOffset);
        let data = Buffer.concat([state.partial, chunk]);
        let start = 0;
        let nl;
        while ((nl = data.indexOf(10, start)) >= 0) {
          const line = data.subarray(start, nl).toString("utf8").trim();
          start = nl + 1;
          if (line.length > 0) processLine(state, line);
        }
        state.partial = data.subarray(start);
        state.readOffset = stat.size - state.partial.length;
      } finally {
        await handle?.close().catch(() => {});
      }
    }

    const live = await scanLiveProcesses(false);
    const owners = live.paths.get(entry.path) ?? [];
    const head = await readHeadInfo(entry.path, stat);
    if (state.title === null && head.title !== null) state.title = head.title;
    if (state.cwd === null && head.cwd !== null) state.cwd = head.cwd;
    if (state.createdAt === null && head.createdAt !== null) state.createdAt = head.createdAt;
    const model = state.model ?? await readModel(tid, entry.path, stat);
    if (model !== null) state.model = model;

    const afterSeq = Number.isInteger(readOptions.afterSeq) && readOptions.afterSeq >= 0
      ? readOptions.afterSeq
      : null;
    const clientGeneration = Number.isInteger(readOptions.generation) ? readOptions.generation : null;
    let reset = afterSeq === null;
    let items;
    if (afterSeq === null) {
      items = state.items;
    } else if (clientGeneration !== null && clientGeneration !== state.generation) {
      reset = true;
      items = state.items;
    } else if (afterSeq > state.lastSeq) {
      reset = true;
      items = state.items;
    } else {
      items = state.items.filter((item) => item.seq > afterSeq);
    }
    const now = nowMs();
    const meta = {
      id: `codex:${tid}`,
      dirName: "codex",
      cwd: state.cwd ?? head.cwd ?? null,
      cwdFromDir: state.cwd ?? head.cwd ?? "",
      title: state.title ?? head.title ?? null,
      createdAt: state.createdAt,
      hasLog: true,
      logName: path.basename(entry.path),
      logSize: stat.size,
      logMtimeMs: stat.mtimeMs,
      lastSeq: state.lastSeq,
      generation: state.generation,
      eventCount: state.eventCount,
      itemCount: state.items.length,
      badLines: state.badLines,
      partialLine: state.partial.length > 0,
      truncated: false,
      degraded: false,
      readError: null,
      lastEventTime: state.lastEventTime,
      live: (state.lastEventTime !== null && now - state.lastEventTime <= idleMs)
        || now - stat.mtimeMs <= idleMs,
      now,
      idleMs,
      lockExists: false,
      owner: owners.length > 0 ? owners : null,
      ownerPids: owners.map((item) => item.pid),
      hostPid: process.pid,
      empty: state.items.length === 0,
      source: "codex",
      model,
    };
    return { meta, items, reset };
  }

  return { listSessions, readSession };
}
