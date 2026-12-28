---
name: learning-without-llm
description: Add learning from use to an app without an LLM or embeddings. Covers incremental TF-IDF, co-occurrence, Hebbian link strengthening with decay, and topic discovery with NMF or LDA, on SQLite FTS5 or in the browser. Use for related items, suggested links, recommendations or auto topics that must stay cheap, private and explainable.
---

# Learning without an LLM

Counting goes a long way, works offline, and can say why. Add one method at a time, and only where a person would notice.

| Want | Method | Where |
|---|---|---|
| Find by words | BM25 in SQLite FTS5 | On each search |
| "About the same thing" | TF-IDF over shared rarer words | When an item is opened |
| "Used together" | Hebbian ties | When an item is opened |
| "What is this all about" | NMF over TF-IDF | When someone asks |

## Incremental TF-IDF

- Keep, for each word, how many items hold it. When an item changes, take its old words out and put its new ones in. Never recount everything.
- **With FTS5, keep nothing extra:** its index already holds the counts (`SELECT count(*) ... MATCH '"word"'`, or an `fts5vocab` table).
- Weight a word by `(1 + ln(times)) * ln((items + 1) / items_with_it)`. Read only an item's dozen strongest words.
- Skip a word on more than about 200 items, or 20% of them: it says little and costs the most.
- Noise guard: at least 3 telling words in the item, 2 of them shared, and a quarter of its weight. Show the shared words as the reason.

## Hebbian ties

- Two items **opened** within the same half hour: `w += 0.15 * (1 - w)`. It nears 1 and never passes it.
- Forgetting: `w * 0.98 ^ days`, **worked out when read**. A nightly job that rewrites every row is not needed.
- Being listed in a search result is not use. Counting it ties popular items to everything.
- Show a tie from the second or third time; once is chance. Cap ties per item (12 is plenty), but never drop the pair just used, or new ties cannot grow.
- Suggestions create their own evidence. Keep learned ties apart from links a person made, and never write them into the record.

## Topics

- For notes and other short texts prefer NMF to LDA: LDA has few words per text to work with, and is slower.
- Fix the starting points (the densest texts, or NNDSVD). Random starts give different topics on every run, which people read as broken.
- Few topics (about the square root of half the items, 12 at most), a few hundred words, 25 rounds. That is well under a second for 500 texts.
- An item joins a topic only with half its weight there and two of the topic's words. Leave the rest out; "no topics" is a fine answer.
- Texts of a handful of words are too short even for NMF. Group words that come together instead.
- Suggest, do not file: the person makes a topic or turns it down, with undo, and a refused one stays away.

## Privacy and proof

1. Never learn from private or deleted items, and forget ties when an item is deleted.
2. Keep an off switch, and a "forget what you learned".
3. Test: the same input gives the same output; adding items one by one equals counting them all at once; a word that becomes common stops linking.
4. Measure at 10,000 items before and after: saving, searching, opening. Saving must not get slower.
5. Read 50 suggestions from real text yourself. Raise the thresholds until none is embarrassing.
