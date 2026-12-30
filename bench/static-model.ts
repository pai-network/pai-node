// The static model of the comparison: every token has a fixed vector, a text is the mean of its tokens' vectors.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Embedder, normalize } from '../src/meaning/embedder.ts';
import { TokenTable } from '../src/meaning/onnx-file.ts';
import { WordPiece } from './wordpiece.ts';

/** A static model: every token has a fixed vector, and a text is the mean of its tokens' vectors. */
export class StaticEmbedder implements Embedder {
  readonly id: string;
  readonly dims: number;
  private readonly table: TokenTable;
  private readonly tokenizer: WordPiece;

  /** `dims` may be smaller than the table's: the model is trained so that the first numbers of a vector work alone. */
  constructor(tablePath: string, tokenizerPath: string, dims?: number) {
    this.tokenizer = new WordPiece(JSON.parse(readFileSync(tokenizerPath, 'utf8')));
    this.table = new TokenTable(tablePath);
    if (this.tokenizer.size !== this.table.rows) {
      this.table.close();
      throw new Error('The tokenizer does not belong to this model');
    }
    this.dims = Math.min(dims ?? this.table.dims, this.table.dims);
    this.id = `bekko-static-embedding-v1@${this.dims}`;
  }

  embed(text: string): Float32Array {
    const sum = new Float32Array(this.dims);
    for (const token of this.tokenizer.encode(text)) this.table.add(token, sum);
    return normalize(sum);
  }

  close(): void {
    this.table.close();
  }
}

export function openStaticModel(dir: string, dims?: number): StaticEmbedder {
  return new StaticEmbedder(join(dir, 'model_int8_dim512.onnx'), join(dir, 'tokenizer.json'), dims);
}
