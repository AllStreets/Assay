// Runs the real MCP server over stdio against a stand-in engine that records every request,
// so nothing on this Mac is read or moved.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const requests: string[] = [];
const engine = createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  const body = req.url === "/api/assay"
    ? { items: [{ id: "tiny", name: "tiny.gguf", path: "/models/tiny.gguf" }], findings: [] }
    : { ok: true, message: "tiny.gguf is quarantined." };
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
});
const client = new Client({ name: "assay-test", version: "0.0.0" });

before(async () => {
  await new Promise<void>((done) => engine.listen(0, "127.0.0.1", done));
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("./mcp.ts", import.meta.url))],
    // The transport passes only a few variables on by default; tsx also needs TMPDIR.
    env: { ...(process.env as Record<string, string>), ASSAY_PORT: String((engine.address() as AddressInfo).port) },
  }));
});
beforeEach(() => { requests.length = 0; });
after(async () => {
  await client.close();
  engine.close();
});

const quarantine = (args: Record<string, unknown>) => client.callTool({ name: "quarantine", arguments: args });
const said = (r: Awaited<ReturnType<typeof quarantine>>) => (r.content as { text: string }[])[0].text;

test("the nine tools in the README are registered", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "get_item", "list_findings", "list_models", "quarantine", "recent_changes", "release", "run_assay", "summary", "which_carry",
  ]);
});

test("quarantine declares confirm as a required parameter", async () => {
  const { tools } = await client.listTools();
  assert.ok(tools.find((t) => t.name === "quarantine")!.inputSchema.required?.includes("confirm"));
});

for (const [label, args] of [
  ["missing", {}],
  ["false", { confirm: false }],
  ["the string \"true\"", { confirm: "true" }],
] as const) {
  test(`quarantine with confirm ${label} returns an error and moves nothing`, async () => {
    const r = await quarantine({ name: "tiny.gguf", ...args });
    assert.equal(r.isError, true);
    assert.match(said(r), /confirm/);
    assert.deepEqual(requests, []);
  });
}

test("quarantine with confirm true asks the engine to move the item", async () => {
  const r = await quarantine({ name: "tiny.gguf", confirm: true });
  assert.notEqual(r.isError, true);
  assert.deepEqual(requests, ["GET /api/assay", "POST /api/actions/quarantine"]);
});
