import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { ModelFile } from "../../shared/types.js";
import { ggufBytes, kv, safetensorsBytes } from "../models/fixtures.js";

// The collectors read fixed places under the home folder and cache what they read. Both are
// resolved on import, so point them at a temp directory first: the tests then see only
// their own fixtures and never touch the real cache.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "assay-"));
process.env.HOME = home;
process.env.ASSAY_DATA = path.join(home, "assay-data");
delete process.env.HF_HUB_CACHE;
delete process.env.HF_HOME;
const { collectModels, merge, readWeights } = await import("./models.js");
after(() => fs.rm(home, { recursive: true, force: true }));

async function put(file: string, bytes: Buffer | string) {
  const p = path.join(home, file);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, bytes);
  return p;
}

const gguf = ggufBytes({
  metadata: [kv.string("general.architecture", "llama"), kv.u32("general.file_type", 15), kv.u32("llama.context_length", 4096)],
  tensors: [{ name: "token_embd.weight", dims: [8, 100], type: 12 }],
});
// Loose files under 1 MB are skipped, so pad these the way tensor data would.
const bigGguf = Buffer.concat([gguf, Buffer.alloc(1_100_000)]);

const shard1 = safetensorsBytes({
  "model.embed_tokens.weight": { dtype: "BF16", shape: [100, 8] },
  "model.layers.0.mlp.weight": { dtype: "BF16", shape: [8, 8] },
});
const shard2 = safetensorsBytes({
  "model.layers.0.self_attn.weight": { dtype: "BF16", shape: [8, 8] },
  "model.layers.1.mlp.weight": { dtype: "BF16", shape: [8, 8] },
});

// A pickle the scanner can't follow to the end must never be called safe.
test("an unreadable pickle fails closed", async () => {
  // Protocol 2 header, then an opcode that doesn't exist.
  const file = await put("broken/broken.pt", Buffer.concat([Buffer.from([0x80, 0x02, 0xff]), Buffer.alloc(2_000_000)]));
  const r = await readWeights(file);
  assert.ok(r.file.error, "the scan reports an error");
  assert.equal(r.file.format, "pickle");
  assert.equal(merge([r]).safeToLoad, false);
});

test("a truncated GGUF or safetensors file is reported as an error, not thrown", async () => {
  for (const [name, bytes] of [["cut.gguf", gguf], ["cut.safetensors", shard1]] as const) {
    const r = await readWeights(await put(`broken/${name}`, bytes.subarray(0, bytes.length - 5)));
    assert.ok(r.file.error, `${name} reports an error`);
    assert.equal(r.report, undefined, `${name} contributes no figures`);
  }
});

test("merge adds up the shards of a multi-file model", async () => {
  const read = await Promise.all([
    put("shards/model-00001-of-00002.safetensors", shard1),
    put("shards/model-00002-of-00002.safetensors", shard2),
  ].map(async (p) => readWeights(await p)));
  const m = merge(read);
  assert.equal(m.format, "safetensors");
  assert.equal(m.parameters, 800 + 64 + 64 + 64);
  assert.equal(m.tensorCount, 4);
  assert.equal(m.quantization, "BF16");
  assert.equal(m.files.length, 2);
  assert.equal(m.safeToLoad, true);
  // Layer 0 is split across both shards and comes out as one group.
  assert.deepEqual(m.groups, [
    { name: "model.embed_tokens", count: 1, params: 800 },
    { name: "layer 0", count: 2, params: 128 },
    { name: "layer 1", count: 1, params: 64 },
  ]);
});

test("merge takes its description from the largest readable file, and one unsafe file taints the model", () => {
  const file = (format: ModelFile["format"], sizeBytes: number, extra: Partial<ModelFile> = {}): ModelFile => ({ path: `${format}-${sizeBytes}`, format, sizeBytes, ...extra });
  const m = merge([
    { file: file("gguf", 10), report: { architecture: "clip", quantization: "F16", parameters: 5 } },
    { file: file("gguf", 500), report: { architecture: "llama", quantization: "Q4_K_M", parameters: 100 } },
    { file: file("pickle", 900, { imports: [{ module: "os", name: "system", verdict: "dangerous" }] }) },
  ]);
  assert.equal(m.architecture, "llama");
  assert.equal(m.quantization, "Q4_K_M");
  assert.equal(m.parameters, 105);
  assert.equal(m.format, "pickle");
  assert.equal(m.safeToLoad, false);
});

test("models are found in Ollama, the Hugging Face cache, LM Studio and user folders", async () => {
  await put(".ollama/models/blobs/sha256-aaa", gguf);
  await put(
    ".ollama/models/manifests/registry.ollama.ai/library/tiny/latest",
    JSON.stringify({ layers: [{ mediaType: "application/vnd.ollama.image.model", digest: "sha256:aaa", size: gguf.length }] }),
  );

  const repo = ".cache/huggingface/hub/models--acme--tiny";
  await put(`${repo}/refs/main`, "0123456789abcdef");
  await put(`${repo}/snapshots/0123456789abcdef/config.json`, JSON.stringify({ architectures: ["LlamaForCausalLM"], max_position_embeddings: 2048, num_hidden_layers: 2 }));
  // Real snapshots hold symlinks into the repo's blob store.
  for (const [n, bytes] of [shard1, shard2].entries()) {
    const blob = await put(`${repo}/blobs/shard${n}`, bytes);
    await fs.symlink(blob, path.join(home, repo, "snapshots/0123456789abcdef", `model-0000${n + 1}-of-00002.safetensors`));
  }

  await put(".lmstudio/models/acme/tiny/studio.gguf", bigGguf);
  await put("Downloads/loose.gguf", bigGguf);

  const items = await collectModels(() => {});
  assert.deepEqual(items.map((i) => [i.kind, i.name, i.meta.source]), [
    ["ollama-model", "tiny", "registry.ollama.ai"],
    ["hf-model", "acme/tiny", "Hugging Face"],
    ["model-file", "studio.gguf", "LM Studio"],
    ["model-file", "loose.gguf", "~/Downloads"],
  ]);
  for (const i of items.filter((i) => i.kind !== "hf-model")) {
    assert.deepEqual(
      [i.model?.format, i.model?.architecture, i.model?.parameters, i.model?.quantization, i.model?.contextLength],
      ["gguf", "llama", 800, "Q4_K_M", 4096],
      i.name,
    );
  }
  // Safetensors headers carry no architecture or context length; config.json supplies them.
  const hf = items[1].model!;
  assert.deepEqual(
    [hf.format, hf.architecture, hf.parameters, hf.quantization, hf.contextLength, hf.layers],
    ["safetensors", "LlamaForCausalLM", 992, "BF16", 2048, 2],
  );
});
