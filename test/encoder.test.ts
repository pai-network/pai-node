// The node's own encoder and tokenizer, against what ONNX Runtime and Hugging Face's tokenizers make of
// the same invented model (fixtures/small-model.ts). bench/check-encoder.ts does the same with the published one.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cosine } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { buildVocab } from '../src/meaning/vocab.ts';
import { smallModel, writeSmallModel } from './fixtures/small-model.ts';

const dir = mkdtempSync(join(tmpdir(), 'pai-encoder-'));
after(() => rmSync(dir, { recursive: true, force: true }));
writeSmallModel(dir);
buildVocab(join(dir, 'tokenizer.json'), join(dir, 'vocab.bin'));
const { texts } = smallModel();
const vector = (base64: string): Float32Array => new Float32Array(new Uint8Array(Buffer.from(base64, 'base64')).buffer);

describe('the encoder', () => {
  it('cuts texts into the same tokens as the reference', () => {
    const encoder = openEncoder(dir, 'small');
    for (const t of texts) assert.deepEqual(encoder.tokens(t.text), t.tokens, t.text.slice(0, 40));
    encoder.close();
  });

  it('gives the same vectors as the reference', () => {
    const encoder = openEncoder(dir, 'small');
    for (const t of texts) {
      const near = cosine(encoder.embed(t.text), vector(t.vector));
      assert.ok(near > 0.999999, `${t.text.slice(0, 40)}: ${near}`);
    }
    // The check says something only if the reference vectors differ, and if a text is longer than the window of the inner layers.
    for (const [i, a] of texts.entries()) for (const b of texts.slice(0, i)) assert.ok(cosine(vector(a.vector), vector(b.vector)) < 0.99);
    assert.ok(texts.some((t) => t.tokens.length > 2 * 64));
    encoder.close();
  });

  it('reads the beginning of a text that is too long, and ends it as any other', () => {
    const encoder = openEncoder(dir, 'small');
    const long = encoder.tokens('coffee and tea '.repeat(400));
    assert.deepEqual([long.length, long[0], long.at(-1)], [512, 2, 1]);
    assert.equal(encoder.embed('coffee and tea '.repeat(400)).length, 384);
    encoder.close();
  });

  it('refuses a file that is cut short or is not this model', () => {
    const model = readFileSync(join(dir, 'model.onnx'));
    const cases = { 'cut short': model.subarray(0, model.length - 1000), empty: Buffer.alloc(0), 'another file': Buffer.from('not a model at all'), 'only zeros, as after a power cut': Buffer.alloc(model.length) };
    for (const [name, bytes] of Object.entries(cases)) {
      const at = join(dir, name);
      mkdirSync(at);
      writeFileSync(join(at, 'model.onnx'), bytes);
      writeFileSync(join(at, 'vocab.bin'), readFileSync(join(dir, 'vocab.bin')));
      const since = performance.now();
      assert.throws(() => openEncoder(at, 'small'), Error, name);
      assert.ok(performance.now() - since < 1000, `${name}: without reading all of it`);
    }
  });
});
