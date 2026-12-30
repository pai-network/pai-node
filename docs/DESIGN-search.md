# Search by meaning and near-duplicates

**What this is:** the design for finding memories by what they mean, in English and Chinese, and for noticing memories that are about the same thing. It answers [issue 1](https://github.com/pai-network/pai-node/issues/1). **Accepted on 2026-12-30.** It is built, and off until the owner turns it on. It is not part of 0.1.0; section 8 lists what is left before a release that has it.

**Follows:** PAI Protocol 0.1, `pai-protocol` commit `e92b91a`. A section number written with § refers to `spec/pai-spec-0.1.md`. This document's own sections are called "section 3" and so on. Where this document and the spec disagree, the spec is right.

**The numbers** were measured on one computer, an Apple M4 with 16 GB, on 2026-12-24, and those about threads and speed on 2026-12-30. The scripts and the test sentences are in [`bench/`](../bench/README.md). Other programs were running, so times are rough. Section 9 says what was not measured, and which few figures no script repeats. Two independent reviews, one of the code and one of this document, were worked in before the design was accepted. Two more, of the finished code and of the documents, were worked in on 2026-12-30.

## 1. The recommendation

Use a small embedding model, **bekko-embedding-v1-a8m** (MIT, 164 MB to download, 135 MB kept), and run it with **about 500 lines of our own TypeScript** (the encoder, the tokenizer and the reader of the model file), without any runtime library. Keep one sealed vector per accepted memory in `node.db`, compare the query with every readable memory on each search, and use no vector database. The owner turns it on; until then, and whenever the model is missing, search matches words exactly as today.

| Question | Answer |
|---|---|
| **How is the index encrypted at rest?** | There is no separate index. Each vector is sealed with XChaCha20-Poly1305 like every other record, under a key of its own derived from the database key, and bound to its memory's id and to the model. Outside the seal stand the memory's id, which `node.db` already shows, and the model's name. (Section 4) |
| **How does forgetting remove vectors everywhere?** | Triggers in the database delete the vector in the same transaction that erases or changes the memory, whichever process or program version does it. The freed space is overwritten and the write-ahead log emptied, as for the memory. Vectors are never in a backup or an export, are never sent to a device, and no process keeps decrypted ones between searches. A restore brings back none; once the owner has put the model on the new computer, only the restored memories get one. (Section 5) |
| **Does anything have to be compiled at install?** | No. There is no new dependency, no native code, no WebAssembly and no new program to sign. The model file holds numbers, and the node reads it as data. The npm package and the signed Mac app run the same JavaScript. (Section 3) |

What it brings, measured through the node's own `memory_search` on test set B, which no setting was chosen on:

| 126 questions that have an answer | Search by words, as today | Search by meaning |
|---|---|---|
| The right memory is first | 21% | **76%** |
| The right memory is among the first 10 | 34% | **96%** |
| An English question finds a Chinese memory (first 10) | 0% | **98%** |
| A Chinese question finds an English memory (first 10) | 0% | **100%** |
| Names, numbers and the memory's own words (first) | 100% | 100% |
| Memories returned that do not answer the question, per question | 6.5 | 3.4 |
| Time of one search, 1,000 memories | 6 ms | about 35 ms |

**Read the left column with care.** The questions were written to be hard for it: 108 of the 126 share no content word with their answer, and only the 18 in the memory's own words can be expected to work today. The figures show what search by words cannot do. They do not say how often it fails an owner.

**Near-duplicates are shown to the owner, and decide nothing.** No model that was tried can tell "the same fact in other words" from "the opposite" or "another time" (section 7). So a proposal gets exactly the answer it gets today, and the calling assistant is never told that something similar exists.

## 2. The alternatives

### Models

Meaning only, without any setting, on both test sets together (252 questions with an answer). *First* is the share of questions whose right memory comes first; *10* the share of right memories among the first ten.

| Model | License | Download | First (A / B) | 10 | Chinese, other words: first (A / B) | Question in the other language: 10 | Peak memory of the measuring process | Time per text |
|---|---|---|---|---|---|---|---|---|
| Words, as today | | 0 | 19% (17 / 21) | 34% | 13% (3 / 23) | 6% | | |
| bekko-static-embedding-v1 | MIT | 108 MB | 50% (52 / 48) | 86% | 25% (17 / 33) | 91% | 221 MB | 0.1 ms |
| **bekko-embedding-v1-a8m** | MIT | 164 MB | **73%** (71 / 76) | **97%** | 57% (43 / 70) | 99% | about 160 MB | 19 to 73 ms |
| multilingual-e5-small, int8 | MIT | 135 MB | 51% (52 / 49) | 74% | 73% (70 / 77) | 42% | 499 MB | 48 ms |
| Qwen3-Embedding-0.6B, int8 | Apache-2.0 | 625 MB | 85% (87 / 84) | 98% | 83% (80 / 87) | 98% | about 1,040 MB | 310 ms, a question more |

The chosen model and the static one ran in our own code. e5-small (the file `model_qint8_avx512_vnni.onnx`, made for Intel processors) and Qwen3 ran in **onnxruntime-web, WebAssembly, one thread**, the only ready-made runtime that needs nothing native. A native runtime or a graphics processor would be much faster; neither was measured. In the node's own server, `serve`, the chosen model added about 70 MB (from 142 to 212 MB).

- **Qwen3 is clearly better** at putting the right memory first: 12 points over both sets. It alone was right 41 times, the chosen model alone 11 times. At finding the right memory among the first ten the two are level, 98% and 97%, and an assistant reads the ten, not the first. For that difference Qwen3 asks for a 625 MB download, about a gigabyte of memory, and a runtime library. Each AI app starts its own node process, so the gigabyte comes once per app, unless one process that always runs does the work for all of them; the node has no such process today. For something every owner should be able to leave on, that is too much. The table `vectors` names the model, so a stronger one can be added later without changing how vectors are stored or forgotten. It would need its own code or a runtime, and its own settings.
- **The chosen model's weak spot is Chinese in other words:** first in 57% of the questions, against 83%. It is among the first ten in 94%.
- **The static model** (a table of word vectors, no network) is almost free, and weak: it puts the right memory first for a quarter of the Chinese paraphrases.
- **multilingual-e5-small** never found an English memory for a Chinese question: 0 of 48. This is not a fault in the test. Among English memories alone it finds 45 of the 48; with Chinese memories present, it prefers whatever is in the question's language.
- **How the choice was made:** by looking at both sets. Only the settings were chosen on set A alone.
- **Not tried:** the chosen model's larger sibling, bekko-embedding-v1-a25m (MIT). Its author reports better results, at about three times the arithmetic. If more quality is wanted, it is the first to try, since our code would need little change. Also not tried: granite-embedding-97m-multilingual-r2 (Apache-2.0; the same author's table shows it weaker across languages) and paraphrase-multilingual-MiniLM-L12-v2 (Apache-2.0).
- Left out on paper: jina-embeddings-v5 (non-commercial license), EmbeddingGemma (Google's own terms, which would have to be passed on to every owner), and BGE-M3, gte-multilingual-base and snowflake-arctic-embed (more than ten times the arithmetic per text).

### What runs the model

| | Dependency | At install | On the Mac app |
|---|---|---|---|
| **Own TypeScript** | none | nothing | nothing to sign |
| onnxruntime-node 1.31.1 | 308 MB unpacked | a script that downloads or picks a binary | native libraries to sign and notarize |
| onnxruntime-web 1.31.1 | 151 MB unpacked, 15 MB of it needed | nothing | nothing to sign |
| @huggingface/transformers | the first of these, and `sharp` | scripts, native code | native libraries to sign |
| node-llama-cpp 3.22.5 | native binaries | a script, which compiles if no binary fits | native libraries to sign |

onnxruntime-web keeps the promise too, and is about eight times as fast per text. It takes between 0.8 and 1 GB of memory at its peak for this model, against about 160 MB for a whole process with our own code. Every AI app starts its own node process, so memory counts for more here than speed.

Own code has to be right. It gives the same tokens as Hugging Face's `tokenizers` for all 1,120 test texts, and vectors whose cosine to ONNX Runtime's is 1.0000000 for all 292 compared (`bench/check-encoder.ts`). One difference is on purpose and not in these texts: a tab, a line end or several spaces count as one space here, while the published word list has pieces of its own for them. It is tied to this one model's architecture; another model needs its own code or a runtime.

### What stores and searches the vectors

**sqlite-vec** 0.1.9 was the other candidate, and does not fit:

- It has to read the vectors, so they lie in the file as they are: the test vector was found in the database byte for byte. Vectors count as the memory (§3.5), and the node keeps no memory in the clear.
- It is a native library, one per platform, to be loaded into the process and signed with the app.
- Its own documentation says to expect breaking changes before version 1.
- It solves a problem a personal store does not have. Opening 1,000 vectors and comparing the question with each takes under 10 ms.

## 3. The model: where it comes from, and installing nothing

- **The owner asks for it**, on the Memories page or with `pai-node meaning on`. Both show the model's name, license, size and address, and download it only after a yes. The page shows the progress, and the owner can stop it. `serve` never downloads anything. The request names the program (`pai-node`), not its version, the node or the owner; like any download it shows the owner's internet address.
- **One revision, two hashes.** The address names one revision, and each file must have the SHA-256 written in the code (`src/meaning/model.ts`). A file that does not is deleted, and nothing is installed. So it does not matter much who hosts the files. `meaning on` checks the two installed files against their hashes again each time. If a file was damaged on the disk, it replaces the model and deletes every vector, and processes that still have the old one open notice and open the new one. Damage that makes the model fail is noticed at once, and search matches words. Damage that only makes its results a little worse is noticed by `meaning status` and `meaning on`, not by a search or by the page.
- **Without a connection**, `meaning on --from DIR` (on the page: "I already have the model's files") takes the same two files from a folder. Before the download, without the model, or if its file is damaged, search matches words. No error reaches the assistant.
- **On disk**, `<home>/models/bekko-a8m-v1/` holds the model (130 MB) and a 5 MB word list made from the tokenizer file. The word vectors, 100 MB of the file, are read from disk a row at a time. That is why a process grows by only about 70 MB.
- **At rest the process holds nothing.** The model is opened at the first search, on a thread of its own (section 6), and let go after five minutes without one.

**Where to host it** is not decided. Now the files come from Hugging Face. For the release we recommend an unchanged copy of the two files as an asset of a pai-node release on GitHub. The MIT license allows it, the interface already asks GitHub about new versions (unless that is turned off), so no further site learns the owner's address, and the files stay available if the author withdraws them. Hugging Face also cannot be reached from mainland China without help; `--from` covers that case until there is a mirror.

**Where its parts come from** is in [`THIRD-PARTY.md`](../THIRD-PARTY.md), which goes into the npm package and the app. The model is published under MIT. Its word list is the one of Google's Gemma 2 (256,000 pieces), and no page we found says which terms hold for that file by itself. As long as the owner's computer fetches the files from their author we pass nothing on. Before we host a copy, this has to be settled.

The model is not put inside the app or the npm package: it would make each of them 135 MB larger, for everyone and for every update.

## 4. At rest

```
vectors (memory_id, model, sealed), PRIMARY KEY (memory_id, model)
```

- `sealed` is the vector, one byte for each of its 384 numbers, sealed with a random nonce. Storing bytes instead of 4-byte numbers costs nothing that can be measured: the results on both sets are the same.
- The key is derived from the database key for this purpose alone. The additional data is `vectors:<model>:<memory id>`, so a vector moved to another row does not open. It is then dropped and worked out again.
- Each memory adds about 0.6 KB to `node.db`.
- In the clear: the memory's id (already in the clear in `memories`) and the model's name. That a memory has a vector says only that it is accepted, which its `status` column says too.
- **Also in the clear** is a second table, `kept_apart (a, b)`: the ids of pairs the owner decided to keep (section 7). Such a row says that these two memories are about the same thing, though not what. It holds no closeness and no text. The ids have to be readable for the trigger that deletes the row with either memory.
- Only **accepted** memories have a vector. A waiting proposal and an older version have none.

## 5. Forgetting

| Where a trace could remain | What happens |
|---|---|
| The vector in `node.db` | Deleted by a trigger in the transaction that forgets the memory. The same trigger acts on every other change to the memory's row: a new version, an expiry, a confirmation. The vector of a memory that lives on is worked out again. |
| Freed space in the file, and the write-ahead log | `secure_delete` overwrites the one, and the log is emptied after the transaction, as for the memory itself. If another process keeps the log from being emptied, it is tried again every minute. |
| An older version of the program on the same store | The triggers are in the database, not in the program. |
| A trigger that is missing, in a store that was changed by hand | Opening the store checks the five triggers by name. If one is missing, it is made again, and every vector is deleted and worked out anew, because nobody watched over them meanwhile. |
| A vector being worked out while another process forgets the memory | It is stored only if the memory's record is still, byte for byte, the one whose text was read. Otherwise it is dropped. |
| Backups and exports | Never hold a vector. A backup holds the owner's choice to have search by meaning on, as it holds other settings, and the pairs the owner kept apart, as ids. |
| A restore | Brings back memories and tombstones, as today, and no vector. The model is not in a backup either, so search matches words until the owner gets it again on the new computer; the command line says so at the restore, and the Memories page as long as it is missing. Then every accepted memory gets its vector. A forgotten one has no text to work from. A pair the owner kept apart comes back only if both of its memories do. |
| Copies on devices | A vector is never sent to a device. What a maker computes from its copy is part of its cache (§1.4) and has to go with it (§2.4). The device SDKs compute none. |
| Memory of the process | Vectors are opened for one search and dropped. The model holds nothing of the texts it has read. |
| A search that is under way | The model works out the question before the memories are read, not after. If vectors were missing, the memories are read again once those are done. So a memory that another process forgets meanwhile is not returned. After each wait for the model the caller's key and grants are looked up again too, so a key that was replaced meanwhile gets nothing. |
| Similar pairs | Worked out when the owner looks, and checked against the memories once more at the end. Only "keep both" is stored, as two ids, and a trigger deletes it with either memory. Turning search by meaning off keeps these choices. |
| Copies of the whole home folder, such as Time Machine | Hold sealed vectors exactly as they hold sealed memories. Nothing changes here. |

## 6. Searching, and what a caller can learn

1. The call is checked as today: client key, rate limit, grants, arguments. A refused call never reaches the model.
2. The memories the caller may read, in the categories it asked for, are picked **before** anything is scored. Only their vectors are opened.
3. Either all of these memories are ranked by meaning, or none is. Each search first works out some of the vectors that are missing among them, up to 600 characters of text or 30 memories. While more are missing, search matches words as today.
4. A memory's score is the closeness of its meaning to the question, or 0.6 times the share of the question's words it contains, whichever is higher. The second finds what stands only in a key, a category or `value`. On the test sets this makes no difference that matters, whatever the weight up to 0.7.
5. Results below 0.2, or more than 0.15 below the best, are left out.

A score depends on the question and on that one memory. There are no word statistics or averages over the store, so an unreadable memory cannot shift a score, an order, a cut or `more`. A test adds unreadable memories close to each question, before and after they have a vector, and the answers stay identical.

What remains, stated plainly:

- **While a long backlog is worked through**, unreadable memories are part of the queue, and so can influence *when* a caller's results change from words to meaning. This is so after search by meaning was turned on or the node restored. An agent can also bring it about: it proposes several long memories of its own that are accepted at once, and watches when a search finds them by meaning. The caller's own searches work through its backlog too, so it is short, whatever else is waiting. In four trials with the real model the change came 0.8 and 1.8 s after the thread started without unreadable memories, and 0 and 1.3 s with three long ones. That is too few to call the difference gone; what an agent could learn is that something was accepted within the last minute.
- **Time.** As today, a search takes longer when the store is larger, because the node decrypts every accepted memory. Search by meaning adds time only for readable ones.
- **The model does not run on the thread that answers callers.** The first version of the prototype worked out new vectors there, and an agent could feel it: its connection paused for 29 to 286 ms, by the length of a health memory it may not read. Now one thread works out what is missing, and it is started every minute whether or not there is anything to do. A second thread works out questions, and what is missing among the memories the caller may read. They are two threads so that a question never waits for the vector of a memory its caller may not read. Searches that arrive together share the work: a vector they all need is worked out once. Before the second thread was added, in 42 trials, the longest pause was 10 ms (middle value) when nothing was added, 10 ms for a short unreadable memory and 12 ms for a long one. The first thread costs about 65 ms of processor time a minute in each process.

**Scores mean something else than before.** 0.3 can be a good answer, and `confirmed` and `confidence` no longer raise a score. §5.4 leaves ranking to the node, and scores compare only within one result.

**New memories** are found by meaning at once, because the search itself works out a few missing vectors. Otherwise they get theirs in the background within a minute or two, in one process at a time.

**Speed**, 144 questions, median and 95th percentile, in one run on 2026-12-30:

| Memories | By words, as today | By meaning | Of that, finding and comparing |
|---|---|---|---|
| 100 | 0.8 / 1.1 ms | 26 / 35 ms | 1.4 / 1.6 ms |
| 1,000 | 5.7 / 6.2 ms | 35 / 45 ms | 11 / 12 ms |
| 5,000 | 30 / 33 ms | 86 / 101 ms | 61 / 70 ms |

Earlier runs, most of them while other programs were busy, gave medians by meaning of 26 to 63 ms, 36 to 99 ms and 91 to 171 ms.

The time is mostly the question's own vector, and grows with its length:

| Text | Time |
|---|---|
| A short question | 19 ms |
| A sentence of 20 words, or 35 Chinese characters | about 70 ms |
| The longest question the protocol allows, 200 characters: English / Chinese | 0.13 / 0.43 s |
| The longest memory, 500 common Chinese characters | 1.1 s |
| The worst case, 500 rare characters | about 2 s |

In the worst case the text is also longer than the model reads here (512 tokens), so its end is not searched by meaning.

**Other calls go on meanwhile.** With the model on its own thread, 120 memories and the questions of set B, a search took 34 ms (median; 53 ms at the 95th percentile), against 31 and 60 ms when everything ran on the answering thread. The longest pause of the answering thread fell from 225 to 18 ms, and during a question of 200 Chinese characters from 416 to 3 ms. A thread that gives no answer for 30 seconds is ended, and the search matches words. A client that closes the connection right after asking gets no answer, because the server ends first. The command line has no second caller, so it works out missing vectors on its own thread.

Turning it on for 1,000 memories takes one to two minutes, once.

## 7. Near-duplicates

§3.4 says a node SHOULD detect near-duplicates among memories without a key, across languages, and MAY ask the owner to merge them. §9.4 repeats it where a proposal is checked. We read that as a duty to notice and to tell the owner, not to decide the proposal by it. This reading is on record in SPEC-QUESTIONS.md, I12.

**Closeness cannot decide.** Share of pairs at or above a threshold, chosen on set A to find 90% of true duplicates there, measured on set B:

| | Same fact, English | Same, Chinese | Same, one in each | **Negated** | **Another number, time or place** | **Another person** | Same topic only |
|---|---|---|---|---|---|---|---|
| Chosen model, 0.60 | 75% | 83% | 83% | **92%** | **94%** | **83%** | 13% |
| Qwen3, 0.66 | 79% | 88% | 88% | **92%** | **89%** | **92%** | 10% |

"The user's review is on Thursday" and "The user's review is on Friday" come out at 0.92, closer than every true duplicate in set B (the closest is 0.86, the middle one 0.68). A threshold strict enough to let no such pair through finds no true duplicate at all, for any of the four models. A node that dropped or merged proposals by closeness would throw away exactly the corrections that matter.

**So:**

- **A proposal is not touched.** Its status, its reasons, its message and any question the node asks in the conversation are the same with and without a similar memory. `duplicate` still means an exact repeat the caller may read (§5.6). The model does not even run while the caller waits, so the time says nothing either.
- **The owner sees it in two places.** Next to what waits for them, on the Review page, when they check an import and in `queue list`: "You already have a memory about the same thing". And in a list of similar pairs among accepted memories (the page "Similar memories", or `pai-node memory similar`), closest first, from 0.60 up. A contradiction in that list is as useful to the owner as a repeat.
- **The owner decides:** forget one; write one that replaces both, which counts as written and confirmed by them (§3.4); or keep both, and the pair is not shown again. There is no single step for the second yet.
- Two memories in two slots are never a pair, in the list or beside a proposal: their keys say they are different things.

**How many false alarms?** Among all 7,140 pairs of different memories in each set, 0.60 marks one pair in set A and none in set B. A large store has far more pairs: if that rate held, about 35 at 1,000 memories and 900 at 5,000. One case in 14,280 is a weak basis for such a figure. So the page shows the closest ten and then more on request, and no count to work through. The list ends at 1,000 pairs; the rest come up once those are dealt with.

Listing the pairs takes 0.2 s for 1,000 memories and 4 to 20 s for 5,000, depending on what else the computer does, because every memory is compared with every other. It is done 10 ms at a time, and whatever else waits is answered in between. The longest pause was 29 ms at 1,000 memories and 67 ms at 5,000, most of it for reading all memories, as for the plain list.

## 8. What is built, and what is left before a release

**Built:** everything described above, in `src/meaning/`, with changes in the store, the node, the owner's operations, the backup, the command line and the interface.

**How it is tested without the model.** `test/meaning.test.ts` covers sections 3 to 7 with a stand-in for the model, and `test/meaning-threads.test.ts` the threads. `test/encoder.test.ts` runs the real encoder on a small model with invented numbers and words, and compares its tokens and vectors with what ONNX Runtime and Hugging Face's `tokenizers` made of the same nine texts. So the arithmetic is checked on every run of the tests, without a download. That the real model gives the right vectors is checked by `bench/check-encoder.ts`, which needs it. `test/ui.test.ts` covers what the interface asks of the node; the pages were looked at in a browser with the real model.

**Before a release that has it:**

1. A decision on where the two files are hosted, and which terms hold for the word list (section 3).
2. A run on an Intel or older Apple silicon Mac.
3. The changelog.

**Can be decided later:** whether setup should suggest turning it on; a stronger model as an option (bekko a25m first); whether a chat assistant should be told how to phrase queries.

## 9. Limits of the evidence

- **The test sets are small and invented:** 120 memories and 144 questions each, written by language models that saw neither the code nor each other's set. Real memories are messier, and a store of 5,000 has more near misses than one of 120. Differences of a few points between two models can be chance. Most questions were written to share no word with their answer (section 1), so the sets say little about everyday questions, for which search by words does better than here.
- **It is not good at saying nothing.** Asked something no memory answers, it still returns about eight results on set B (today: 8.5). A floor strict enough to stay silent in 44% of these cases finds 76% of the right memories instead of 96%. We chose finding.
- **Only English and Chinese** were tested.
- **One computer.** Slower Macs, Windows and Linux were not tried. The built code ran inside the signed Mac app's own runtime (Electron 45.8, Node 24.24, the build of 0.1.0): installing the model, both threads, a search, the list of pairs and turning it off. The app itself was not rebuilt with this code.
- **The download** was made once with `meaning on`, from Hugging Face, over one connection (9 seconds, both hashes right). The page's download was tried with the real files from a slowed-down site on the same computer, not from Hugging Face. Refusals of a wrong, a too large and a missing file are tested with made-up answers.
- **Speed at 100 to 5,000 memories** was measured with random vectors of the right size, which take the same time to compare as real ones.
- **No script repeats** the sqlite-vec test, the package sizes, the memory of `serve`, the pauses an agent sees, the comparison with and without the second thread, the four trials of section 6, the processor time of the filling thread, the time for 500 rare characters, or the run inside the Mac app. They were done by hand.
- **Search by words has ties.** Memories with equal scores come in an order that differs from run to run, which moves its figures by up to a point (34% or 33% in section 1).
- **The model is the work of one author.** Its quality here is what we measured, not a reputation. Pinning and keeping a copy cover its disappearance, not a flaw we did not find.
