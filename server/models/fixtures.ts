// Tiny model files for tests, built byte by byte so no real weights are needed.

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

// GGUF value type numbers, from the format's specification.
export const kv = {
  u32: (key: string, v: number) => Buffer.concat([str(key), u32(4), u32(v)]),
  string: (key: string, v: string) => Buffer.concat([str(key), u32(8), str(v)]),
  u64: (key: string, v: number) => Buffer.concat([str(key), u32(10), u64(v)]),
  strings: (key: string, v: string[]) => Buffer.concat([str(key), u32(9), u32(8), u64(v.length), ...v.map(str)]),
  u32s: (key: string, v: number[]) => Buffer.concat([str(key), u32(9), u32(4), u64(v.length), ...v.map(u32)]),
};

// A tensor's type is a ggml type number: 0 is F32, 1 is F16, 12 is Q4_K.
export interface FixtureTensor {
  name: string;
  dims: number[];
  type: number;
}

export function ggufBytes({ version = 3, metadata = [] as Buffer[], tensors = [] as FixtureTensor[] } = {}) {
  const table = tensors.map((t) => Buffer.concat([str(t.name), u32(t.dims.length), ...t.dims.map(u64), u32(t.type), u64(0)]));
  return Buffer.concat([Buffer.from("GGUF"), u32(version), u64(tensors.length), u64(metadata.length), ...metadata, ...table]);
}

// Wraps any text as a safetensors header, so tests can also write broken ones.
export function safetensorsRaw(header: string) {
  return Buffer.concat([u64(Buffer.byteLength(header)), Buffer.from(header)]);
}

export function safetensorsBytes(tensors: Record<string, { dtype: string; shape: number[] }>, metadata?: Record<string, string>) {
  const header: Record<string, unknown> = metadata ? { __metadata__: metadata } : {};
  for (const [name, t] of Object.entries(tensors)) header[name] = { ...t, data_offsets: [0, 0] };
  return safetensorsRaw(JSON.stringify(header));
}
