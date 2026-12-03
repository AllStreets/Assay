import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";

// The cache lives under ASSAY_DATA, which is read when the modules load, so point it
// at a throwaway directory before importing anything from the server.
process.env.ASSAY_DATA = mkdtempSync(path.join(os.tmpdir(), "assay-osv-test-"));
const { cvss3, check } = await import("./osv.js");
const { getSettings, updateSettings } = await import("../store.js");

// Reference scores from the FIRST CVSS v3.1 calculator.
test("cvss3 matches the reference calculator", () => {
  assert.equal(cvss3("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), 9.8);
  assert.equal(cvss3("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H"), 10);
  assert.equal(cvss3("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N"), 6.1);
  assert.equal(cvss3("CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N"), 5.5);
  assert.equal(cvss3("CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N"), 5.9);
  assert.equal(cvss3("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N"), 0);
  assert.equal(cvss3("CVSS:4.0/AV:N"), undefined);
});

const realFetch = globalThis.fetch;
let calls: { url: string; body?: any }[] = [];

// A stub OSV.dev: the batch endpoint says the first query has one advisory; the
// detail endpoint returns that advisory.
function stubFetch() {
  calls = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (url.endsWith("/querybatch")) {
      return json({ results: body.queries.map((_: unknown, i: number) => (i === 0 ? { vulns: [{ id: "GHSA-test-0001", modified: "2024-01-01T00:00:00Z" }] } : {})) });
    }
    if (url.includes("/vulns/")) {
      return json({ id: "GHSA-test-0001", summary: "Test advisory", database_specific: { severity: "HIGH" }, affected: [{ package: { name: "left-pad", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.3.1" }] }] }] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

beforeEach(stubFetch);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const batchCalls = () => calls.filter((c) => c.url.endsWith("/querybatch"));

test("one batched request carries only ecosystem, name and version", async () => {
  const out = await check([
    { ecosystem: "npm", name: "left-pad", version: "1.3.0" },
    { ecosystem: "PyPI", name: "requests", version: "2.31.0" },
    { ecosystem: "npm", name: "left-pad", version: "1.3.0" }, // duplicate is sent once
  ]);
  assert.equal(batchCalls().length, 1);
  assert.deepEqual(batchCalls()[0].body, {
    queries: [
      { package: { name: "left-pad", ecosystem: "npm" }, version: "1.3.0" },
      { package: { name: "requests", ecosystem: "PyPI" }, version: "2.31.0" },
    ],
  });
  // Nothing else in any request: no headers-of-interest, no extra body fields.
  for (const c of calls) {
    if (c.body) assert.deepEqual(Object.keys(c.body), ["queries"]);
  }
  const advisories = out.get("npm:left-pad@1.3.0");
  assert.equal(advisories?.length, 1);
  assert.equal(advisories?.[0].severity, "high");
  assert.equal(advisories?.[0].fixed, "1.3.1");
});

test("a repeat of the same lookup is served from the cache with no fetch", async () => {
  const queries = [{ ecosystem: "npm" as const, name: "cache-me", version: "9.9.9" }];
  await check(queries);
  assert.ok(calls.length > 0, "the first call reaches the network");
  calls = [];
  const again = await check(queries);
  assert.equal(calls.length, 0);
  assert.equal(again.get("npm:cache-me@9.9.9")?.[0].id, "GHSA-test-0001");
});

test("nothing to check means no fetch", async () => {
  await check([]);
  await check([{ ecosystem: "npm", name: "no-version", version: "" }]);
  assert.equal(calls.length, 0);
});

test("the off switch is stored in settings and defaults to on", async () => {
  assert.equal((await getSettings()).checkOnline, true);
  assert.equal((await updateSettings({ checkOnline: false })).checkOnline, false);
  assert.equal((await getSettings()).checkOnline, false);
  await updateSettings({ checkOnline: true });
});
