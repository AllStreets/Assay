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
  await seed([item("tiny", "model-file", file), item("llama3", "ollama-model", manifest), item("sys", "model-file", "/usr/local/lib/evil.gguf")]);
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
