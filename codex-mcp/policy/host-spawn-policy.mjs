#!/usr/bin/env node
/**
 * Filtro de caminhos para execução no host via host-spawn.
 *
 * Não é sandbox de kernel: é uma cerca heurística sobre a linha de comando,
 * equivalente em espírito à que o dsh-acp aplica. Recusa:
 *   1. qualquer argumento que cite um caminho listado em forbidden_paths;
 *   2. mounts (-v/--volume/--mount) com origem fora de cwd + writable_dirs;
 *   3. write verbs (rm, mv, cp, ...) apontando caminho absoluto fora da
 *      allowlist de escrita (cwd, writable_dirs, /tmp, /run/user/<uid>,
 *      store de containers, ~/.codex, ~/.cache);
 *   4. redirecionamentos (>, >>) para fora da allowlist;
 *   5. podman/docker com flags de escape (--privileged, --pid=host,
 *      --userns=host, --user=0/root, --net=host);
 *   6. `podman run` de imagem cujo --volume usa caminho fora da allowlist
 *      (coberto por 2).
 *
 * Toda recusa vai para denials.jsonl, ao lado do policy.json.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";

const REAL = process.env.CODEX_REAL_HOST_SPAWN || "/usr/bin/host-spawn";
const POLICY_PATH = process.env.CODEX_POLICY_FILE;
const args = process.argv.slice(2);
const HR = String.fromCharCode(10);

function realpath(value) {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

const inside = (value, root) => value === root || value.startsWith(root + sep);

function denialLogPath() {
  if (!POLICY_PATH) return null;
  return join(dirname(POLICY_PATH), "denials.jsonl");
}

function fail(reason, detail) {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    reason,
    detail: detail ?? null,
    argv: args.slice(0, 20),
  });
  try {
    const file = denialLogPath();
    if (file) appendFileSync(file, line + HR, { mode: 0o600 });
  } catch {}
  process.stderr.write("host-spawn policy: " + reason + (detail ? ": " + detail : "") + HR);
  process.exit(126);
}

function readPolicy() {
  if (!POLICY_PATH || !existsSync(POLICY_PATH)) return null;
  try {
    return JSON.parse(readFileSync(POLICY_PATH, "utf8"));
  } catch {
    fail("cannot read policy");
  }
}

const policy = readPolicy();
if (policy) enforce(policy);
run();

function enforce(policy) {
  const cwd = realpath(policy.cwd || ".");
  const forbidden = (policy.forbidden_paths || []).map(realpath);
  const writable = (policy.writable_dirs || []).map(realpath);
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const allowed = [
    cwd,
    ...writable,
    "/tmp",
    "/run/user/" + uid,
    join(process.env.HOME || "/var/home/gabriel", ".local/share/containers"),
    join(process.env.HOME || "/var/home/gabriel", ".codex"),
    join(process.env.HOME || "/var/home/gabriel", ".cache"),
  ].map(realpath);

  const joined = args.join(" ");

  for (const path of forbidden) {
    for (const token of joined.split(/\s+/)) {
      const clean = token.replace(/^["']|["']$/g, "");
      if (clean === path || clean.startsWith(path + sep)) {
        fail("forbidden path", path);
      }
    }
  }

  // 2) mounts
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    let spec = null;
    if ((arg === "-v" || arg === "--volume") && index + 1 < args.length) spec = args[index + 1];
    else if (arg.startsWith("--volume=")) spec = arg.slice("--volume=".length);
    else if (arg === "--mount" && index + 1 < args.length) {
      const match = /(?:source|src)=([^,]+)/.exec(args[index + 1]);
      if (match) spec = match[1];
    } else if (arg.startsWith("--mount")) {
      const match = /(?:source|src)=([^,]+)/.exec(arg);
      if (match) spec = match[1];
    }
    if (spec) {
      const source = spec.split(":")[0];
      const value = realpath(source);
      if (forbidden.some((root) => inside(value, root))) fail("mount source forbidden", source);
      if (!allowed.some((root) => inside(value, root))) fail("mount source outside allowlist", source);
    }
  }

  // 3) write verbs. Olhamos o texto todo (o verbo pode estar dentro de
  // `bash -lc "rm -rf …"`), não só o primeiro token.
  const WRITE_VERBS = new Set([
    "rm", "rmdir", "mv", "cp", "install", "ln", "touch", "mkdir", "truncate", "dd", "tee", "chmod", "chown", "chgrp", "shred",
  ]);
  const words = joined.replace(/["']/g, " ").split(/\s+/).filter(Boolean);
  const verbIndex = words.findIndex((word) => WRITE_VERBS.has(word.split("/").pop()));
  if (verbIndex >= 0) {
    const verb = words[verbIndex].split("/").pop();
    // cp/ln/install só mexem no destino (o último argumento); assim copiar de
    // /etc ou /usr para dentro do workspace não vira recusa falsa.
    const destOnly = verb === "cp" || verb === "ln" || verb === "install";
    const targets = words
      .slice(verbIndex + 1)
      .map((raw) => {
        let clean = raw.replace(/^["']|["']$/g, "");
        if (clean.startsWith("~/")) clean = join(process.env.HOME || "/var/home/gabriel", clean.slice(2));
        return clean;
      })
      .filter((clean) => clean.startsWith("/"))
      .filter((clean) => !["/dev/null", "/dev/stdout", "/dev/stderr"].includes(clean));
    const toCheck = destOnly ? targets.slice(-1) : targets;
    for (const clean of toCheck) {
      const value = realpath(clean);
      if (forbidden.some((root) => inside(value, root))) fail("forbidden path", clean);
      if (!allowed.some((root) => inside(value, root))) fail("write outside allowlist", clean);
    }
  }

  // 4) redirecionamentos
  const redirect = /(?:^|\s)\d?>>?\s*([^\s;|&]+)/g;
  let match;
  while ((match = redirect.exec(joined)) !== null) {
    const target = match[1].replace(/^["']|["']$/g, "");
    if (target === "/dev/null" || target === "/dev/stdout" || target === "/dev/stderr" || target === "&1" || target === "&2") continue;
    const value = target.startsWith("/") ? realpath(target) : join(cwd, target);
    if (forbidden.some((root) => inside(value, root))) fail("forbidden path", target);
    if (!allowed.some((root) => inside(value, root))) fail("redirect outside allowlist", target);
  }

  // 5) flags de escape em podman/docker. Não dependa de o primeiro token ser o
  // binário: `bash -lc "podman run --privileged ..."` esconde o podman no meio.
  const mentionsContainerCli = /(^|[\s"'\/])podman([\s"']|$)/.test(joined) || /(^|[\s"'\/])docker([\s"']|$)/.test(joined);
  if (mentionsContainerCli) {
    // O comando pode vir inteiro dentro de um argumento (`bash -lc "podman …"`),
    // então procuramos as flags por token no texto dequodado, não só em argv.
    const tokens = joined.replace(/["']/g, " ").split(/\s+/).filter(Boolean);
    const dangerous = (token) =>
      token === "--privileged" ||
      token.startsWith("--privileged=") ||
      token === "--pid=host" ||
      token === "--ipc=host" ||
      token === "--userns=host" ||
      token === "--userns:host" ||
      token === "--net=host" ||
      token === "--user=0" ||
      token === "--user=root" ||
      token === "--user:0" ||
      token === "--user:root";
    for (const token of tokens) {
      if (dangerous(token)) fail("container escape flag", token);
    }
    if (/podman[\s"']+(system[\s"']+)?(migrate|reset)/.test(joined.replace(/["']/g, ""))) {
      fail("refusing podman system migrate/reset: it breaks the running containers");
    }
  }
}

function firstCommandWord(argv) {
  for (const arg of argv) {
    const clean = arg.replace(/^["']|["']$/g, "");
    if (!clean) continue;
    if (clean.startsWith("-")) continue;
    if (clean.includes("/")) {
      const base = clean.split("/").pop();
      return base;
    }
    return clean;
  }
  return "";
}

function run() {
  const result = spawnSync(REAL, args, { stdio: "inherit" });
  if (result.error) {
    process.stderr.write("host-spawn policy: cannot exec host-spawn: " + result.error.message + HR);
    process.exit(126);
  }
  process.exit(result.status ?? 126);
}
