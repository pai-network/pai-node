// The tokenizer of the embedding model: uncased BERT WordPiece, in plain TypeScript.
//
// It does what the Hugging Face `tokenizers` library does for a tokenizer.json with a
// BertNormalizer (clean_text, handle_chinese_chars, strip_accents, lowercase), a
// BertPreTokenizer and a WordPiece model, and nothing else. bench/check-tokenizer.ts compares
// it with that library, token by token.

const OTHER = /\p{C}/u;
const MARK = /\p{Mn}/gu;
const SPACE = /\s/u;
const PUNCTUATION = /[!-/:-@[-`{-~]|\p{P}/u;

/** The CJK blocks BERT puts spaces around, so that every Chinese character is a word of its own. */
function isCjk(cp: number): boolean {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x2a6df) || (cp >= 0x2a700 && cp <= 0x2b73f)
    || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b920 && cp <= 0x2ceaf) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f);
}

/** Lower-cased words, single CJK characters and single punctuation marks, in order. */
export function bertWords(text: string): string[] {
  let clean = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\t' || ch === '\n' || ch === '\r' || SPACE.test(ch)) clean += ' ';
    else if (cp === 0 || cp === 0xfffd || OTHER.test(ch)) continue;
    else if (isCjk(cp)) clean += ` ${ch} `;
    else clean += ch;
  }
  const words: string[] = [];
  let word = '';
  const end = (): void => { if (word) { words.push(word); word = ''; } };
  for (const ch of clean.normalize('NFD').replace(MARK, '').toLowerCase()) {
    if (SPACE.test(ch)) end();
    else if (PUNCTUATION.test(ch)) { end(); words.push(ch); } else word += ch;
  }
  end();
  return words;
}

interface TokenizerFile {
  normalizer?: { type?: string; lowercase?: boolean; strip_accents?: boolean | null; handle_chinese_chars?: boolean; clean_text?: boolean };
  pre_tokenizer?: { type?: string };
  model?: { type?: string; unk_token?: string; continuing_subword_prefix?: string; max_input_chars_per_word?: number; vocab?: Record<string, number> };
}

export class WordPiece {
  private readonly vocab: Map<string, number>;
  private readonly unknown: number;
  private readonly maxChars: number;

  constructor(file: TokenizerFile) {
    const { normalizer: n, pre_tokenizer: p, model: m } = file;
    if (n?.type !== 'BertNormalizer' || !n.lowercase || !n.strip_accents || !n.handle_chinese_chars || !n.clean_text
      || p?.type !== 'BertPreTokenizer' || m?.type !== 'WordPiece' || m.continuing_subword_prefix !== '##' || !m.vocab || m.unk_token === undefined) {
      throw new Error('This tokenizer file is not an uncased BERT WordPiece tokenizer');
    }
    this.vocab = new Map(Object.entries(m.vocab));
    const unknown = this.vocab.get(m.unk_token);
    if (unknown === undefined) throw new Error('The tokenizer file has no unknown token');
    this.unknown = unknown;
    this.maxChars = m.max_input_chars_per_word ?? 100;
  }

  get size(): number {
    return this.vocab.size;
  }

  /** Token ids, without the special tokens around a sentence. */
  encode(text: string): number[] {
    const out: number[] = [];
    for (const word of bertWords(text)) this.pieces(word, out);
    return out;
  }

  /** Greedy longest match from the left. A word with a part that is in no entry is one unknown token. */
  private pieces(word: string, out: number[]): void {
    const chars = [...word];
    if (chars.length > this.maxChars) { out.push(this.unknown); return; }
    const from = out.length;
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let id: number | undefined;
      for (; end > start; end--) {
        id = this.vocab.get((start > 0 ? '##' : '') + chars.slice(start, end).join(''));
        if (id !== undefined) break;
      }
      if (id === undefined) { out.length = from; out.push(this.unknown); return; }
      out.push(id);
      start = end;
    }
  }
}
