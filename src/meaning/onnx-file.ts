// Reads the weights of the embedding model straight from the published .onnx file. The file is a
// protobuf message; only the position of its tensors is parsed, and nothing in it is executed. The
// rows of the large table of token vectors are read when a token needs them, so that the table does
// not have to be held in memory by every process.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

/** Names one file on the disk. A model that was replaced or written over is another one under the same path. */
export function fileIdentity(at: string | number): string | undefined {
  try {
    const s = typeof at === 'number' ? fstatSync(at) : statSync(at);
    return `${s.dev}:${s.ino}:${s.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** A tensor stored in the file, by where its bytes are. */
export interface TensorAt {
  name: string;
  dims: number[];
  type: number;
  offset: number;
  bytes: number;
}

const FLOAT = 1;
const INT8 = 3;

/** Walks the fields of one protobuf message between two offsets of the file. */
function* fields(fd: number, start: number, end: number): Generator<{ field: number; wire: number; value: number; at: number }> {
  const buf = Buffer.alloc(20);
  let at = start;
  const varint = (from: number): [number, number] => {
    const got = readSync(fd, buf, 0, 10, from);
    let value = 0;
    let scale = 1;
    for (let i = 0; i < got; i++) {
      value += (buf[i] & 0x7f) * scale;
      if (buf[i] < 0x80) return [value, from + i + 1];
      scale *= 128;
    }
    throw new Error('The model file is damaged');
  };
  while (at < end) {
    let tag: number;
    [tag, at] = varint(at);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let value = 0;
    if (wire === 0) [value, at] = varint(at);
    else if (wire === 2) [value, at] = varint(at);
    else if (wire !== 1 && wire !== 5) throw new Error('The model file is damaged');
    if (wire === 2 && (value < 0 || at + value > end)) throw new Error('The model file is damaged');
    yield { field, wire, value, at };
    at += wire === 2 ? value : wire === 1 ? 8 : wire === 5 ? 4 : 0;
  }
  if (at !== end) throw new Error('The model file is damaged');
}

function readText(fd: number, at: number, length: number): string {
  const buf = Buffer.alloc(length);
  readSync(fd, buf, 0, length, at);
  return buf.toString('utf8');
}

/** The initializers of the graph: ModelProto.graph = 7, GraphProto.initializer = 5, TensorProto dims = 1, data_type = 2, name = 8, raw_data = 9. */
export function tensors(fd: number): TensorAt[] {
  const out: TensorAt[] = [];
  for (const g of fields(fd, 0, fstatSync(fd).size)) {
    if (g.field !== 7 || g.wire !== 2) continue;
    for (const t of fields(fd, g.at, g.at + g.value)) {
      if (t.field !== 5 || t.wire !== 2) continue;
      const tensor: TensorAt = { name: '', dims: [], type: 0, offset: 0, bytes: 0 };
      for (const f of fields(fd, t.at, t.at + t.value)) {
        if (f.field === 1 && f.wire === 0) tensor.dims.push(f.value);
        else if (f.field === 1 && f.wire === 2) tensor.dims.push(...packed(fd, f.at, f.value));
        else if (f.field === 2) tensor.type = f.value;
        else if (f.field === 8) tensor.name = readText(fd, f.at, f.value);
        else if (f.field === 9) { tensor.offset = f.at; tensor.bytes = f.value; }
      }
      out.push(tensor);
    }
  }
  return out;
}

/** A packed list of varints, as protobuf writes repeated numbers. */
function packed(fd: number, at: number, length: number): number[] {
  const buf = Buffer.alloc(length);
  readSync(fd, buf, 0, length, at);
  const out: number[] = [];
  let value = 0;
  let scale = 1;
  for (const b of buf) {
    value += (b & 0x7f) * scale;
    scale *= 128;
    if (b < 0x80) { out.push(value); value = 0; scale = 1; }
  }
  return out;
}

/** The numbers of a float32 tensor. */
export function floats(fd: number, t: TensorAt): Float32Array {
  if (t.type !== FLOAT || t.bytes !== 4 * t.dims.reduce((a, b) => a * b, 1)) throw new Error('The model file is damaged');
  const raw = new ArrayBuffer(t.bytes);
  if (readSync(fd, new Uint8Array(raw), 0, t.bytes, t.offset) !== t.bytes) throw new Error('The model file is damaged');
  return new Float32Array(raw);
}

/** The int8 table of token vectors, with one float scale per row. */
export class TokenTable {
  readonly rows: number;
  readonly dims: number;
  /** The file this was read from (`fileIdentity`). */
  readonly file: string;
  private readonly path: string;
  private readonly fd: number;
  private readonly offset: number;
  private readonly scales: Float32Array;
  private readonly buf: Int8Array;

  constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, 'r');
    try {
      this.file = fileIdentity(this.fd)!;
      const all = tensors(this.fd);
      const table = all.find((t) => t.type === INT8 && t.dims.length === 2 && t.bytes === t.dims[0] * t.dims[1]);
      if (!table) throw new Error('The model file holds no int8 token table');
      const scale = all.find((t) => t.type === FLOAT && t.dims[0] === table.dims[0] && t.bytes === table.dims[0] * 4);
      if (!scale) throw new Error('The model file holds no scale per token');
      this.rows = table.dims[0];
      this.dims = table.dims[1];
      this.offset = table.offset;
      this.scales = floats(this.fd, scale);
      this.buf = new Int8Array(this.dims);
    } catch (err) {
      closeSync(this.fd);
      throw err;
    }
  }

  /** Adds the vector of one token to `sum`. */
  add(token: number, sum: Float32Array): void {
    if (!(token >= 0 && token < this.rows)) throw new Error('A token is outside the model');
    if (readSync(this.fd, this.buf, 0, this.dims, this.offset + token * this.dims) !== this.dims) throw new Error('The model file is damaged');
    const scale = this.scales[token];
    for (let i = 0; i < sum.length; i++) sum[i] += this.buf[i] * scale;
  }

  /** Whether the path still names the file that was opened. */
  current(): boolean {
    return fileIdentity(this.path) === this.file;
  }

  close(): void {
    closeSync(this.fd);
  }
}
