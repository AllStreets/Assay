import { test, before } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// A stub engine: replaces fetch, records every request, answers from fixed data.
const calls: { method: string; path: string }[] = [];
const item = { id: "i1", name: "Discord", kind: "app", layer: "apps", version: "1", path: "/Applications/Discord.app", parts: [], meta: {} };
const held = [{ id: "r1", name: "Discord", from: "/Applications/Discord.app", at: 0 }];
const assay = { id: "a1", finishedAt: 0, items: [item], findings: [], layers: {}, vulnCheck: null };

globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = new URL(url).pathname;
  const method = init?.method ?? "GET";
  calls.push({ method, path });
  const body = path === "/api/assay" ? assay : path === "/api/quarantine" ? held : path === "/api/changes" ? [] : path === "/api/progress" ? { running: false } : { ok: true };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

let client: Client;
before(async () => {
  process.env.ASSAY_MCP_NO_STDIO = "1";
  const { server } = await import("./mcp.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});

const posts = () => calls.filter((c) => c.method === "POST");
const textOf = (r: any) => r.content[0].text as string;

test("lists the nine tools", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_item", "list_findings", "list_models", "quarantine", "recent_changes", "release", "run_assay", "summary", "which_carry"]);
});

test("read tools answer from the engine", async () => {
  const r: any = await client.callTool({ name: "get_item", arguments: { name: "discord" } });
  assert.match(textOf(r), /Discord/);
});

test("quarantine refuses without confirm and sends nothing", async () => {
  calls.length = 0;
  for (const args of [{ name: "Discord" }, { name: "Discord", confirm: false }]) {
    const r: any = await client.callTool({ name: "quarantine", arguments: args });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /confirm: true/);
  }
  assert.equal(posts().length, 0);
});

test("quarantine acts with confirm: true", async () => {
  calls.length = 0;
  const r: any = await client.callTool({ name: "quarantine", arguments: { name: "Discord", confirm: true } });
  assert.notEqual(r.isError, true);
  assert.deepEqual(posts().map((c) => c.path), ["/api/actions/quarantine"]);
});

test("release refuses without confirm, lists without a name, acts with confirm", async () => {
  calls.length = 0;
  const refused: any = await client.callTool({ name: "release", arguments: { name: "Discord" } });
  assert.equal(refused.isError, true);
  const listed: any = await client.callTool({ name: "release", arguments: {} });
  assert.match(textOf(listed), /Discord/);
  assert.equal(posts().length, 0);
  const done: any = await client.callTool({ name: "release", arguments: { name: "Discord", confirm: true } });
  assert.notEqual(done.isError, true);
  assert.deepEqual(posts().map((c) => c.path), ["/api/actions/release"]);
});
