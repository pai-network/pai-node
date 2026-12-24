// What the node needs from an embedding model, and the arithmetic on its vectors. A vector's
// direction stands for the meaning of a text. Everything happens in this process: no text leaves it.

export interface Embedder {
  /** Names the model and its version. Vectors of different ids cannot be compared. */
  readonly id: string;
  readonly dims: number;
  /** A vector of length 1. */
  embed(text: string): Float32Array;
  /** Whether the installed model is still the one that was opened. Without this it always is. */
  current?(): boolean;
  close(): void;
}

/** Scales a vector to length 1, in place. */
export function normalize(v: Float32Array): Float32Array {
  let square = 0;
  for (const x of v) square += x * x;
  if (square > 0) {
    const f = 1 / Math.sqrt(square);
    for (let i = 0; i < v.length; i++) v[i] *= f;
  }
  return v;
}

/** Runs the model, and refuses the vector that a damaged model gives: one that is not a direction at all. */
export function embedOrThrow(model: Embedder, text: string): Float32Array {
  const v = model.embed(text);
  let square = 0;
  for (const x of v) square += x * x;
  if (!(Math.abs(square - 1) < 1e-3)) throw new Error('The model is damaged');
  return v;
}

/** The cosine of the angle between two vectors of length 1. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

/** A vector as one byte per number, for storing. Only the direction counts, so no scale is kept. */
export function pack(v: Float32Array): Int8Array {
  let top = 0;
  for (const x of v) top = Math.max(top, Math.abs(x));
  return Int8Array.from(v, (x) => (top > 0 ? Math.round((x / top) * 127) : 0));
}

export function unpack(v: Int8Array): Float32Array {
  return normalize(Float32Array.from(v));
}
