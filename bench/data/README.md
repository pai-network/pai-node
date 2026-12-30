# Test sets for search by meaning and near-duplicates

Made-up facts about two invented people. No real person's data.

- `set-a.json`: used to choose settings (thresholds, weights).
- `set-b.json`: held out. Settings are never chosen on it; the results in the design document are given for it.

The sets were written by two separate authors (language models) who saw neither the code, the models under test nor each other's set, and both were committed before any model was run on them. Each has 120 memories (60 English, 60 Chinese), 144 queries and 144 pairs of sentences.

| Query kind | Number | What it is |
|---|---|---|
| `para_en`, `para_zh` | 30 + 30 | The query shares no content word with the memory it asks for |
| `en_zh`, `zh_en` | 24 + 24 | English query for a Chinese memory, and the reverse |
| `exact` | 18 | The query uses the memory's own words, a name or a model number |
| `none` | 18 | No memory answers it |

| Pair kind | Number | Same fact? |
|---|---|---|
| `same_en`, `same_zh`, `same_cross` | 24 each | Yes, worded differently, or one in each language |
| `diff_negated` | 12 | No: one negates or reverses the other |
| `diff_value` | 18 | No: another number, time, date or place |
| `diff_who` | 12 | No: another person or object, or the roles swapped |
| `diff_topic` | 30 | No: the same topic, another fact |
