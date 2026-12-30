# Measurements for search by meaning

The scripts behind [`docs/DESIGN-search.md`](../docs/DESIGN-search.md). None of this is part of the published package, and nothing here touches a real node: a script that needs a store makes its own in a temporary folder. The sentences in [`data/`](data/README.md) are made up.

The models are not in the repository. `sh bench/fetch.sh DIR` downloads them into a folder of your choice (about 1.2 GB with the reference packages) and checks their hashes; then `export PAI_BENCH_DIR=DIR`.

| Script | What it answers |
|---|---|
| `node-search.ts quality\|speed` | The node's own `memory_search`, off and on: quality on both sets, and time by number of memories |
| `make-small-model.ts` | Makes `test/fixtures/small-model.json`: what the reference implementations make of the tests' invented model |
| `check-encoder.ts` | Is the node's own encoder right? Against Hugging Face's tokenizers and ONNX Runtime |
| `cost.ts [DIR]` | What the encoder costs a process: time to open, memory, time per text |
| `embed-sets.ts own\|static\|a8m\|e5\|qwen3` | Works out the vectors of both sets with one model, for the scripts below |
| `evaluate.ts` | The models compared |
| `settings.ts own` | Chooses the ranking settings on set A alone |
| `pairs.ts`, `floors.ts` | Can a threshold tell duplicates from contradictions? What does a stricter search lose? |
| `figures.ts` | The single figures of the document: both sets together, one model against another, questions that share a word with their answer, the closeness of single pairs, how much memory ONNX Runtime takes |
| `codes.ts`, `check-language-bias.ts` | Look-alike codes; whether a model prefers memories in the query's language |
| `scan-baseline.ts` | How long search by words takes |
| `check-tokenizer.ts` | The same check as `check-encoder.ts` for the static model that was not chosen |

`onnx-embedder.ts`, `static-model.ts`, `wordpiece.ts`, `combine.ts` and `metrics.ts` are used by these scripts. No file of `src/` uses anything here.
