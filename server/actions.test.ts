import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import type { AssayResult, Item } from "../shared/types.js";

// The paths module reads HOME and ASSAY_DATA when it loads, so point both at a temp
// directory before importing anything that uses them.
let home: string;
let actions: typeof import("./actions.js");

const item = (id: string, kind: Item["kind"], p: string): Item => ({
  id, layer: "models", kind, name: id, version: "1", evidence: "", meta: {}, path: p, parts: [],
});

// The engine caches the latest result after first reading it, so every item is seeded once.
async function seed(items: Item[]) {
  const r: AssayResult = {
    id: 1, startedAt: 0, finishedAt: 1, host: "t", items, findings: [], layers: [], vulnCheck: { ran: true, queried: 0 },
  };
  await fs.mkdir(process.env.ASSAY_DATA!, { recursive: true });
  await fs.writeFile(path.join(process.env.ASSAY_DATA!, "last-assay.json"), JSON.stringify(r));
}

before(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "assay-actions-")));
  process.env.HOME = home;
  process.env.ASSAY_DATA = path.join(home, "Library", "Application Support", "Assay");
  const file = path.join(home, "models", "tiny.gguf");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "weights");
  const root = path.join(home, ".ollama", "models");
  const manifest = path.join(root, "manifests", "registry.ollama.ai", "library", "llama3", "latest");
  const blob = path.join(root, "blobs", "sha256-abc");
  await fs.mkdir(path.dirname(manifest), { recursive: true });
  await fs.mkdir(path.dirname(blob), { recursive: true });
  await fs.writeFile(manifest, "{}");
  await fs.writeFile(blob, "big weights");
  // Stand-ins for the three package managers. Each records what it was given, so update() can
  // run for real without touching anything installed. brew is found on PATH, which the login
  // shell takes from .profile; npm and python3 are called by their full paths.
  const stub = [
    "#!/bin/sh",
    `printf '%s\\n' "$0" "$@" > "$HOME/argv.log"`,
    `printf '%s\\n' "$PATH" "\${npm_config_prefix-unset}" "\${NPM_CONFIG_PREFIX-unset}" > "$HOME/env.log"`,
  ].join("\n");
  for (const p of [["stubs", "brew"], ["it's node", "bin", "npm"], ["venv", "bin", "python3"]]) {
    const f = path.join(home, ...p);
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, stub, { mode: 0o755 });
  }
  await fs.writeFile(path.join(home, ".profile"), 'PATH="$HOME/stubs:$PATH"\n');
  process.env.npm_config_prefix = "/inherited";
  process.env.NPM_CONFIG_PREFIX = "/inherited";
  const pkg = (id: string, kind: Item["kind"], name: string, meta: Item["meta"] = {}): Item => ({ ...item(id, kind, ""), name, meta });
  await seed([
    item("tiny", "model-file", file), item("llama3", "ollama-model", manifest), item("sys", "model-file", "/usr/local/lib/evil.gguf"),
    pkg("brew", "brew", "assay-test-formula"),
    pkg("npm", "npm-global", "assay-test-pkg", { bin: path.join(home, "it's node", "bin") }),
    pkg("pip", "pip", "assay-test-dist", { environment: path.join(home, "venv") }),
    pkg("quote", "brew", `it's; touch "$HOME/pwned"`),
    pkg("app", "app", "Some App"),
  ]);
  actions = await import("./actions.js");
});

after(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

test("quarantine then release puts the file back at its original path", async () => {
  const file = path.join(home, "models", "tiny.gguf");
  const q = await actions.quarantine("tiny");
  assert.ok(q.undo);
  assert.equal(await fs.stat(file).then(() => true, () => false), false);
  const held = await actions.quarantined();
  assert.equal(held.length, 1);
  assert.equal(await fs.readFile(held[0].to, "utf8"), "weights");

  await actions.release(q.undo);
  assert.equal(await fs.readFile(file, "utf8"), "weights");
  assert.equal((await actions.quarantined()).length, 0);
});

test("an Ollama item moves only its manifest, not the shared blobs", async () => {
  const root = path.join(home, ".ollama", "models");
  const manifest = path.join(root, "manifests", "registry.ollama.ai", "library", "llama3", "latest");
  const blob = path.join(root, "blobs", "sha256-abc");
  const q = await actions.quarantine("llama3");
  assert.equal(await fs.stat(manifest).then(() => true, () => false), false);
  assert.equal(await fs.readFile(blob, "utf8"), "big weights");
  const rec = (await actions.quarantined()).find((r) => r.id === q.undo)!;
  assert.equal(path.basename(rec.to), "latest");
  assert.equal(await fs.readFile(rec.to, "utf8"), "{}");

  await actions.release(q.undo);
  assert.equal(await fs.readFile(manifest, "utf8"), "{}");
  assert.equal(await fs.readFile(blob, "utf8"), "big weights");
});

test("safe() refuses system paths and anything outside home or Applications", () => {
  for (const p of ["/", "/System/Library/CoreServices", "/usr/bin/env", "/bin/sh", "/sbin/mount", "/etc/hosts", "/tmp/x", home, os.homedir(), path.join(home, "..", "other", "f")]) {
    assert.equal(actions.safe(p), false, p);
  }
  assert.equal(actions.safe(path.join(home, "models", "tiny.gguf")), true);
  assert.equal(actions.safe("/Applications/Foo.app"), true);
});

test("quarantine refuses an item whose path is outside the allowed locations", async () => {
  await assert.rejects(() => actions.quarantine("sys"), /won’t move anything/);
});

const lines = async (f: string) => (await fs.readFile(path.join(home, f), "utf8")).split("\n").slice(0, -1);

test("update runs brew upgrade", async () => {
  const r = await actions.update("brew");
  assert.deepEqual(await lines("argv.log"), [path.join(home, "stubs", "brew"), "upgrade", "assay-test-formula"]);
  assert.match(r.message, /updated with Homebrew/);
});

test("update runs the install's own npm, its bin first on PATH and no inherited prefix", async () => {
  const bin = path.join(home, "it's node", "bin");
  const r = await actions.update("npm");
  assert.deepEqual(await lines("argv.log"), [path.join(bin, "npm"), "install", "-g", "assay-test-pkg@latest"]);
  const [PATH, lower, upper] = await lines("env.log");
  assert.ok(PATH.startsWith(`${bin}:`), PATH);
  assert.deepEqual([lower, upper], ["unset", "unset"]);
  assert.match(r.message, /updated with npm/);
});

test("update upgrades with the environment's own python", async () => {
  const r = await actions.update("pip");
  assert.deepEqual(await lines("argv.log"), [path.join(home, "venv", "bin", "python3"), "-m", "pip", "install", "--upgrade", "assay-test-dist"]);
  assert.match(r.message, /updated with pip/);
});

test("a name with a single quote reaches the package manager as one argument", async () => {
  await actions.update("quote");
  assert.deepEqual((await lines("argv.log")).slice(1), ["upgrade", `it's; touch "$HOME/pwned"`]);
  assert.equal(await fs.stat(path.join(home, "pwned")).then(() => true, () => false), false);
});

test("update refuses a kind that has no package manager", async () => {
  await assert.rejects(() => actions.update("app"), /can’t update this kind/);
});

const command = (kind: Item["kind"], name: string, meta: Item["meta"] = {}) => actions.updateCommand({ ...item("x", kind, ""), name, meta });

test("updateCommand builds the exact brew, npm-global and pip commands", () => {
  assert.deepEqual(command("brew", "wget"), {
    argv: ["brew", "upgrade", "wget"],
    script: `'brew' 'upgrade' 'wget'`,
  });
  assert.deepEqual(command("npm-global", "@scope/tool", { bin: "/opt/node/bin" }), {
    argv: ["/opt/node/bin/npm", "install", "-g", "@scope/tool@latest"],
    script: `/usr/bin/env -u npm_config_prefix -u NPM_CONFIG_PREFIX PATH='/opt/node/bin':"$PATH" '/opt/node/bin/npm' 'install' '-g' '@scope/tool@latest'`,
  });
  assert.deepEqual(command("pip", "requests", { environment: "/opt/venv" }), {
    argv: ["/opt/venv/bin/python3", "-m", "pip", "install", "--upgrade", "requests"],
    script: `'/opt/venv/bin/python3' '-m' 'pip' 'install' '--upgrade' 'requests'`,
  });
});

test("updateCommand quotes single quotes in names and in the npm bin path", () => {
  assert.equal(command("brew", "o'brien").script, String.raw`'brew' 'upgrade' 'o'\''brien'`);
  assert.equal(
    command("npm-global", "a'b", { bin: "/x/it's/bin" }).script,
    String.raw`/usr/bin/env -u npm_config_prefix -u NPM_CONFIG_PREFIX PATH='/x/it'\''s/bin':"$PATH" '/x/it'\''s/bin/npm' 'install' '-g' 'a'\''b@latest'`,
  );
});

test("updateCommand throws for every kind without a package manager", () => {
  for (const kind of ["app", "model-file", "hf-model", "ollama-model", "editor-extension"] as const) {
    assert.throws(() => command(kind, "x"), /can’t update this kind/, kind);
  }
});
