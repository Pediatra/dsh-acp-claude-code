/**
 * Testes dos leitores externos (Codex/agy) com arquivos sintéticos. Não tocam
 * em sessões reais nem adquirem locks.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAgySource } from "../host/agy.mjs";
import { createCodexSource } from "../host/codex.mjs";
import { createCompositeStore } from "../index.js";

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

test("Codex lista rollout recente, normaliza turnos/ferramentas/usage e faz append incremental", async () => {
  const root = await tempDir("visor-codex-");
  const proc = path.join(root, "proc");
  const codexHome = path.join(root, "codex");
  const stateRoot = path.join(root, "state");
  await fs.mkdir(proc, { recursive: true });
  await fs.mkdir(stateRoot, { recursive: true });
  const now = Date.now();
  const day = new Date(now);
  const dir = path.join(
    codexHome, "sessions",
    String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0"),
  );
  await fs.mkdir(dir, { recursive: true });
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const file = path.join(dir, `rollout-${id}.jsonl`);
  const time = now - 1000;

  const records = [
    { timestamp: iso(time), type: "session_meta", payload: { id, session_id: id, cwd: "/tmp/ws", timestamp: iso(time) } },
    { timestamp: iso(time + 1), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    { timestamp: iso(time + 2), type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] } },
    { timestamp: iso(time + 3), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /tmp/ws" }] } },
    { timestamp: iso(time + 4), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Não leia, não altere e não execute comandos em: /x.\n\n---\n\nResponda OK" }] } },
    { timestamp: iso(time + 5), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] } },
    { timestamp: iso(time + 6), type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "call-1", input: 'const r = await tools.exec_command({cmd:"pwd"});' } },
    { timestamp: iso(time + 7), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call-1", output: [{ type: "input_text", text: "/tmp/ws\n" }] } },
    { timestamp: iso(time + 8), type: "response_item", payload: { type: "function_call", name: "wait", call_id: "call-2", arguments: '{"ms":10}' } },
    { timestamp: iso(time + 9), type: "response_item", payload: { type: "function_call_output", call_id: "call-2", output: "feito" } },
    { timestamp: iso(time + 10), type: "token_usage_record", payload: { turn_id: "turn-1", model: "gpt-6-luna", turn_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
    { timestamp: iso(time + 11), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: "OK" } },
  ];
  await fs.writeFile(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const source = createCodexSource({ codexHome, stateRoot, procRoot: proc });
  const rows = await source.listSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, `codex:${id}`);
  assert.equal(rows[0].source, "codex");
  assert.equal(rows[0].title, "Responda OK");
  assert.equal(rows[0].cwd, "/tmp/ws");
  assert.equal(rows[0].model, "gpt-6-luna");

  const snap = await source.readSession(`codex:${id}`);
  assert.equal(snap.meta.source, "codex");
  assert.equal(snap.meta.title, "Responda OK");
  assert.equal(snap.meta.empty, false);
  const kinds = snap.items.map((item) => item.kind);
  assert.ok(kinds.includes("turn_start"));
  assert.ok(kinds.includes("user"));
  assert.ok(kinds.includes("assistant"));
  assert.ok(kinds.includes("tool_call"));
  assert.ok(kinds.includes("tool_result"));
  assert.ok(kinds.includes("usage"));
  assert.ok(kinds.includes("turn_end"));
  const call = snap.items.find((item) => item.kind === "tool_call" && item.name === "exec");
  assert.equal(call.summary, "pwd");
  const usage = snap.items.find((item) => item.kind === "usage");
  assert.equal(usage.totalTokens, 12);
  assert.equal(usage.model, "gpt-6-luna");
  assert.equal(snap.items.find((item) => item.kind === "turn_end").reasonKind, "completed");

  // Append de um segundo turno: o próximo read é incremental, sem reset.
  const more = [
    { timestamp: iso(time + 20), type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
    { timestamp: iso(time + 21), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "De novo" }] } },
    { timestamp: iso(time + 22), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Feito" }] } },
    { timestamp: iso(time + 23), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2" } },
  ];
  await fs.appendFile(file, more.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const next = await source.readSession(`codex:${id}`, { afterSeq: snap.meta.lastSeq, generation: snap.meta.generation });
  assert.equal(next.reset, false);
  assert.ok(next.items.some((item) => item.kind === "user" && item.text === "De novo"));
  assert.ok(next.items.some((item) => item.kind === "assistant" && item.text === "Feito"));
  assert.ok(next.items.some((item) => item.kind === "turn_end" && item.turn === 2));

  await fs.rm(root, { recursive: true, force: true });
});

test("agy lê o log normalizado, cruza state e monta turnos/usage", async () => {
  const root = await tempDir("visor-agy-");
  const proc = path.join(root, "proc");
  const stateDir = path.join(root, "state");
  await fs.mkdir(proc, { recursive: true });
  const sessions = path.join(stateDir, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const conv = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const now = Date.now();
  await fs.writeFile(path.join(sessions, `${conv}.json`), JSON.stringify({
    conversation_id: conv,
    session_id: "gtest-1",
    status: "idle",
    cwd: "/tmp/ws",
    model: "gemini-4-hydrogen-low",
    updated_at: iso(now),
    agy_pid: null,
  }));
  const events = [
    { type: "turn/start", time: now - 5000, turn: 1 },
    { type: "user/message", time: now - 5000, turn: 1, content: [{ type: "text", text: "[PERFIL DA SESSÃO]\nPastas: /tmp\n[FIM DO PERFIL]\n\nResponda OK" }] },
    { type: "assistant/text", time: now - 4000, turn: 1, step: 1, text: "Vou verificar." },
    { type: "tool/call", time: now - 3000, turn: 1, step: 2, call_id: "1:2", name: "run_command", command: "pwd", parameters: { CommandLine: "pwd" } },
    { type: "tool/result", time: now - 2500, turn: 1, step: 2, call_id: "1:2", name: "run_command", command: "pwd", output: "Command exited with code 0.\n\nCommand output:\n/tmp/ws\n", exit_code: 0, is_error: false },
    { type: "assistant/text", time: now - 2000, turn: 1, step: 3, text: "/tmp/ws\n" },
    { type: "usage", time: now - 1500, turn: 1, model: "gemini-4-hydrogen-low", usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, total_tokens: 120 } },
    { type: "turn/end", time: now - 1000, turn: 1, reason: { kind: "completed" } },
  ];
  await fs.writeFile(path.join(sessions, `${conv}.events.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const source = createAgySource({ stateDir, procRoot: proc });
  const rows = await source.listSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, "agy");
  assert.equal(rows[0].title, "Responda OK");
  assert.equal(rows[0].model, "gemini-4-hydrogen-low");
  assert.equal(rows[0].cwd, "/tmp/ws");

  const snap = await source.readSession(`agy:${conv}`);
  assert.equal(snap.meta.source, "agy");
  assert.equal(snap.meta.title, "Responda OK");
  const call = snap.items.find((item) => item.kind === "tool_call");
  assert.equal(call.name, "run_command");
  assert.equal(call.summary, "pwd");
  const result = snap.items.find((item) => item.kind === "tool_result");
  assert.match(result.output, /\/tmp\/ws/);
  assert.equal(snap.items.find((item) => item.kind === "usage").totalTokens, 120);
  assert.equal(snap.items.find((item) => item.kind === "turn_end").reasonKind, "completed");

  await fs.rm(root, { recursive: true, force: true });
});

test("store composto junta DSH + Codex + agy e despacha por prefixo sem quebrar DSH", async () => {
  const dshRow = { id: "dsh-1", source: "deepseek", mtimeMs: Date.now() };
  const dshStore = {
    root: "/tmp/dsh",
    async listSessions() { return [dshRow]; },
    async readSession(id) {
      if (id !== "dsh-1") throw new Error("not found");
      return { meta: { id, source: "deepseek" }, items: [], reset: true };
    },
  };
  const codex = { async listSessions() { return [{ id: "codex:x", source: "codex", mtimeMs: Date.now() + 1 }]; }, async readSession(id) { return { meta: { id, source: "codex" }, items: [], reset: true }; } };
  const agy = { async listSessions() { return [{ id: "agy:y", source: "agy", mtimeMs: Date.now() + 2 }]; }, async readSession(id) { return { meta: { id, source: "agy" }, items: [], reset: true }; } };
  const store = createCompositeStore({ dshStore, codexSource: codex, agySource: agy });
  const rows = await store.listSessions();
  assert.deepEqual(rows.map((r) => r.id), ["agy:y", "codex:x", "dsh-1"]);
  assert.equal((await store.readSession("dsh-1")).meta.source, "deepseek");
  assert.equal((await store.readSession("codex:x")).meta.source, "codex");
  assert.equal((await store.readSession("agy:y")).meta.source, "agy");
});
