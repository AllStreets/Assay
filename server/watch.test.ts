import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs, readdirSync, statSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AssayResult } from "../shared/types.js";
import type { Watch } from "./watch.js";

// Shorter than the app's own delays, but long enough to tell a settled read from an early one.
const SETTLE = 800;
// Timers and the clock can disagree by a few milliseconds.
const SLACK = 20;

let root: string;
let apps: string;
let downloads: string;
let hub: string;
let stop: (() => void) | undefined;
let notices: typeof import("./notices.js");
let assay: typeof import("./assay.js");
let specimen: Buffer;

// Some sandboxes refuse fs.watch outright. It says so straight away, in an "error" event.
async function canWatch(dir: string) {
  try {
    const w = watch(dir, { recursive: true });
    const ok = await Promise.race([new Promise<boolean>((r) => w.once("error", () => r(false))), sleep(200, true)]);
    w.close();
    return ok;
  } catch {
    return false;
  }
}

// What stands in for fs.watch there: look every 50 ms and name whatever is new or changed.
const polling: Watch = (dir, { recursive }, onChange) => {
  const look = () => {
    const found = new Map<string, string>();
    for (const name of readdirSync(dir, { recursive, encoding: "utf8" })) {
      const s = statSync(path.join(dir, name), { throwIfNoEntry: false });
      if (s) found.set(name, `${s.size}:${s.mtimeMs}`);
    }
    return found;
  };
  let before = look();
  const timer = setInterval(() => {
    const now = look();
    for (const [name, stamp] of now) if (before.get(name) !== stamp) onChange("change", name);
    before = now;
  }, 50);
  return { close: () => clearInterval(timer), on: () => {} };
};

// Arrivals land under one temp directory. The paths are read when the modules load, so set
// them before importing.
before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "assay-watch-")));
  process.env.HOME = path.join(root, "home");
  process.env.ASSAY_DATA = path.join(root, "data");
  process.env.HF_HUB_CACHE = hub = path.join(root, "hub");
  apps = path.join(root, "Applications");
  downloads = path.join(root, "home", "Downloads");
  for (const d of [apps, downloads, hub, process.env.ASSAY_DATA]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(process.env.ASSAY_DATA, "settings.json"), JSON.stringify({ checkOnline: false, modelFolders: [downloads], hiddenItems: [] }));
  // Arrivals join the latest assay, which is also how a second sighting is recognised.
  const empty: AssayResult = { id: 1, startedAt: 0, finishedAt: 1, host: "t", items: [], findings: [], layers: [], vulnCheck: { ran: true, queried: 0 } };
  await fs.writeFile(path.join(process.env.ASSAY_DATA, "last-assay.json"), JSON.stringify(empty));

  notices = await import("./notices.js");
  assay = await import("./assay.js");
  specimen = (await import("./models/specimen.js")).specimenBytes();
  const { startWatching } = await import("./watch.js");
  const real = await canWatch(downloads);
  if (!real) console.log("# fs.watch is not available here; watching by polling instead");
  stop = await startWatching({ appDirs: [apps], settleMs: { app: SETTLE, store: SETTLE, file: SETTLE }, watch: real ? undefined : polling });
  // Let the file system watchers come up before anything lands.
  await sleep(300);
});

after(async () => {
  stop?.();
  await fs.rm(root, { recursive: true, force: true });
});

const about = async (name: string) => (await notices.noticesSince(0)).filter((n) => n.title.startsWith(`${name} `));

async function noticeFor(name: string) {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) {
    const [n] = await about(name);
    if (n) return n;
  }
  assert.fail(`no notice for ${name}`);
}

const itemsNamed = async (name: string) => (await assay.lastResult())!.items.filter((i) => i.name === name);

test("a new weight file is read once it stops changing, and raises one notice", async () => {
  const file = path.join(downloads, "arrival.pt");
  // A download in pieces that takes longer than the settle delay from first byte to last.
  const piece = Math.ceil(specimen.length / 12);
  let lastWrite = 0;
  for (let at = 0; at < specimen.length; at += piece) {
    lastWrite = Date.now();
    await fs.appendFile(file, specimen.subarray(at, at + piece));
    await sleep(100);
  }

  const n = await noticeFor("arrival.pt");
  assert.ok(n.at - lastWrite >= SETTLE - SLACK, `read ${n.at - lastWrite} ms after the last write`);
  assert.equal(n.title, "arrival.pt would run code if loaded");
  const [item] = await itemsNamed("arrival.pt");
  assert.equal(item.path, file);
  assert.equal(n.target, `#/item/${encodeURIComponent(item.id)}`);
  assert.ok((await assay.lastResult())!.findings.some((f) => f.itemId === item.id && f.kind === "code-on-load"));

  // The same file changing again is not a second arrival.
  await fs.appendFile(file, Buffer.alloc(1));
  await sleep(SETTLE * 2);
  assert.equal((await about("arrival.pt")).length, 1);
  assert.equal((await itemsNamed("arrival.pt")).length, 1);
});

// readApp reads property lists with plutil, which only macOS has.
test("a new .app is read and raises a notice", { skip: process.platform !== "darwin" }, async () => {
  const plist = (name: string, version: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>${name}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`;
  // Built elsewhere and moved in whole, as an installer does.
  const staged = path.join(root, "Specimen.app");
  const resources = path.join(staged, "Contents", "Frameworks", "Widget.framework", "Resources");
  await fs.mkdir(resources, { recursive: true });
  await fs.writeFile(path.join(staged, "Contents", "Info.plist"), plist("Specimen", "3.1"));
  await fs.writeFile(path.join(resources, "Info.plist"), plist("Widget", "2.0"));
  // Downloaded and never opened.
  execFileSync("xattr", ["-w", "com.apple.quarantine", "0081;66000000;Safari;", staged]);
  const app = path.join(apps, "Specimen.app");
  const landed = Date.now();
  await fs.rename(staged, app);

  const n = await noticeFor("Specimen");
  assert.ok(n.at - landed >= SETTLE - SLACK, `read ${n.at - landed} ms after it landed`);
  assert.equal(n.title, "Specimen checked");
  assert.match(n.body, /hasn’t been opened yet/);
  const [item] = await itemsNamed("Specimen");
  assert.equal(item.path, app);
  assert.equal(item.version, "3.1");
  assert.deepEqual(item.parts.map((p) => [p.name, p.version]), [["Widget", "2.0"]]);
});

test("a model added to the Hugging Face cache is read and raises one notice", async () => {
  const snapshot = path.join(hub, "models--acme--arrival", "snapshots", "0123456789");
  await fs.mkdir(snapshot, { recursive: true });
  await fs.writeFile(path.join(snapshot, "config.json"), "{}");
  await fs.writeFile(path.join(snapshot, "model.pt"), specimen);

  const n = await noticeFor("acme/arrival");
  assert.equal(n.title, "acme/arrival would run code if loaded");
  await fs.writeFile(path.join(snapshot, "README.md"), "more of the same model");
  await sleep(SETTLE * 2);
  assert.equal((await about("acme/arrival")).length, 1);
});
