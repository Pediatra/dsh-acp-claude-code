/**
 * Leitura somente-leitura das sessões agy (bridge agy-mcp).
 *
 * O bridge grava um log normalizado append-only por conversa em
 * ~/.local/state/agy-mcp/sessions/<id>.events.jsonl. Aqui apenas lemos esse
 * log e o state <id>.json, e cruzamos com processos `agy` vivos em /proc.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionNotFoundError } from "./store.mjs";
import { itemForEvent } from "./view.mjs";

const DEFAULT_RECENT_MS = 10 * 60_000;
const DEFAULT_IDLE_MS = 10_000;
const PROCESS_CACHE_MS = 1_000;
const MAX_ITEMS = 30_000;
const HEAD_BYTES = 128 * 1024;

function oneLine(value, max = 120) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block !== null && typeof block === "object" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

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

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function stateUpdatedMs(state, stat) {
  const parsed = parseTimestamp(state?.updated_at);
  return parsed ?? stat.mtimeMs;
}

function parseConversationArg(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--conversation" || arg === "-r" || arg === "--resume") && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
    if (arg.startsWith("--conversation=")) return arg.slice("--conversation=".length);
  }
  return null;
}

function parseProcStat(text) {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const state = rest[0] ?? null;
  const ppid = Number(rest[1]);
  return { state, ppid: Number.isFinite(ppid) ? ppid : null };
}

/**
 * @param {{
 *   stateDir?: string,
 *   procRoot?: string,
 *   now?: () => number,
 *   recentMs?: number,
 *   idleMs?: number,
 * }} [options]
 */
export function createAgySource(options = {}) {
  const homeDir = os.homedir();
  const stateDir = options.stateDir ?? process.env.AGY_STATE_DIR ?? path.join(homeDir, ".local", "state", "agy-mcp");
  const sessionsDir = path.join(stateDir, "sessions");
  const procRoot = options.procRoot ?? "/proc";
  const nowMs = options.now ?? Date.now;
  const recentMs = options.recentMs ?? DEFAULT_RECENT_MS;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  /** @type {Map<string, object>} */
  const states = new Map();
  /** @type {Map<string, {size: number, mtimeMs: number, info: object}>} */
  const headCache = new Map();
  let processCache = { at: 0, pids: [], byConv: new Map(), byParent: new Map(), all: new Map() };

  async function statOrNull(file) {
    try { return await fs.stat(file); } catch { return null; }
  }

  async function readState(conv) {
    try {
      const value = JSON.parse(await fs.readFile(path.join(sessionsDir, `${conv}.json`), "utf8"));
      return value !== null && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  async function scanProcesses(force = false) {
    const current = nowMs();
    if (!force && current - processCache.at < PROCESS_CACHE_MS) return processCache;
    const all = new Map();
    const byConv = new Map();
    const byParent = new Map();
    let entries;
    try { entries = (await fs.readdir(procRoot)).filter((name) => /^\d+$/.test(name)); } catch { entries = []; }
    for (const entry of entries) {
      let argv;
      try {
        argv = (await fs.readFile(path.join(procRoot, entry, "cmdline")))
          .toString("utf8").split("\0").filter(Boolean);
      } catch { continue; }
      if (argv.length === 0 || path.basename(argv[0]) !== "agy") continue;
      let stat;
      try { stat = parseProcStat(await fs.readFile(path.join(procRoot, entry, "stat"), "utf8")); } catch { continue; }
      if (stat === null || stat.state === "Z" || stat.state === "X") continue;
      const pid = Number(entry);
      const info = { pid, ppid: stat.ppid, conv: parseConversationArg(argv), label: "agy", comm: "agy" };
      all.set(pid, info);
      if (info.conv) {
        const list = byConv.get(info.conv) ?? [];
        list.push(info);
        byConv.set(info.conv, list);
      }
      if (stat.ppid !== null) {
        const list = byParent.get(stat.ppid) ?? [];
        list.push(info);
        byParent.set(stat.ppid, list);
      }
    }
    processCache = { at: nowMs(), pids: [...all.keys()], byConv, byParent, all };
    return processCache;
  }

  function ownersForState(state, conv, scan) {
    const owners = new Map();
    for (const item of scan.byConv.get(conv) ?? []) owners.set(item.pid, item);
    const parent = Number(state?.agy_pid);
    if (Number.isFinite(parent)) {
      for (const item of scan.byParent.get(parent) ?? []) owners.set(item.pid, item);
      const self = scan.all.get(parent);
      if (self) owners.set(self.pid, self);
    }
    if (owners.size === 0 && state?.status === "running" && Number.isFinite(parent)) {
      try { process.kill(parent, 0); owners.set(parent, { pid: parent, label: "agy", comm: "agy" }); } catch {}
    }
    return [...owners.values()].map((item) => ({ pid: item.pid, label: "agy", comm: "agy" }));
  }

  async function readToolEntries(file) {
    let text;
    try { text = await fs.readFile(file, "utf8"); } catch { return []; }
    const entries = [];
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        const value = JSON.parse(line);
        if (value !== null && typeof value === "object") entries.push(value);
      } catch {
        // linha incompleta do log legado
      }
    }
    return entries;
  }

  async function legacyItems(state, toolsFile, outFile) {
    const tmp = {};
    resetState(tmp);
    tmp.model = state.model ?? null;
    processEvent(tmp, {
      type: "turn/start",
      time: nowMs(),
      turn: 1,
    });
    let outText = "";
    if (outFile !== null) {
      try { outText = await fs.readFile(outFile, "utf8"); } catch { outText = ""; }
    }
    const entries = toolsFile === null ? [] : await readToolEntries(toolsFile);
    for (const entry of entries) {
      const step = Number.isInteger(entry.step_index) ? entry.step_index : 0;
      const callId = `${step}:${entry.tool_name ?? "tool"}`;
      if (entry.event === "tool_call") {
        processEvent(tmp, {
          type: "tool/call",
          time: parseTimestamp(entry.time) ?? nowMs(),
          turn: 1,
          step,
          call_id: callId,
          name: entry.tool_name ?? "tool",
          command: entry.command ?? null,
          parameters: entry.parameters ?? null,
        });
      } else if (entry.event === "tool_call_update") {
        processEvent(tmp, {
          type: "tool/result",
          time: parseTimestamp(entry.time) ?? nowMs(),
          turn: 1,
          step,
          call_id: callId,
          name: entry.tool_name ?? "tool",
          command: entry.command ?? null,
          output: entry.output_preview ?? "",
          exit_code: Number.isInteger(entry.exit_code) ? entry.exit_code : null,
          is_error: Number.isInteger(entry.exit_code) && entry.exit_code !== 0,
        });
      }
    }
    if (outText.trim().length > 0) {
      processEvent(tmp, { type: "assistant/text", time: nowMs(), turn: 1, step: null, text: outText });
    }
    if (state.usage !== null && typeof state.usage === "object") {
      processEvent(tmp, { type: "usage", time: nowMs(), turn: 1, model: state.model, usage: state.usage });
    }
    if (state.status !== "running") {
      processEvent(tmp, {
        type: "turn/end",
        time: nowMs(),
        turn: 1,
        reason: { kind: state.status === "error" ? "error" : "completed", message: state.error ?? "" },
      });
    }
    return tmp.items;
  }

  async function readEventsHead(file, stat) {
    const cached = headCache.get(file);
    if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.info;
    const info = { title: null };
    if (stat.size > 0) {
      let handle;
      try {
        handle = await fs.open(file, "r");
        const length = Math.min(stat.size, HEAD_BYTES);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, 0);
        let text = buffer.toString("utf8");
        const lines = text.split("\n");
        if (length < stat.size) lines.pop();
        for (const line of lines) {
          if (line.trim().length === 0) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event?.type === "user/message") {
            const raw = contentText(event.content);
            const value = stripProfilePrompt(raw);
            if (value.trim().length > 0) { info.title = oneLine(value, 120); break; }
          }
        }
      } catch {
        // segue sem título
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    headCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, info });
    return info;
  }

  async function listSessions() {
    let names;
    try { names = await fs.readdir(sessionsDir); } catch { return []; }
    const scan = await scanProcesses(false);
    const rows = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const conv = name.slice(0, -".json".length);
      if (!/^[A-Za-z0-9._-]+$/.test(conv)) continue;
      const stateFile = path.join(sessionsDir, name);
      const stateStat = await statOrNull(stateFile);
      if (stateStat === null) continue;
      const state = await readState(conv);
      if (state === null || state.conversation_id !== conv) continue;
      const eventsFile = path.join(sessionsDir, `${conv}.events.jsonl`);
      const eventsStat = await statOrNull(eventsFile);
      const owners = ownersForState(state, conv, scan);
      const recent = nowMs() - stateStat.mtimeMs <= recentMs;
      if (eventsStat === null) {
        // Sessão iniciada antes do log de eventos normalizado: mantém apenas
        // agentes vivos, com fallback de ferramentas/última saída.
        if (owners.length === 0) continue;
        const toolsFile = path.join(sessionsDir, `${conv}.tools.jsonl`);
        const outFile = path.join(sessionsDir, `${conv}.out.txt`);
        const [toolsStat, outStat] = await Promise.all([statOrNull(toolsFile), statOrNull(outFile)]);
        const mtimeMs = Math.max(stateStat.mtimeMs, toolsStat?.mtimeMs ?? 0, outStat?.mtimeMs ?? 0);
        rows.push({
          id: `agy:${conv}`,
          dirName: "agy",
          cwd: state.cwd ?? null,
          cwdFromDir: state.cwd ?? "",
          title: state.last_tool?.command ? oneLine(state.last_tool.command, 120) : (state.session_id ?? conv),
          hasLog: toolsStat !== undefined || outStat !== undefined,
          logName: toolsStat !== undefined ? path.basename(toolsFile) : path.basename(outFile),
          logSize: (toolsStat?.size ?? 0) + (outStat?.size ?? 0),
          logMtimeMs: mtimeMs,
          dirMtimeMs: stateStat.mtimeMs,
          mtimeMs,
          lockExists: false,
          owner: owners,
          ownerPids: owners.map((item) => item.pid),
          live: (owners.length > 0 && state.last_tool?.state === "ACTIVE") || nowMs() - mtimeMs <= idleMs,
          lastSeq: 0,
          generation: 0,
          empty: false,
          source: "agy",
          model: state.model ?? state.model_requested ?? null,
          fallback: true,
        });
        continue;
      }
      if (owners.length === 0 && !recent && nowMs() - eventsStat.mtimeMs > recentMs) continue;
      const head = await readEventsHead(eventsFile, eventsStat);
      const reader = states.get(`agy:${conv}`);
      const mtimeMs = Math.max(stateStat.mtimeMs, eventsStat.mtimeMs);
      rows.push({
        id: `agy:${conv}`,
        dirName: "agy",
        cwd: state.cwd ?? null,
        cwdFromDir: state.cwd ?? "",
        title: reader?.title ?? head.title ?? state.session_id ?? null,
        hasLog: true,
        logName: path.basename(eventsFile),
        logSize: eventsStat.size,
        logMtimeMs: eventsStat.mtimeMs,
        dirMtimeMs: stateStat.mtimeMs,
        mtimeMs,
        lockExists: false,
        owner: owners.length > 0 ? owners : null,
        ownerPids: owners.map((item) => item.pid),
        live: (owners.length > 0 && state.last_tool?.state === "ACTIVE")
          || (reader?.lastEventTime
            ? nowMs() - reader.lastEventTime <= idleMs
            : nowMs() - eventsStat.mtimeMs <= idleMs),
        lastSeq: reader?.lastSeq ?? 0,
        generation: reader?.generation ?? 0,
        empty: reader?.items ? reader.items.length === 0 : false,
        source: "agy",
        model: state.model ?? state.model_requested ?? null,
      });
    }
    rows.sort((left, right) => (right.mtimeMs ?? 0) - (left.mtimeMs ?? 0));
    return rows;
  }

  function resetState(state) {
    state.items = [];
    state.lastSeq = 0;
    state.seq = 0;
    state.generation = state.generation ?? 0;
    state.currentTurn = 0;
    state.turnCounter = 0;
    state.turnMap = new Map();
    state.title = null;
    state.model = null;
    state.cwd = null;
    state.eventCount = 0;
    state.badLines = 0;
    state.lastEventTime = null;
    state.readOffset = 0;
    state.partial = Buffer.alloc(0);
    state.loaded = true;
  }

  function ensureState(id) {
    let state = states.get(id);
    if (state === undefined) {
      state = { id, path: null, ino: null, loaded: false, generation: 0 };
      states.set(id, state);
      resetState(state);
    }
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
  }

  function mapTurn(state, eventTurn) {
    if (Number.isInteger(eventTurn) && state.turnMap.has(eventTurn)) return state.turnMap.get(eventTurn);
    return state.currentTurn || 0;
  }

  function processEvent(state, event) {
    if (event === null || typeof event !== "object") return;
    const time = Number.isFinite(event.time) ? event.time : null;
    if (time !== null) state.lastEventTime = Math.max(state.lastEventTime ?? 0, time);
    switch (event.type) {
      case "session/init":
        if (typeof event.model === "string") state.model = event.model;
        if (typeof event.cwd === "string") state.cwd = event.cwd;
        return;
      case "turn/start": {
        const turn = ++state.turnCounter;
        if (Number.isInteger(event.turn)) state.turnMap.set(event.turn, turn);
        state.currentTurn = turn;
        emit(state, "turn/start", { turn }, time);
        return;
      }
      case "user/message": {
        const raw = contentText(event.content);
        const text = stripProfilePrompt(raw);
        if (text.trim().length === 0) return;
        if (state.title === null) state.title = oneLine(text, 120);
        const turn = mapTurn(state, event.turn);
        emit(state, "user/message", {
          turn,
          content: [{ type: "text", text }],
          source: { kind: "user" },
        }, time);
        return;
      }
      case "assistant/text": {
        const text = typeof event.text === "string" ? event.text : "";
        if (text.trim().length === 0) return;
        emit(state, "assistant/message", {
          turn: mapTurn(state, event.turn),
          message: {
            role: "assistant",
            content: [{ type: "text", text }],
            source: { model: state.model },
          },
        }, time);
        return;
      }
      case "reasoning": {
        const text = typeof event.text === "string" ? event.text : "";
        if (text.trim().length === 0) return;
        emit(state, "assistant/message", {
          turn: mapTurn(state, event.turn),
          message: {
            role: "assistant",
            content: [{ type: "reasoning", text }],
            source: { model: state.model },
          },
        }, time);
        return;
      }
      case "tool/call": {
        const turn = mapTurn(state, event.turn);
        const args = event.parameters !== undefined
          ? (typeof event.parameters === "string" ? event.parameters : JSON.stringify(event.parameters))
          : JSON.stringify({ command: event.command ?? null });
        const argsWithCommand = event.command && event.parameters !== undefined
          ? JSON.stringify({ command: event.command, ...(typeof event.parameters === "object" && event.parameters !== null ? event.parameters : { parameters: event.parameters }) })
          : args;
        emit(state, "tool/call", {
          turn,
          callId: event.call_id ?? `${turn}:${event.step ?? 0}`,
          name: event.name ?? "tool",
          arguments: argsWithCommand,
        }, time);
        return;
      }
      case "tool/result": {
        const output = typeof event.output === "string"
          ? event.output
          : event.output === undefined ? "" : JSON.stringify(event.output);
        emit(state, "tool/result", {
          turn: mapTurn(state, event.turn),
          message: {
            role: "tool",
            toolCallId: event.call_id ?? null,
            content: [{ type: "text", text: output }],
            isError: event.is_error === true || (Number.isInteger(event.exit_code) && event.exit_code !== 0),
          },
        }, time);
        return;
      }
      case "turn/end":
        emit(state, "turn/end", {
          turn: mapTurn(state, event.turn),
          reason: {
            kind: event.reason?.kind ?? "completed",
            message: event.reason?.message ?? "",
          },
        }, time);
        return;
      case "usage":
        if (event.usage === null || typeof event.usage !== "object") return;
        emit(state, "usage", {
          turn: mapTurn(state, event.turn),
          model: event.model ?? state.model,
          usage: event.usage,
        }, time);
        return;
      default:
    }
  }

  function processLine(state, line) {
    state.eventCount += 1;
    let event;
    try { event = JSON.parse(line); } catch {
      state.badLines += 1;
      return;
    }
    processEvent(state, event);
  }

  async function readSession(id, readOptions = {}) {
    const conv = id.startsWith("agy:") ? id.slice("agy:".length) : id;
    const stateFile = path.join(sessionsDir, `${conv}.json`);
    const eventsFile = path.join(sessionsDir, `${conv}.events.jsonl`);
    const outFile = path.join(sessionsDir, `${conv}.out.txt`);
    const toolsFile = path.join(sessionsDir, `${conv}.tools.jsonl`);
    const [stateStat, eventsStat] = await Promise.all([statOrNull(stateFile), statOrNull(eventsFile)]);
    if (stateStat === null) throw new SessionNotFoundError(id);
    const data = await readState(conv);
    if (data === null) throw new SessionNotFoundError(id);
    if (eventsStat === null) {
      const owners = ownersForState(data, conv, await scanProcesses(false));
      if (owners.length === 0) throw new SessionNotFoundError(id);
      const [toolsStat, outStat] = await Promise.all([statOrNull(toolsFile), statOrNull(outFile)]);
      const items = await legacyItems(data, toolsStat === undefined ? null : toolsFile, outStat === undefined ? null : outFile);
      const mtimeMs = Math.max(stateStat.mtimeMs, toolsStat?.mtimeMs ?? 0, outStat?.mtimeMs ?? 0);
      const now = nowMs();
      const meta = {
        id: `agy:${conv}`,
        dirName: "agy",
        cwd: data.cwd ?? null,
        cwdFromDir: data.cwd ?? "",
        title: data.last_tool?.command ? oneLine(data.last_tool.command, 120) : (data.session_id ?? conv),
        createdAt: null,
        hasLog: toolsStat !== undefined || outStat !== undefined,
        logName: toolsStat !== undefined ? path.basename(toolsFile) : path.basename(outFile),
        logSize: (toolsStat?.size ?? 0) + (outStat?.size ?? 0),
        logMtimeMs: mtimeMs,
        lastSeq: items.length,
        generation: 0,
        eventCount: (await readToolEntries(toolsFile).catch(() => [])).length + (outStat !== undefined ? 1 : 0),
        itemCount: items.length,
        badLines: 0,
        partialLine: false,
        truncated: false,
        degraded: false,
        readError: null,
        lastEventTime: null,
        live: (owners.length > 0 && data.last_tool?.state === "ACTIVE") || now - mtimeMs <= idleMs,
        now,
        idleMs,
        lockExists: false,
        owner: owners,
        ownerPids: owners.map((item) => item.pid),
        hostPid: process.pid,
        empty: items.length === 0,
        source: "agy",
        model: data.model ?? data.model_requested ?? null,
        fallback: true,
      };
      return { meta, items, reset: true };
    }
    const state = ensureState(id);
    if (state.path !== eventsFile || state.ino !== eventsStat.ino || eventsStat.size < state.readOffset) {
      const generation = state.loaded ? (state.generation ?? 0) + 1 : 0;
      resetState(state);
      state.generation = generation;
    }
    state.path = eventsFile;
    state.ino = eventsStat.ino;
    if (typeof data.model === "string") state.model = data.model;
    if (typeof data.cwd === "string") state.cwd = data.cwd;

    if (eventsStat.size > state.readOffset) {
      let handle;
      try {
        handle = await fs.open(eventsFile, "r");
        const length = eventsStat.size - state.readOffset;
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, state.readOffset);
        let buffer = Buffer.concat([state.partial, chunk]);
        let start = 0;
        let nl;
        while ((nl = buffer.indexOf(10, start)) >= 0) {
          const line = buffer.subarray(start, nl).toString("utf8").trim();
          start = nl + 1;
          if (line.length > 0) processLine(state, line);
        }
        state.partial = buffer.subarray(start);
        state.readOffset = eventsStat.size - state.partial.length;
      } finally {
        await handle?.close().catch(() => {});
      }
    }

    const head = await readEventsHead(eventsFile, eventsStat);
    if (state.title === null && head.title !== null) state.title = head.title;
    if (typeof data.model === "string") state.model = data.model;
    if (typeof data.cwd === "string") state.cwd = data.cwd;
    const owners = ownersForState(data, conv, await scanProcesses(false));

    const afterSeq = Number.isInteger(readOptions.afterSeq) && readOptions.afterSeq >= 0
      ? readOptions.afterSeq
      : null;
    const clientGeneration = Number.isInteger(readOptions.generation) ? readOptions.generation : null;
    let reset = afterSeq === null;
    let items;
    if (afterSeq === null) items = state.items;
    else if (clientGeneration !== null && clientGeneration !== state.generation) {
      reset = true;
      items = state.items;
    } else if (afterSeq > state.lastSeq) {
      reset = true;
      items = state.items;
    } else items = state.items.filter((item) => item.seq > afterSeq);

    const now = nowMs();
    const meta = {
      id: `agy:${conv}`,
      dirName: "agy",
      cwd: state.cwd ?? data.cwd ?? null,
      cwdFromDir: state.cwd ?? data.cwd ?? "",
      title: state.title ?? head.title ?? data.session_id ?? null,
      createdAt: null,
      hasLog: true,
      logName: path.basename(eventsFile),
      logSize: eventsStat.size,
      logMtimeMs: eventsStat.mtimeMs,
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
      live: (owners.length > 0 && data.last_tool?.state === "ACTIVE")
        || (state.lastEventTime !== null && now - state.lastEventTime <= idleMs)
        || now - eventsStat.mtimeMs <= idleMs,
      now,
      idleMs,
      lockExists: false,
      owner: owners.length > 0 ? owners : null,
      ownerPids: owners.map((item) => item.pid),
      hostPid: process.pid,
      empty: state.items.length === 0,
      source: "agy",
      model: state.model ?? data.model ?? null,
    };
    return { meta, items, reset };
  }

  return { listSessions, readSession };
}
