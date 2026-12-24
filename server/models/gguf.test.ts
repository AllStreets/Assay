import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ggufBytes, kv } from "./fixtures.js";
import { readGguf } from "./gguf.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "assay-gguf-"));
after(() => fs.rm(dir, { recursive: true, force: true }));

async function write(name: string, bytes: Buffer) {
  const file = path.join(dir, name);
  await fs.writeFile(file, bytes);
  return file;
}

const TENSORS = [
  { name: "output.weight", dims: [8, 100], type: 1 },
  { name: "blk.1.attn_q.weight", dims: [8, 8], type: 12 },
  { name: "token_embd.weight", dims: [8, 100], type: 1 },
  { name: "blk.0.attn_q.weight", dims: [8, 8], type: 12 },
  { name: "blk.0.attn_norm.weight", dims: [8], type: 0 },
];

const model = (version: number) =>
  ggufBytes({
    version,
    metadata: [
      kv.string("general.architecture", "llama"),
      kv.string("general.name", "Tiny"),
      // Vocabulary arrays sit between the fields Assay wants, and have to be stepped over.
      kv.strings("tokenizer.ggml.tokens", ["<s>", "</s>", "a"]),
      kv.u32s("tokenizer.ggml.token_type", [1, 2, 3]),
      kv.u32("general.file_type", 15),
      kv.u32("llama.context_length", 4096),
      kv.u64("llama.block_count", 2),
    ],
    tensors: TENSORS,
  });

for (const version of [2, 3]) {
  test(`GGUF v${version}: architecture, parameters, quantization and context length`, async () => {
    const g = await readGguf(await write(`v${version}.gguf`, model(version)));
    assert.equal(g.version, version);
    assert.equal(g.architecture, "llama");
    assert.equal(g.name, "Tiny");
    assert.equal(g.parameters, 800 + 64 + 800 + 64 + 8);
    assert.equal(g.tensorCount, 5);
    assert.equal(g.quantization, "Q4_K_M");
    assert.equal(g.contextLength, 4096);
    assert.equal(g.layers, 2);
    assert.deepEqual(g.groups, [
      { name: "token_embd", count: 1, params: 800 },
      { name: "layer 0", count: 2, params: 72 },
      { name: "layer 1", count: 1, params: 64 },
      { name: "output", count: 1, params: 800 },
    ]);
  });
}

test("without general.file_type, quantization is the type holding most parameters", async () => {
  const g = await readGguf(await write("untyped.gguf", ggufBytes({ tensors: TENSORS })));
  assert.equal(g.quantization, "F16");
  assert.equal(g.architecture, undefined);
  assert.equal(g.contextLength, undefined);
});

test("a header cut off at any byte is rejected", async () => {
  const whole = model(3);
  for (let length = 0; length < whole.length; length++) {
    const file = await write("cut.gguf", whole.subarray(0, length));
    await assert.rejects(readGguf(file), Error, `cut to ${length} of ${whole.length} bytes`);
  }
});

test("corrupt headers are rejected", async () => {
  const patched = (at: number, v: number) => {
    const b = Buffer.from(model(3));
    b.writeUInt32LE(v, at);
    return b;
  };
  const cases: [string, Buffer, RegExp][] = [
    ["wrong magic", patched(0, 0), /Not a GGUF file/],
    ["version 1", patched(4, 1), /Unsupported GGUF version 1/],
    ["version 4", patched(4, 4), /Unsupported GGUF version 4/],
    ["tensor count past the end", patched(8, 0xffffffff), /Unexpected end of file/],
    ["metadata count past the end", patched(16, 0xffffffff), /./],
    ["key longer than any header", patched(24, 0xffffffff), /String too long/],
    ["unknown value type", ggufBytes({ metadata: [Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0x6b, 99, 0, 0, 0])] }), /Unknown GGUF value type 99/],
    // ggml tensors have at most four dimensions.
    ["too many dimensions", ggufBytes({ tensors: [{ name: "w", dims: [1, 1, 1, 1, 1], type: 0 }] }), /dimensions/],
  ];
  for (const [what, bytes, message] of cases) {
    await assert.rejects(readGguf(await write("bad.gguf", bytes)), message, what);
  }
});
