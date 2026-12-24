import assert from "node:assert/strict";
import test from "node:test";
import type { Finding, Item, Severity } from "../shared/types.js";
// The reach-weighted order is made where the page lists what needs attention.
import { attention } from "../web/src/format.js";
import { bySeverity } from "./findings.js";

const app = (id: string, reach?: string[]): Item => ({
  id, layer: "apps", kind: "app", name: id, evidence: "", parts: [], meta: reach ? { reach } : {},
});

const finding = (itemId: string, severity: Severity, n = 1, kind: Finding["kind"] = "vulnerability"): Finding => ({
  id: `${itemId}:${n}`, itemId, kind, severity, title: "", detail: "", evidence: "",
  advisory: { id: `${itemId}-${n}`, aliases: [], url: "" },
});

const order = (items: Item[], findings: Finding[]) => attention(items, [...findings].sort(bySeverity)).map((a) => a.item.id);

test("findings sort by severity, worst first", () => {
  const all: Severity[] = ["info", "medium", "critical", "low", "high"];
  assert.deepEqual(all.map((s) => finding(s, s)).sort(bySeverity).map((f) => f.severity), ["critical", "high", "medium", "low", "info"]);
});

test("at the same severity, apps that can see keystrokes or the screen come first", () => {
  const items = [app("nothing"), app("camera", ["Camera", "Microphone", "Photos"]), app("screen", ["ScreenCapture"]), app("both", ["ListenEvent", "ScreenCapture"])];
  // The apps without that access have more advisories, so only reach can put them last.
  const findings = [
    ...[1, 2, 3].map((n) => finding("nothing", "high", n)),
    ...[1, 2].map((n) => finding("camera", "high", n)),
    finding("screen", "high"),
    finding("both", "high"),
  ];
  assert.deepEqual(order(items, findings), ["both", "screen", "nothing", "camera"]);
});

test("severity outranks reach, and code that runs on load outranks both", () => {
  const items = [app("watcher", ["ListenEvent", "ScreenCapture"]), app("worse"), app("model")];
  const findings = [finding("watcher", "high"), finding("worse", "critical"), finding("model", "low", 1, "code-on-load")];
  assert.deepEqual(order(items, findings), ["model", "worse", "watcher"]);
});
