import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { build } from "plist";
import { readApp } from "./apps.js";

// A folder is a nested object, a packed file is its text, and an unpacked file lives beside the archive.
type Tree = { [name: string]: Tree | string | Unpacked };
class Unpacked {
  constructor(readonly text: string) {}
}

const pkg = (name: string, version: string) => JSON.stringify({ name, version });

async function put(file: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}

// The asar layout: two pickles (the header's size, then the header's JSON padded to 4 bytes), then file bytes.
async function writeAsar(file: string, tree: Tree) {
  const data: Buffer[] = [];
  let offset = 0;
  const index = async (dir: Tree, rel: string): Promise<object> => {
    const files: Record<string, object> = {};
    for (const [name, node] of Object.entries(dir)) {
      const at = path.join(rel, name);
      if (node instanceof Unpacked) {
        await put(path.join(`${file}.unpacked`, at), node.text);
        files[name] = { size: Buffer.byteLength(node.text), unpacked: true };
      } else if (typeof node === "string") {
        const bytes = Buffer.from(node);
        files[name] = { size: bytes.length, offset: String(offset) };
        offset += bytes.length;
        data.push(bytes);
      } else files[name] = await index(node, at);
    }
    return { files };
  };
  const json = Buffer.from(JSON.stringify(await index(tree, "")));
  const padded = Math.ceil(json.length / 4) * 4;
  const head = Buffer.alloc(16 + padded);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + padded, 4);
  head.writeUInt32LE(4 + padded, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  await put(file, Buffer.concat([head, ...data]));
}

// A bare .app in a temporary folder, removed when the test ends.
async function makeApp(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "assay-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = path.join(dir, "Fixture.app");
  await put(path.join(app, "Contents", "Info.plist"), build({ CFBundleName: "Fixture", CFBundleShortVersionString: "2.1.0", CFBundleIdentifier: "test.assay.fixture" }));
  return { app, asar: path.join(app, "Contents", "Resources", "app.asar") };
}

// macOS frameworks keep their files under Versions/A, reached through the Current link.
async function addFramework(app: string, name: string, info: Record<string, string>) {
  const versions = path.join(app, "Contents", "Frameworks", `${name}.framework`, "Versions");
  await put(path.join(versions, "A", "Resources", "Info.plist"), build(info));
  await fs.symlink("A", path.join(versions, "Current"));
}

test("an Electron app reports its framework version and every package in app.asar", async (t) => {
  const { app, asar } = await makeApp(t);
  await addFramework(app, "Electron Framework", { CFBundleVersion: "31.7.7" });
  await addFramework(app, "Squirrel", { CFBundleShortVersionString: "1.0" });
  await writeAsar(asar, {
    "package.json": pkg("fixture", "2.1.0"),
    node_modules: {
      ".bin": { tool: "#!/bin/sh\n" },
      ms: { "package.json": pkg("ms", "2.1.3") },
      "@scope": {
        alpha: {
          "package.json": pkg("@scope/alpha", "1.2.3"),
          // A second copy of ms at another version, and a scope inside a scope's package.
          node_modules: {
            ms: { "package.json": pkg("ms", "2.0.0") },
            "@deep": { beta: { "package.json": pkg("@deep/beta", "0.4.0") } },
          },
        },
        gamma: { "package.json": pkg("@scope/gamma", "5.0.0") },
      },
      native: { "package.json": new Unpacked(pkg("native", "7.8.9")) },
    },
  });

  const item = await readApp(app);
  assert.ok(item);
  assert.equal(item.name, "Fixture");
  assert.equal(item.version, "2.1.0");
  assert.equal(item.meta.electron, "31.7.7");
  const npm = (name: string, version: string, at: string) => ({ ecosystem: "npm", name, version, via: `app.asar/${at}` });
  assert.deepEqual(item.parts, [
    { ecosystem: "npm", name: "electron", version: "31.7.7", via: "Contents/Frameworks/Electron Framework.framework" },
    { ecosystem: "framework", name: "Squirrel", version: "1.0", via: "Contents/Frameworks/Squirrel.framework" },
    npm("ms", "2.1.3", "node_modules/ms"),
    npm("@scope/alpha", "1.2.3", "node_modules/@scope/alpha"),
    npm("ms", "2.0.0", "node_modules/@scope/alpha/node_modules/ms"),
    npm("@deep/beta", "0.4.0", "node_modules/@scope/alpha/node_modules/@deep/beta"),
    npm("@scope/gamma", "5.0.0", "node_modules/@scope/gamma"),
    npm("native", "7.8.9", "node_modules/native"),
  ]);
});

test("a malformed app.asar yields no parts and does not throw", async (t) => {
  const { app, asar } = await makeApp(t);
  const header = (jsonLen: number, body: string) => {
    const head = Buffer.alloc(16);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(8 + body.length, 4);
    head.writeUInt32LE(4 + body.length, 8);
    head.writeUInt32LE(jsonLen, 12);
    return Buffer.concat([head, Buffer.from(body)]);
  };
  const cases: [string, Buffer][] = [
    ["empty", Buffer.alloc(0)],
    ["shorter than its header", Buffer.from([4, 0, 0])],
    ["index that is not JSON", header(8, "not json")],
    ["index cut off part way", header(400, '{"files":{"node_modules":')],
    ["index that is null", header(4, "null")],
    ["index length past the limit", header(0xffffffff, "{}")],
  ];
  for (const [label, bytes] of cases) {
    await put(asar, bytes);
    const item = await readApp(app);
    assert.deepEqual(item?.parts, [], label);
  }
});
