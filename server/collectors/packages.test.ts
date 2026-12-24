import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import type { Item } from "../../shared/types.js";
import { run, type RunResult } from "../run.js";

// The paths module reads HOME when it loads, so point it at a temp directory before
// importing the collectors.
let home: string;
let packages: typeof import("./packages.js");

const ok = (stdout: string): RunResult => ({ stdout, stderr: "", ok: true });
const failed = (stderr = ""): RunResult => ({ stdout: "", stderr, ok: false });

async function script(file: string, body: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

// A stand-in npm. It records any npm settings it can see, and like the real one it obeys
// npm_config_prefix, so a leaked setting would point every install at the same folder.
async function nodeInstall(dir: string, version: string, pkg: string) {
  const prefix = path.join(home, dir);
  const bin = path.join(prefix, "bin");
  await script(path.join(bin, "node"), `echo v${version}`);
  const tree = JSON.stringify({ dependencies: { [pkg]: { version: "1.0.0", dependencies: { [`${pkg}-dep`]: { version: "2.0.0" } } } } });
  const npm = await script(path.join(bin, "npm"), [
    `/usr/bin/env | /usr/bin/grep -i '^npm_config_' >> '${bin}/leaked'`,
    `case "$1" in`,
    `  root) echo "\${npm_config_prefix:-\${NPM_CONFIG_PREFIX:-${prefix}}}/lib/node_modules" ;;`,
    `  ls) echo '${tree}' ;;`,
    `esac`,
  ].join("\n"));
  return { bin, npm, root: path.join(prefix, "lib", "node_modules") };
}

before(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "assay-packages-")));
  process.env.HOME = home;
  process.env.ASSAY_DATA = path.join(home, "data");
  packages = await import("./packages.js");
});

after(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

test("two Node installs are both read, labelled, and kept apart from inherited npm settings", async (t) => {
  const nvm = await nodeInstall(".nvm/versions/node/v22.1.0", "22.1.0", "alpha");
  const asdf = await nodeInstall(".asdf/installs/nodejs/20.2.0", "20.2.0", "beta");
  const fakes = [nvm, asdf];

  const inherited = { npm_config_prefix: path.join(home, "wrong"), NPM_CONFIG_PREFIX: path.join(home, "wrong"), npm_config_registry: "http://wrong.invalid" };
  const saved = Object.keys(inherited).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, inherited);
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Only the stand-ins really run; whatever is installed on this Mac answers with nothing.
  const items = await packages.collectPackages(() => {}, async (cmd, args, timeout) => {
    const isFake = fakes.some((f) => cmd === path.join(f.bin, "node") || (cmd === "/bin/sh" && args[1]?.includes(`'${f.npm}'`)));
    return isFake ? run(cmd, args, timeout) : failed();
  });

  const found = items.filter((i) => i.kind === "npm-global").sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(
    found.map((i) => [i.name, i.meta.envLabel, i.meta.bin, i.path]),
    [
      ["alpha", "Node 22.1.0 (nvm)", nvm.bin, path.join(nvm.root, "alpha")],
      ["beta", "Node 20.2.0 (asdf)", asdf.bin, path.join(asdf.root, "beta")],
    ],
  );
  assert.deepEqual(found[0].parts.map((p) => p.via), ["alpha", "alpha/alpha-dep"]);
  for (const f of fakes) assert.equal(await fs.readFile(path.join(f.bin, "leaked"), "utf8"), "", "npm saw no npm_config_* settings");
});

test("a crashing pip falls back to Python's package metadata, only for that install", async () => {
  const healthy = await script(path.join(home, ".pyenv", "versions", "3.12.1", "bin", "python3"), "");
  const broken = await script(path.join(home, ".pyenv", "versions", "3.11.4", "bin", "python3"), "");
  const prefix = (py: string) => path.dirname(path.dirname(py));
  const metadataReads: string[] = [];
  const streamed: Item[] = [];

  const items = await packages.collectPackages((i) => streamed.push(i), async (cmd, args) => {
    if (cmd !== healthy && cmd !== broken) return failed();
    if (args[0] === "-m") {
      return cmd === healthy
        ? ok(JSON.stringify([{ name: "requests", version: "2.32.0" }]))
        : failed("Traceback (most recent call last):\n  pip._vendor.packaging.version.InvalidVersion: Invalid version: 'x'");
    }
    if (args[1]?.includes("importlib.metadata")) {
      metadataReads.push(cmd);
      return ok(JSON.stringify([{ name: "Flask", version: "3.0.0" }]));
    }
    return ok(`${prefix(cmd)}\n${cmd === healthy ? "3.12.1" : "3.11.4"}\n`);
  });

  assert.deepEqual(metadataReads, [broken]);
  const found = items.filter((i) => i.kind === "pip").sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(
    found.map((i) => [i.name, i.version, i.meta.envLabel, i.meta.environment, i.evidence]),
    [
      ["Flask", "3.0.0", "Python 3.11.4 (pyenv)", prefix(broken), `Python’s package metadata in ${prefix(broken)}`],
      ["requests", "2.32.0", "Python 3.12.1 (pyenv)", prefix(healthy), `pip list in ${prefix(healthy)}`],
    ],
  );
  assert.deepEqual(streamed, items);
});
