# Speech, answer and summary accuracy

How ZenConnect measures how well its AI works on Arabic dialects and English, and what has been measured so far.
The test runs the product's own code: the recognizer that transcribes call recordings, the suggested replies of the
copilot with the knowledge base search, and the after-call summary, all through `services/ai-gateway`.

## Results

Nothing about speech or summaries has been measured with a real model yet: it needs an OpenRouter key (below).

Measured on 22 December 2026, without a model:

| What | Result | 95% range |
|---|---|---|
| The right help article is among the first three, 31 questions in ten kinds of Arabic and in English | 26 of 31 (84%) | 67 to 93% |
| The passage shown when no model answers states every expected fact | 21 of 31 (68%) | 50 to 81% |

These are written questions about 50 synthetic help articles, with the built-in word matching and no embedding model
(`kbtext.HashEmbedder`). Five questions did not find their article: two in Arabic dialects from the Maghreb and the
Levant, and one each in Standard Arabic, Egyptian and English. A multilingual embedding model is the likely fix.

For orientation only, not ZenConnect's results: a study measured the same speech model, Whisper large-v3, at 15%
words wrong on Standard Arabic, 28% on Egyptian, 31% on Saudi and Kuwaiti and 37% on Emirati
([arXiv 2611.19512](https://arxiv.org/html/2611.19512v1)). Expect dialect calls to be much harder than Standard Arabic.

## Run it

```sh
cd services/conv-intel
go run ./cmd/accuracy fleurs -lang ar_eg -dir /tmp/clips/ar      # 428 recordings; reads 1.5 GB, keeps 150 MB
go run ./cmd/accuracy fleurs -lang en_us -dir /tmp/clips/en      # 647 recordings; reads 1.9 GB, keeps 200 MB
export OPENROUTER_API_KEY=...                                    # never in a file in Git
go run ./cmd/accuracy voices -dir /tmp/clips/voices              # the dialect calls in computer voices
cmd/accuracy/run.sh -clips /tmp/clips/ar,/tmp/clips/en,/tmp/clips/voices -out /tmp/accuracy
```

`run.sh` starts a throwaway database and gateway on this machine and removes them. It writes `report.md` and
`results.json` (every transcript, reply and summary behind the numbers). Start with `-limit 20`. The gateway may spend
at most 2 USD; speech is billed by OpenRouter per second of audio, so set a limit on the key too. If the gateway
answers with its mock model the test stops: mock answers are never reported as accuracy.

To measure a company's own choice of models on a test system, run `accuracy run` with `-gateway`, `-signing-key`,
`-tenant` and `-speech gateway`. The company must be a test company, because the help articles are added to it.

## What is tested

| Material | Where from | What it says |
|---|---|---|
| FLEURS test set, Arabic and English | Google, CC BY 4.0, downloaded, not in Git | People reading written sentences. The Arabic is Standard Arabic read by Egyptians, **not dialect** |
| 17 test calls, 136 lines: Standard Arabic, Najdi, Hijazi, Emirati, Kuwaiti, Egyptian, Levantine, Moroccan, Algerian, Arabic mixed with English, English | Written for this test (`services/conv-intel/testdata/accuracy/calls.jsonl`) | Summaries; and dialect speech once the lines are recorded |
| 38 questions in the same dialects, 7 of them without an answer | Written for this test (`questions.jsonl`) | Suggested answers and knowledge search |

**Dialect speech** needs recordings. The dialect collections we found do not allow commercial use, and customers'
recordings must not be used, so there are two ways:

- `accuracy voices`: the calls read by a text-to-speech model. Clean and only roughly in dialect, so easier than real
  callers. Reported apart as "computer voices".
- `accuracy sheets -dir DIR`: one reading sheet per dialect for native speakers who agree to be recorded, with a
  consent line. This is the one that counts. Keep the recordings and names out of Git.

The calls and questions were written by an AI and need a check by a native speaker of each dialect.

## How it is scored

- **Speech.** Word error rate: words wrong, missing or extra, over the words said. Each recording is heard twice: as
  recorded, and as a telephone carries it (300 to 3400 Hz, 8 kHz, A-law). Spelling variants count as equal (alef forms,
  ة and ه, ى and ي, diacritics, digits), but a number word and its digits do not. A clip for which the service gave no
  result is listed, not counted as wrong words.
- **Answers.** Right means: every expected fact is stated, the right article was found, no number appears that is in
  neither the question nor the articles, and it is in the customer's language. The model gets up to 9 seconds, and
  the report says how many replies would have missed the 1.8 seconds a live call allows.
- **Summaries.** Right means: every expected fact is stated, nothing that did not happen, no number that was not said.
  Contact reason and outcome are scored apart. Calls recorded in full are also summarised from the recognised
  telephone audio, which is what happens on a real call.
- **Ranges.** 95%: Wilson for shares, bootstrap over sentences for error rates. Two calls per dialect show problems,
  not a difference between dialects.

Publishing results outside the project is the owner's decision.
