import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { safetensorsBytes, safetensorsRaw } from "./fixtures.js";
import { readSafetensors } from "./pickle.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "assay-st-"));
after(() => fs.rm(dir, { recursive: true, force: true }));

async function write(name: string, bytes: Buffer) {
  const file = path.join(dir, name);
  await fs.writeFile(file, bytes);
  return file;
}

const model = safetensorsBytes(
  {
    "model.embed_tokens.weight": { dtype: "BF16", shape: [100, 8] },
    "model.layers.0.self_attn.q_proj.weight": { dtype: "BF16", shape: [8, 8] },
    "model.layers.0.input_layernorm.weight": { dtype: "F32", shape: [8] },
    "model.step": { dtype: "I64", shape: [] },
  },
  { format: "pt" },
);

test("safetensors: parameters, quantization and tensor groups", async () => {
  const s = await readSafetensors(await write("model.safetensors", model));
  assert.equal(s.parameters, 800 + 64 + 8 + 1);
  assert.equal(s.tensors, 4);
  assert.equal(s.dtype, "BF16");
  assert.deepEqual(s.metadata, { format: "pt" });
  assert.deepEqual(s.groups, [
    { name: "model.embed_tokens", count: 1, params: 800 },
    { name: "layer 0", count: 2, params: 72 },
    { name: "model.step", count: 1, params: 1 },
  ]);
});

test("a header cut off at any byte is rejected", async () => {
  for (let length = 0; length < model.length; length++) {
    const file = await write("cut.safetensors", model.subarray(0, length));
    await assert.rejects(readSafetensors(file), Error, `cut to ${length} of ${model.length} bytes`);
  }
});

test("corrupt headers are rejected", async () => {
  const cases: [string, Buffer][] = [
    ["zero length", Buffer.alloc(16)],
    ["absurd length", Buffer.alloc(16, 0xff)],
    ["not JSON", safetensorsRaw("{not json")],
    ["null", safetensorsRaw("null")],
    ["an array", safetensorsRaw("[]")],
    ["a tensor that is not an object", safetensorsRaw('{"w":null}')],
    ["a tensor with no shape", safetensorsRaw('{"w":{"dtype":"F32"}}')],
    ["a tensor with no dtype", safetensorsRaw('{"w":{"shape":[2]}}')],
    ["a shape of strings", safetensorsRaw('{"w":{"dtype":"F32","shape":["2"]}}')],
    ["a negative dimension", safetensorsRaw('{"w":{"dtype":"F32","shape":[-2]}}')],
  ];
  for (const [what, bytes] of cases) {
    await assert.rejects(readSafetensors(await write("bad.safetensors", bytes)), Error, what);
  }
});
