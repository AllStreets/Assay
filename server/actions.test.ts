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

// Every kind, and whether it may be trashed. A new kind won't typecheck until it is listed.
const trashable: Record<Item["kind"], boolean> = {
  app: true,
  "model-file": true,
  "hf-model": true,
  "ollama-model": false,
  "browser-extension": false,
  "editor-extension": false,
  brew: false,
  "npm-global": false,
  pip: false,
  "docker-image": false,
};
const kinds = Object.keys(trashable) as Item["kind"][];
const refused = kinds.filter((k) => !trashable[k]);

const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const twins = () => ["a", "b"].map((d) => path.join(home, "twins", d, "twin.gguf"));
const refusedPath = (k: string) => path.join(home, "refused", k);
const hfRepo = () => path.join(home, ".cache", "huggingface", "hub", "models--org--name");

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
  // Things to trash. The two "twin" files share a name, to force a collision in the Trash.
  for (const p of [...twins(), ...refused.map(refusedPath), path.join(hfRepo(), "snapshots", "abc", "model.safetensors")]) {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, p);
  }
  await fs.mkdir(path.join(home, ".Trash"));
  await seed([
    item("tiny", "model-file", file),
    item("llama3", "ollama-model", manifest),
    item("sys", "model-file", "/usr/local/lib/evil.gguf"),
    ...twins().map((p, i) => item(`twin${i}`, "model-file", p)),
    item("hf", "hf-model", path.join(hfRepo(), "snapshots", "abc")),
    ...refused.map((k) => item(`refused-${k}`, k, refusedPath(k))),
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

test("trash moves a file into .Trash, and a second of the same name gets a timestamp", async () => {
  const [first, second] = twins();
  const bin = path.join(home, ".Trash");

  assert.equal((await actions.trash("twin0")).ok, true);
  assert.equal(await exists(first), false);
  assert.equal(await fs.readFile(path.join(bin, "twin.gguf"), "utf8"), first);

  await actions.trash("twin1");
  assert.equal(await exists(second), false);
  const names = (await fs.readdir(bin)).filter((n) => n.startsWith("twin.gguf")).sort();
  assert.equal(names.length, 2);
  assert.equal(names[0], "twin.gguf");
  assert.match(names[1], /^twin\.gguf \d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  // The first one is not overwritten.
  assert.equal(await fs.readFile(path.join(bin, names[0]), "utf8"), first);
  assert.equal(await fs.readFile(path.join(bin, names[1]), "utf8"), second);
  // A trashed item leaves the latest result, so it can't be acted on again.
  await assert.rejects(() => actions.trash("twin0"), /isn’t in the latest one/);
});

test("trashing a Hugging Face model moves its whole repository folder", async () => {
  await actions.trash("hf");
  assert.equal(await exists(hfRepo()), false);
  assert.equal(await exists(path.join(home, ".Trash", "models--org--name", "snapshots", "abc", "model.safetensors")), true);
});

test("actionsFor offers trash only for the kinds trash accepts", async () => {
  for (const k of kinds) assert.equal(actions.actionsFor(item(k, k, "/x")).includes("trash"), trashable[k], k);
  for (const k of refused) {
    await assert.rejects(() => actions.trash(`refused-${k}`), /can’t move this kind/, k);
    assert.equal(await exists(refusedPath(k)), true, k);
  }
});

test("openInTeardown says so when Teardown isn’t installed", async () => {
  const absent = async () => false;
  // Both routes in: a whole-Mac page, and one app's page.
  for (const [id, page] of [[undefined, "permissions"], ["tiny", undefined]]) {
    await assert.rejects(() => actions.openInTeardown(id, page, absent), { message: "Teardown isn’t installed in /Applications." });
  }
});
