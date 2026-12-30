# The language model for search by meaning

The node works without it, and neither the npm package nor the desktop app contains it. It is downloaded when the owner turns on search by meaning, from the address and in the revision written in `src/meaning/model.ts`. The code that runs it is part of this repository and under its license, Apache-2.0.

Checked on 2026-12-30, on the pages named here.

| | |
|---|---|
| Model | bekko-embedding-v1-a8m |
| Author | Yuichi Tateno (hotchpotch) |
| License | MIT, as stated on [its page](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m). The page has no separate license file and no copyright line. |
| Made from | [bekko-embedding-v1-a8m-pt](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m-pt) (MIT), a reduced version of [mmBERT-small](https://huggingface.co/jhu-clsp/mmBERT-small) (MIT) by Marc Marone, Orion Weller, William Fleshman, Eugene Yang, Dawn Lawrie and Benjamin Van Durme, Johns Hopkins University |
| Files | `model.onnx` and `tokenizer.json`. The node keeps the first unchanged, and makes a smaller word list, `vocab.bin`, from the second. |

**The word list.** The page of mmBERT-small says that its tokenizer is the one of Google's Gemma 2; the model's own page says that its vocabulary was kept unchanged. Google publishes that tokenizer file in [gemma_pytorch](https://github.com/google/gemma_pytorch), a repository under Apache-2.0. The [Gemma Terms of Use](https://gemma.ai/resources/terms/) define "Gemma" as trained model weights and parameters, and mention neither a tokenizer nor a vocabulary. None of these pages says which terms hold for the tokenizer file by itself. This has to be settled before this project hosts a copy of the files.
