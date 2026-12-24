import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Item } from "../shared/types.js";
import { REACH_LABEL, reachWeight as pageWeight } from "../web/src/format.js";
import { attachReach, REACH, reachWeight } from "./grants.js";
import { run } from "./run.js";

// Every service Assay counts, written out so a changed label or weight has to be meant.
const EXPECTED: [string, string, number][] = [
  ["SystemPolicyAllFiles", "Full Disk Access", 5],
  ["Accessibility", "Can control your Mac", 5],
  ["ListenEvent", "Sees your keystrokes", 5],
  ["ScreenCapture", "Can record your screen", 4],
  ["PostEvent", "Sends keystrokes and clicks", 4],
  ["AppleEvents", "Controls other apps", 3],
  ["Microphone", "Microphone", 3],
  ["Camera", "Camera", 3],
  ["AudioCapture", "Records system audio", 3],
  ["AddressBook", "Contacts", 2],
  ["Photos", "Photos", 2],
  ["Calendar", "Calendars", 1],
  ["SystemPolicyDocumentsFolder", "Documents folder", 1],
  ["SystemPolicyDesktopFolder", "Desktop folder", 1],
  ["SystemPolicyDownloadsFolder", "Downloads folder", 1],
];

const app = (id: string, meta: Item["meta"] = {}): Item => ({
  id, layer: "apps", kind: "app", name: id, path: `/Applications/${id}.app`, evidence: "", parts: [],
  meta: { bundleId: `test.${id}`, ...meta },
});

// service, client, client_type (0 = bundle id, 1 = path), auth_value (2 = allowed, 3 = limited)
type Grant = [string, string, number, number];

async function tempDir(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "assay-tcc-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seed(dir: string, name: string, grants: Grant[]) {
  const db = path.join(dir, name);
  const rows = grants.map(([s, c, type, auth]) => `('kTCCService${s}','${c}',${type},${auth})`);
  const sql = `create table access (service text, client text, client_type integer, auth_value integer); insert into access values ${rows.join(",")};`;
  const r = await run("/usr/bin/sqlite3", [db, sql]);
  assert.ok(r.ok, r.stderr);
  return db;
}

test("each TCC service maps to its reach, strongest first", async (t) => {
  // Seeded weakest first, so the order that comes back is attachReach's own.
  const db = await seed(await tempDir(t), "TCC.db", [...EXPECTED].reverse().map(([s]) => [s, "test.all", 0, 2]));
  const all = app("all");
  assert.deepEqual(await attachReach([all], [db]), { read: true, reason: undefined });

  const reach = all.meta.reach as string[];
  assert.deepEqual([...reach].sort(), EXPECTED.map(([s]) => s).sort());
  assert.deepEqual(reach.map((s) => REACH[s].weight), EXPECTED.map(([, , w]) => w));
  assert.deepEqual(
    Object.fromEntries(Object.entries(REACH).map(([s, r]) => [s, [r.label, r.weight]])),
    Object.fromEntries(EXPECTED.map(([s, l, w]) => [s, [l, w]])),
  );
  assert.equal(reachWeight(all), EXPECTED.reduce((a, [, , w]) => a + w, 0));
});

test("the page names and weighs each service the way the engine does", () => {
  assert.deepEqual(REACH_LABEL, Object.fromEntries(EXPECTED.map(([s, l]) => [s, l])));
  for (const [s, , w] of EXPECTED) assert.equal(pageWeight(app("one", { reach: [s] })), w, s);
});

test("only allowed grants of counted services reach the app they belong to", async (t) => {
  const dir = await tempDir(t);
  const user = await seed(dir, "user.db", [
    ["Camera", "test.byid", 0, 2],
    ["Photos", "test.byid", 0, 3],
    ["Microphone", "test.byid", 0, 0],
    ["Liverpool", "test.byid", 0, 2],
    ["ScreenCapture", "test.stranger", 0, 2],
    ["ListenEvent", "/Applications/bypath.app/Contents/MacOS/helper", 1, 2],
  ]);
  const system = await seed(dir, "system.db", [
    ["Accessibility", "test.byid", 0, 2],
    ["Camera", "test.byid", 0, 2],
  ]);
  const byid = app("byid");
  const bypath = app("bypath");
  const none = app("none", { reach: ["Camera"] });
  await attachReach([byid, bypath, none], [user, system]);

  assert.deepEqual(byid.meta.reach, ["Accessibility", "Camera", "Photos"]);
  assert.deepEqual(bypath.meta.reach, ["ListenEvent"]);
  assert.equal(none.meta.reach, undefined, "a grant that was taken back is cleared");
});

test("without Full Disk Access the reason says so", async (t) => {
  const db = await seed(await tempDir(t), "TCC.db", [["ScreenCapture", "test.one", 0, 2]]);
  // A file this process may not open stands in for one macOS is guarding.
  await fs.chmod(db, 0o000);
  const one = app("one");
  const access = await attachReach([one], [db]);

  assert.equal(access.read, false);
  assert.equal(access.reason, "Assay needs Full Disk Access to read the permissions you’ve granted.");
  assert.equal(one.meta.reach, undefined);
});

test("a database that is broken for another reason reports that reason", async (t) => {
  const db = path.join(await tempDir(t), "TCC.db");
  await fs.writeFile(db, "this is not a database, and is long enough that sqlite reads a header from it\n".repeat(20));
  const access = await attachReach([app("one")], [db]);

  assert.equal(access.read, false);
  assert.match(access.reason ?? "", /not a database/);
});

test("one readable database is enough to count as read", async (t) => {
  const dir = await tempDir(t);
  const db = await seed(dir, "TCC.db", [["ScreenCapture", "test.one", 0, 2]]);
  const one = app("one");
  assert.deepEqual(await attachReach([one], [db, path.join(dir, "missing.db")]), { read: true, reason: undefined });
  assert.deepEqual(one.meta.reach, ["ScreenCapture"]);
});
