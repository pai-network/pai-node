// The tokenizer of the embedding model: byte-fallback BPE over a fixed vocabulary, in plain TypeScript.
//
// The published tokenizer.json lists 256,000 pieces and 580,604 merges. The merges carry no
// information of their own: they are exactly the ways to split a piece into two other pieces, in
// the order of the pieces' ids (bench/check-encoder.ts checks both). So the vocabulary alone is
// kept, as one small file (`vocab.bin`) that is made once, when the model is installed, and that a
// process can open without parsing 34 MB of JSON.
import { readFileSync, writeFileSync } from 'node:fs';

const MAGIC = 0x31564950; // "PIV1"
const BOS = 2;
const EOS = 1;

function hash(bytes: Uint8Array, start: number, end: number): number {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  h ^= h >>> 15;
  return h >>> 0;
}

/** Writes `vocab.bin` from the model's tokenizer.json. Refuses a tokenizer that works in another way. */
export function buildVocab(tokenizerPath: string, target: string): void {
  const t = JSON.parse(readFileSync(tokenizerPath, 'utf8'));
  const m = t.model;
  const special = (name: string): number | undefined => t.added_tokens?.find((a: { content: string; id: number }) => a.content === name)?.id;
  if (m?.type !== 'BPE' || m.byte_fallback !== true || t.pre_tokenizer?.type !== 'Metaspace' || t.pre_tokenizer.prepend_scheme !== 'always' || special('<bos>') !== BOS || special('<eos>') !== EOS) {
    throw new Error('This tokenizer file does not belong to the model');
  }
  const pieces: string[] = [];
  for (const [piece, id] of Object.entries(m.vocab as Record<string, number>)) pieces[id] = piece;
  const texts = Array.from(pieces, (p) => Buffer.from(p ?? '', 'utf8'));
  const offsets = new Uint32Array(texts.length + 1);
  texts.forEach((b, i) => { offsets[i + 1] = offsets[i] + b.length; });
  const text = Buffer.concat(texts);
  const slots = new Uint32Array(1 << 19);
  for (let id = 0; id < texts.length; id++) {
    if (texts[id].length === 0) continue;
    let at = hash(texts[id], 0, texts[id].length) & (slots.length - 1);
    while (slots[at] !== 0) at = (at + 1) & (slots.length - 1);
    slots[at] = id + 1;
  }
  const head = Uint32Array.of(MAGIC, texts.length, slots.length, text.length);
  writeFileSync(target, Buffer.concat([head, offsets, slots, text].map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength))), { mode: 0o600 });
}

export class Vocab {
  private readonly offsets: Uint32Array;
  private readonly slots: Uint32Array;
  private readonly text: Uint8Array;
  /** The ids of the 256 single-byte tokens, for characters no piece has. */
  private readonly byteTokens: Int32Array;
  readonly size: number;

  constructor(path: string) {
    const raw = readFileSync(path);
    const file = new Uint8Array(raw).buffer;
    const [magic, size, slots, text] = new Uint32Array(file, 0, 4);
    if (magic !== MAGIC || file.byteLength !== 16 + 4 * (size + 1) + 4 * slots + text) throw new Error('The vocabulary file is damaged');
    this.size = size;
    this.offsets = new Uint32Array(file, 16, size + 1);
    this.slots = new Uint32Array(file, 16 + 4 * (size + 1), slots);
    this.text = new Uint8Array(file, 16 + 4 * (size + 1) + 4 * slots, text);
    this.byteTokens = Int32Array.from({ length: 256 }, (_, b) => {
      const name = Buffer.from(`<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`);
      return this.find(name, 0, name.length);
    });
  }

  /** The id of the piece that is exactly these bytes, or -1. */
  private find(bytes: Uint8Array, start: number, end: number): number {
    const mask = this.slots.length - 1;
    for (let at = hash(bytes, start, end) & mask; this.slots[at] !== 0; at = (at + 1) & mask) {
      const id = this.slots[at] - 1;
      const from = this.offsets[id];
      if (this.offsets[id + 1] - from !== end - start) continue;
      let i = 0;
      while (i < end - start && this.text[from + i] === bytes[start + i]) i++;
      if (i === end - start) return id;
    }
    return -1;
  }

  /** Token ids of a text, with the marks for its beginning and end that the model expects. Runs of spaces, tabs and line ends count as one space. */
  encode(text: string): number[] {
    const out = [BOS];
    for (const word of text.split(/[ \t\r\n]+/)) if (word) this.word(`\u2581${word}`, out);
    out.push(EOS);
    return out;
  }

  /** Joins neighbouring parts for as long as the joined text is a piece, the piece with the lowest id first. */
  private word(word: string, out: number[]): void {
    const bytes = Buffer.from(word, 'utf8');
    // The parts are bytes[cut[i] .. cut[i + 1]]: at first, single characters.
    const cut: number[] = [];
    for (let i = 0; i < bytes.length; i++) if ((bytes[i] & 0xc0) !== 0x80) cut.push(i);
    cut.push(bytes.length);
    const joined = (i: number): number => (i + 2 < cut.length ? this.find(bytes, cut[i], cut[i + 2]) : -1);
    const next = cut.slice(0, -1).map((_, i) => joined(i));
    for (;;) {
      let best = -1;
      for (let i = 0; i < next.length; i++) if (next[i] >= 0 && (best < 0 || next[i] < next[best])) best = i;
      if (best < 0) break;
      cut.splice(best + 1, 1);
      next.splice(best + 1, 1);
      next[best] = joined(best);
      if (best > 0) next[best - 1] = joined(best - 1);
    }
    for (let i = 0; i + 1 < cut.length; i++) {
      const id = this.find(bytes, cut[i], cut[i + 1]);
      if (id >= 0) out.push(id);
      else for (let b = cut[i]; b < cut[i + 1]; b++) out.push(this.byteTokens[bytes[b]]);
    }
  }
}
