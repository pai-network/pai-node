# Search by meaning and near-duplicates

**What this is:** the design for finding memories by what they mean, in English and Chinese, and for noticing memories that are about the same thing. It answers [issue 1](https://github.com/pai-network/pai-node/issues/1). It is a proposal with a working prototype, on a branch, off by default. It is not part of a release, and nothing here has been accepted yet.

**Follows:** PAI Protocol 0.1, `pai-protocol` commit `e92b91a`. A section number written with § refers to `spec/pai-spec-0.1.md`. This document's own sections are called "section 3" and so on. Where this document and the spec disagree, the spec is right.

**The numbers** were measured on one computer, an Apple M4 with 16 GB, on 2026-12-24. The scripts, the test sentences and how to repeat each measurement are in [`bench/`](../bench/README.md). Section 9 says what was not measured.

## 1. The recommendation

Use a small embedding model, **bekko-embedding-v1-a8m** (MIT, 164 MB to download, 135 MB kept), and run it with **about 480 lines of our own TypeScript**, without any runtime library. Keep one sealed vector per accepted memory in `node.db`, compare the query with every readable memory on each search, and use no vector database. The owner turns it on; until then, and whenever the model is missing, search matches words exactly as today.

| Question | Answer |
|---|---|
| **How is the index encrypted at rest?** | There is no separate index. Each vector is sealed with XChaCha20-Poly1305 like every other record, under a key of its own derived from the database key, and bound to its memory's id and to the model. Outside the seal stand the memory's id, which `node.db` already shows, and the model's name. (Section 4) |
| **How does forgetting remove vectors everywhere?** | Two triggers in the database delete the vector in the same transaction that erases or changes the memory, whichever process or program version does it. The freed space is overwritten and the write-ahead log emptied, as for the memory. Vectors are never in a backup or an export, and no process keeps decrypted ones between searches. A restore works out vectors only for the memories it restored. (Section 5) |
| **Does anything have to be compiled at install?** | No. There is no new dependency, no native code, no WebAssembly and no new program to sign. The model file holds numbers, and the node reads it as data. The npm package and the signed Mac app run the same JavaScript. (Section 3) |

What it brings, on test questions that were not used for any setting:

| | Search by words, as today | Search by meaning |
|---|---|---|
| The right memory is first | 21% | **76%** |
| The right memory is among the first 10 | 34% | **96%** |
| An English question finds a Chinese memory (first 10) | 0% | **98%** |
| A Chinese question finds an English memory (first 10) | 0% | **100%** |
| Names, numbers and the memory's own words (first) | 100% | 100% |
| Memories returned that do not answer the question, per question | 6.5 | 3.4 |
| Time of one search, 1,000 memories | 6 ms | 36 ms |

(Through the node's own `memory_search`, set B. Section 2 compares the models outside the node, where the category's name counts as a word too, so its line for search by words differs a little.)

**Near-duplicates are shown to the owner, and decide nothing.** No model that was tried can tell "the same fact in other words" from "the opposite" or "another time" (section 7). So a proposal gets exactly the answer it gets today, and the calling assistant is never told that something similar exists.

## 2. The alternatives

### Models

Meaning only, each model at its best, on test set B, which no setting was chosen on. *First* is the share of questions whose right memory comes first; *10* the share of right memories among the first ten.

| Model | License | Download | First | 10 | Chinese, other words (first) | Question in the other language (10) | Peak memory of a process | Time per text |
|---|---|---|---|---|---|---|---|---|
| Words, as today | | 0 | 21% | 36% | 23% | 2% | | |
| bekko-static-embedding-v1 | MIT | 108 MB | 48% | 89% | 33% | 91% | 221 MB | 0.1 ms |
| **bekko-embedding-v1-a8m** | MIT | 164 MB | **76%** | **97%** | 70% | 99% | about 160 MB | 19–73 ms |
| multilingual-e5-small, int8 | MIT | 135 MB | 49% | 72% | 77% | 41% | 499 MB | 48 ms |
| Qwen3-Embedding-0.6B, int8 | Apache-2.0 | 625 MB | 84% | 98% | 87% | 97% | about 1,040 MB | 310 ms |

The chosen model ran in our own code, the last two in ONNX Runtime. Memory is the peak of the whole measuring process; in the node's own server, `serve`, the chosen model added about 70 MB (from 142 to 212 MB). The times of the other models were taken while a second job ran, so they are upper bounds.

- **Qwen3** is the best: 8 points better at putting the right memory first, and 1 point at finding it at all. It costs a gigabyte of memory in a process that runs once per AI app, a third of a second per question, a 625 MB download, and a runtime library. For a feature every owner should be able to leave on, that is too much. The table `vectors` names the model, so a larger one can become an option later without changing the design.
- **The static model** (a table of word vectors, no network) is almost free, and weak where it matters: it puts the right memory first for a third of the Chinese paraphrases.
- **multilingual-e5-small** never found an English memory for a Chinese question: 0 of 48 over both sets. This is not a fault in the test. Among English memories alone it finds 45 of the 48; with Chinese memories present, it prefers whatever is in the question's language.
- Left out on paper: jina-embeddings-v5 (non-commercial license), EmbeddingGemma (Google's own terms, which would have to be passed on to every owner), and BGE-M3, gte-multilingual, snowflake-arctic and granite (several times the size of the chosen one).

### What runs the model

| | Dependency | At install | On the Mac app |
|---|---|---|---|
| **Own TypeScript** | none | nothing | nothing to sign |
| onnxruntime-node 1.31.1 | 308 MB unpacked | a script that downloads or picks a binary | native libraries to sign and notarize |
| onnxruntime-web 1.31.1 | 151 MB unpacked, 15 MB of it needed | nothing | nothing to sign |
| @huggingface/transformers | the first of these, and `sharp` | scripts, native code | native libraries to sign |
| node-llama-cpp 3.22.5 | native binaries | a script, which compiles if no binary fits | native libraries to sign |

onnxruntime-web keeps the promise too, and is about eight times as fast per text. It takes about 0.9 GB of memory for this model and 3 seconds to start, against 70 MB and 0.04 to 0.2 seconds. Every AI app starts its own node process, so memory and start count for more here than speed.

Own code has to be right. It gives the same tokens as Hugging Face's `tokenizers` for all 1,120 test texts, and vectors whose cosine to ONNX Runtime's is 1.0000000 for all 292 compared (`bench/check-encoder.ts`). It is tied to this one model's architecture; another model needs its own code or a runtime.

### What stores and searches the vectors

**sqlite-vec** 0.1.9 was the other candidate, and does not fit:

- It has to read the vectors, so they lie in the file as they are: the test vector was found in the database byte for byte. Vectors count as the memory (§3.5), and the node keeps no memory in the clear.
- It is a native library, one per platform, to be loaded into the process and signed with the app.
- Its own documentation says to expect breaking changes before version 1.
- It solves a problem a personal store does not have. Comparing the query with all of 1,000 vectors takes a few milliseconds.

## 3. The model: where it comes from, and installing nothing

- **The owner asks for it.** `pai-node meaning on` shows the model's name, license, size and address, and downloads it only after a yes. `serve` never downloads anything. The request says nothing about the owner or the node.
- **One revision, two hashes.** The address names one revision, and each file must have the SHA-256 written in the code (`src/meaning/model.ts`). A file that does not is deleted, and nothing is installed. So it does not matter much who hosts the files.
- **Without a connection**, `meaning on --from DIR` takes the same two files from a folder. Before the download, without the model, or if its file cannot be read, search matches words. No error reaches the assistant.
- **On disk**, `<home>/models/bekko-a8m-v1/` holds the model (130 MB) and a 5 MB word list made from the tokenizer file. The word vectors, 100 MB of the file, are read from disk a row at a time. That is why a process grows by only about 70 MB.
- **At rest the process holds nothing.** The model is opened at the first search, and let go after five minutes without one.

**Where to host it.** The prototype downloads from Hugging Face. For the release we recommend an unchanged copy of the two files as an asset of a pai-node release on GitHub. The MIT license allows it, the node already asks GitHub about new versions, so no further site learns the owner's address, and the files stay available if the author withdraws them. Hugging Face also cannot be reached from mainland China without help; `--from` covers that case until there is a mirror.

The model is not put inside the app or the npm package: it would make each of them 135 MB larger, for everyone and for every update.

## 4. At rest

```
vectors (memory_id PRIMARY KEY, model, sealed)
```

- `sealed` is the vector, one byte for each of its 384 numbers, sealed with a random nonce. Storing bytes instead of 4-byte numbers costs nothing that can be measured: the results on both sets are the same.
- The key is derived from the database key for this purpose alone. The additional data is `vectors:<model>:<memory id>`, so a vector moved to another row does not open. It is then dropped and worked out again.
- Each memory adds about 0.6 KB to `node.db`.
- In the clear: the memory's id (already in the clear in `memories`) and the model's name. That a memory has a vector says only that it is accepted, which its `status` column says too.
- Only **accepted** memories have a vector. A waiting proposal and an older version have none.

A second table, `kept_apart (a, b)`, holds the ids of pairs the owner decided to keep (section 7). It holds no closeness and no text.

## 5. Forgetting

| Where a trace could remain | What happens |
|---|---|
| The vector in `node.db` | Deleted by a trigger in the transaction that forgets the memory. The same trigger acts on every other change to the memory's row: a new version, an expiry, a confirmation. The vector of a memory that lives on is worked out again. |
| Freed space in the file, and the write-ahead log | `secure_delete` overwrites the one, and the log is emptied after the transaction, as for the memory itself. If another process keeps the log from being emptied, it is tried again every minute. |
| An older version of the program on the same store | The triggers are in the database, not in the program. |
| A vector being worked out while another process forgets the memory | It is stored only if the memory's record is still, byte for byte, the one whose text was read. Otherwise it is dropped. |
| Backups and exports | Never hold a vector, nor whether search by meaning is on. |
| A restore | Brings back memories and tombstones, as today. Vectors are then worked out for accepted memories. A forgotten one has no text to work from. |
| Memory of the process | Vectors are opened for one search and dropped. The model holds nothing of the texts it has read. |
| Similar pairs | Worked out when the owner looks. Only "keep both" is stored, as two ids, and a trigger deletes it with either memory. |
| Copies of the whole home folder, such as Time Machine | Hold sealed vectors exactly as they hold sealed memories. Nothing changes here. |

## 6. Searching, and what a caller can learn

1. The call is checked as today: client key, rate limit, grants, arguments. A refused call never reaches the model.
2. The memories the caller may read, in the categories it asked for, are picked **before** anything is scored. Only their vectors are opened.
3. A memory's score is the closeness of its meaning to the question, or 0.6 times the share of the question's words it contains, whichever is higher. The second finds what stands only in a key, a category or `value`, and a memory that has no vector yet.
4. Results below 0.2, or more than 0.15 below the best, are left out.

A score depends on the question and on that one memory. There are no word statistics or averages over the store, so an unreadable memory cannot shift a score, an order, a cut or `more`. A test adds fifteen unreadable memories close to every question, and the answers stay identical. As today, a search takes longer when the store is larger, because the node decrypts every accepted memory; search by meaning adds time only for readable ones.

Scores mean something else than before: 0.3 can be a good answer. §5.4 allows that, since scores compare only within one result.

**New memories** get their vector in the background, within about a minute of being accepted, in the process that does the housekeeping. One process at a time does it. Until then they are found by words. If more than half of the readable memories have no vector, just after a restore for example, search matches words as today.

**Speed**, 144 questions, median and 95th percentile:

| Memories | By words, as today | By meaning | Of that, finding and comparing |
|---|---|---|---|
| 100 | 0.8 / 1.0 ms | 26 / 35 ms | 1.3 ms |
| 1,000 | 5.9 / 6.7 ms | 36 / 45 ms | 11 ms |
| 5,000 | 32 / 34 ms | 108 / 220 ms | 68 ms |

Working out one vector takes 19 ms for a short question and about 70 ms for a sentence, but 1.1 s for the longest memory the protocol allows (500 Chinese characters). The process does nothing else meanwhile. Turning it on for 1,000 memories takes one to two minutes, once.

## 7. Near-duplicates

§3.4 says a node SHOULD detect near-duplicates among memories without a key, across languages, and MAY ask the owner to merge them.

**Closeness cannot decide.** Share of pairs at or above a threshold, chosen on set A to find 90% of true duplicates there, measured on set B:

| | Same fact, English | Same, Chinese | Same, one in each | **Negated** | **Another number, time or place** | **Another person** | Same topic only |
|---|---|---|---|---|---|---|---|
| Chosen model, 0.60 | 75% | 83% | 83% | **92%** | **94%** | **83%** | 13% |
| Qwen3, 0.66 | 79% | 88% | 88% | **92%** | **89%** | **92%** | 10% |

"The user's review is on Thursday" and "The user's review is on Friday" come out at 0.92, closer than every true duplicate in set B (the closest is 0.86, the middle one 0.68). A threshold strict enough to let no such pair through finds no true duplicate at all, for any of the four models. A node that dropped or merged proposals by closeness would throw away exactly the corrections that matter.

**So:**

- **A proposal is not touched.** Its status, its reasons, its message and any question the node asks in the conversation are the same with and without a similar memory. `duplicate` still means an exact repeat the caller may read (§5.6). The model does not even run while the caller waits, so the time says nothing either.
- **The owner sees it in two places.** Next to a waiting proposal: "about the same thing as …". And in a list of similar pairs among accepted memories (`pai-node memory similar`), closest first, from 0.60 up. A contradiction in that list is as useful to the owner as a repeat.
- **The owner decides:** forget one; write one that says it better, which counts as confirmed by them (§3.2); or keep both, and the pair is not shown again.
- Two memories in two slots are never a pair: their keys say they are different things.

**It does not cry wolf.** Among all 7,140 pairs of different memories in each set, 0.60 marks one pair in set A and none in set B.

Listing the pairs takes 0.2 s for 1,000 memories and 6 s for 5,000, because every memory is compared with every other. Before a release this has to be split up so that it does not hold up the interface.

## 8. What is in the prototype, and what integration needs

**In the prototype** (`src/meaning/`, with changes in `store.ts`, `node.ts`, `owner.ts` and `cli.ts`): everything described above except the items below. `test/meaning.test.ts` covers sections 4 to 7 with a stand-in for the model, so the tests download nothing.

**Before it can ship:**

1. The interface: turning it on, with the download's progress; the list of similar pairs; the note beside a waiting proposal. Now it is the command line only.
2. Hosting the two files (section 3).
3. The model in a worker thread, so that a long text does not hold up other calls, and the list of pairs in slices.
4. README ("What is not implemented", "How it works"), both guides, the security notes, the changelog, and the model's MIT notice.
5. A run on an Intel or older Apple silicon Mac.

**Can be decided later:** whether setup should suggest turning it on; a larger model as an option; whether a chat assistant should be told how to phrase queries.

## 9. Limits of the evidence

- **The test sets are small and invented:** 120 memories and 144 questions each, written by language models that saw neither the code nor each other's set. Real memories are messier, and a store of 5,000 has more near misses than one of 120. With 126 answerable questions, a difference of a few points between two models can be chance; the gap to search by words is not.
- **It is not good at saying nothing.** Asked something no memory answers, it still returns about eight results on set B (today: 8.5). A floor strict enough to stay silent in 44% of these cases finds 76% of the right memories instead of 96%. We chose finding.
- **Only English and Chinese** were tested.
- **One computer.** Slower Macs, Windows and Linux were not tried. Inside the signed Mac app's own runtime (Electron 45.4, Node 24.22) the encoder gave the same numbers at the same speed; the app was not rebuilt with this code.
- **The download** was made once with `meaning on`, from Hugging Face, over one connection (9 seconds, both hashes right). Refusals of a wrong, a too large and a missing file are tested with made-up answers.
- **Speed at 100 to 5,000 memories** was measured with random vectors of the right size, which take the same time to compare as real ones.
- **The model is the work of one author.** Its quality here is what we measured, not a reputation. Pinning and keeping a copy cover its disappearance, not a flaw we did not find.
