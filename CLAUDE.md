# CLAUDE.md

hearth is a private, local chat companion with long-term memory: React + Vite front end, a Hono
backend that Node runs as TypeScript directly, one SQLite file, and Ollama for every model call.
Its main real use is **practising French**, so correctness of French is the bar, not pleasantness.

`README.md` is the full reference for behaviour (memory, context, Think, search, admin CLI, network).
This file is the working knowledge behind it: why things are the way they are, what was measured,
and what not to undo. Read the README section before changing a feature.

## Commands

```
pnpm dev:fullstack     # backend (node --watch) + Vite; http://localhost:5180, /api proxied to :8787
docker compose up      # gateway + hearth (api) + worker in containers (bind mount, host networking; README "In Docker")
docker compose -f compose.services.yml up --build -d   # the production images as services, on :8090 (README)
pnpm test              # vitest, server/**/*.test.ts, seconds; fakes stand in for Ollama
pnpm check-types       # tsc --noEmit
pnpm migrate           # apply pending migrations and exit (hearth also migrates on start unless HEARTH_AUTO_MIGRATE=0)
pnpm gateway           # the model gateway on :11435 (needs HEARTH_GATEWAY_TOKEN); optional for one process
pnpm worker            # memory extraction + summaries in their own process (with HEARTH_ROLE=api + the gateway)
node scripts/bench-slots.ts   # Ollama slot benchmark (1-4 simulated users; results in data/bench/)
node scripts/bench-extraction.ts --models a,b   # background-model bench: extraction, duplicate judge, summaries (data/bench/extraction/)
bin/hearth             # admin console (fzf menus); `bin/hearth help` for subcommands
```

## Release notes: a version and a CHANGELOG.md entry, in the same commit

**Every commit with a medium or large change bumps `version` in `package.json` and adds its release to
[CHANGELOG.md](CHANGELOG.md), in that same commit** (owner's rule, 2026-11-29, as ContestLogX does it: never
a commit that only bumps the version). Semver: a minor bump (0.11.0) for something new or changed, a patch
bump (0.11.1) for a fix worth a note; 1.0.0 is the owner's call. Tiny fixes nobody would notice, refactors,
tests, docs, CLAUDE.md, benches and scorecards bump nothing and add nothing (the build's sha still tells every
deploy apart). Unsure: a note is cheap, noise isn't.
- **The entry:** at the top, `## [X.Y.Z] - YYYY-MM-DD`, then bullets: `- **What's different, in a few
  words.** A sentence or two on what it means for them.` Written for the people who use hearth, not for the
  diff; "admins can…" for admin-only things.
- **Where it shows:** everyone who signs in reads it at Settings → Release notes (`client/src/ReleaseNotes.tsx`,
  parsed by `shared/release-notes.ts`), and the sidebar reads `hearth v0.10.0 · ec05900` (the version is
  baked in at build time, `__HEARTH_RELEASE__` from `package.json` in `vite.config.ts`; the sha stays the deploy's
  identity: `X-Hearth-Version`, the reload prompt and the image tags are unchanged). On the push to main, CI's
  `release` job tags every commit that brought a new version `vX.Y.Z` and publishes a GitHub Release with its
  section as the text, oldest first (so several versions in one push each get theirs; until 2026-11-29 only the
  version at the pushed commit was released).
- **Public and shown to every user:** no machine names, real chats, prompts or anything private (the same rules
  as the rest of the repo). Everything above the first version is notes for us and isn't shown.
- **`server/release-notes.test.ts` checks the file:** a version and a real date on every heading, the top one
  equal to `package.json`'s version, versions newest first and each once, dates never going forward, bullets
  that open in bold. Two sessions landing at once both bump to the same number: whoever lands second takes the
  next one on rebase.
- Versions 0.2.0 to 0.10.0 were numbered after the fact (one per day from 2026-11-17); v0.10.0 is the first tag.

Node 22.18+ runs `server/*.ts` with no build step, so the code must stay **erasable TypeScript**
(`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties, and imports carry
the `.ts` extension.

## The machine (it shapes every decision)

Mini PC: Ryzen 9 7940HS, **integrated Radeon 780M, no discrete GPU**, 64 GB DDR5 shared with the GPU.

- **Memory bandwidth decides speed.** A model reads its *active* weights per token, so: dense 27B
  ~7.6 tok/s, dense 12B ~10, mixture-of-experts with 3-4B active (Gemma 4 26B-A4B, Nemotron 30B-A3B)
  23-26. Prefer MoE models here.
- **Memory budget: a soft cap of 30 GB for the model** (owner, 2026-10-29; it was 20, then 25). The rest
  stays free for browser, IDEs, containers, VMs. Anything that makes the machine swap is out. The GPU
  may use up to **50 GiB** (`ttm.pages_limit=13107200 ttm.page_pool_size=13107200` on the kernel
  command line, 2026-10-29; the default is half the RAM, ~30 GiB): that's for testing bigger models,
  well above what one should take day to day.
- **Ollama is a systemd service** with drop-ins in `/etc/systemd/system/ollama.service.d/`:
  `OLLAMA_IGPU_ENABLE=1` (without it Ollama ignores the iGPU), `OLLAMA_FLASH_ATTENTION=1`,
  `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_KEEP_ALIVE=30m`, `OLLAMA_NUM_PARALLEL=3` (in `tuning.conf`;
  2 until 2026-12-06). **Since 2026-12-06 Ollama is a local build that forwards `id_slot`** (one small
  patch on the release, ollama/ollama#20227; the official binary is kept beside it for rollback), so
  callers can pin requests to slots. The owner's split: hearth's replies on slot 0, its background work
  on slot 1 (`HEARTH_OLLAMA_PIN_SLOTS=0,1`, the chart's `ollama.pinSlots`, set for the cluster in
  its values in the private repo), slot 2 for the owner's coding agent. Why: without pins a
  conversation can move to the other slot, and Gemma 4 (sliding-window attention) then re-reads its
  whole prompt (docs/ollama-slots.md, "Pinned slots").
  **Two slots for hearth** (since 2026-10-04; it was one): two requests at once, and hearth's
  `HEARTH_OLLAMA_SLOTS=2` must match Ollama's count when not pinning (pinned, it stays 2). Chosen from `scripts/bench-slots.ts`, written up in
  [docs/ollama-slots.md](docs/ollama-slots.md) (2026-10-04, Ollama
  0.33.3, 16k context, 1-8 simulated users each sending 3 messages in a ~1.3k-token chat; one run
  per cell, so expect noise). The GPU's total is fixed at **~33-36 tok/s** (memory bandwidth);
  slots only split it: one reply ~23 tok/s, two at once ~17 each, four ~11, eight ~5.5. More
  users than slots queue ~12 s per reply ahead (1 slot, 4 users: 40 s median wait); enough slots
  and the first word comes in 1.4-4 s. Each slot costs ~0.33 GB (`ollama ps`: 1 → 15.0 GB,
  2 → 15.3, 4 → 16.4, 8 → 17.7). Two covers the real use: the owner's reply plus background work,
  or two people at once; a third person is rare and waits.
  **Ollama kept every conversation cached at every setting**, even 4 users through 1 slot (later
  messages read their prompt in 1.4 s vs ~4.6 s for a reread). Mechanism unverified. The
  one-slot-era reasoning below ("a classifier call would evict the chat") may be weaker than it
  was; re-measure before relying on that either way. Note Ollama's `prompt_eval_count` is the whole
  prompt even on a cache hit; use `prompt_eval_duration` as the signal.
- First message after the model has been unloaded takes ~16 s to load it.

## Models in use

| Role | Model | Notes |
|---|---|---|
| Chat (`HEARTH_MODEL`) | `gemma4-26b-a4b-ud-64k` | Gemma 4 26B-A4B, Unsloth's UD-Q4_K_XL build of the QAT checkpoint, with Google's QAT assistant guessing ahead (`DRAFT`); thinking off, ~0.9 s/answer, ~29 tok/s in chat (38 on code at temperature 0), ~17 GB loaded |
| Thinking (`HEARTH_MODEL_THINKING`) | same model, `think: true` | same model = one copy in memory; a different one loads a second |
| Background (titles, summaries, extraction, duplicate checks) | `HEARTH_MODEL` via `ollamaJson` | never thinks; `format` JSON schema (extraction) or plain text, temperature 0.2 |
| Embeddings (`HEARTH_EMBED_MODEL`) | `embeddinggemma:300m-qat-q8_0` | memory recall and near-duplicate candidates |
| Reading aloud (`HEARTH_SPEECH_MODEL`) | `lfm3-omni:latest` | Liquid AI LFM3-Omni 1.7B, ~3 GB loaded beside the chat model; Ollama 0.40.13+; speech only, its text generation loops |
| Reading aloud, second engine | Kyutai Pocket TTS 4.0.1 | 100M, on the CPU (not Ollama), one server per language, ~7× real time int8; voices `pocket:<name>` |

The chat model is a **local tag**, made with `ollama create gemma4-26b-a4b-ud-64k -f
deploy/ollama/gemma4-26b-a4b-ud-64k.Modelfile` after pulling
`hf.co/unsloth/gemma-4-26B-A4B-it-qat-GGUF:UD-Q4_K_XL`: pulled as is, Ollama gives it a generic
template, so thinking and tool calls aren't separated. It replaced `gemma4:26b-a4b-it-qat` (the same
model, Ollama's library build) after the 2026-10-21 bench: ~6% faster run back to back, level on
everything else ([docs/model-scorecard.md](docs/model-scorecard.md)). The benches below were run on
the library build.

**Since 2026-11-23 the tag carries Google's assistant model for the QAT checkpoint** (speculative
decoding: `DRAFT` + `PARAMETER draft_num_predict 2` in the Modelfile; scorecard footnote ¹⁹). It
guesses the next tokens and the model verifies each, so answers don't change: the French bench gave
identical answers on all 458 items, and extraction matched. Writing speeds up 8-9% in chat at
temperature 1, ~20% on summaries, 41% on code at temperature 0; prompt reading and the first word
after a long prompt are unchanged. The costs: +1.3 GiB on the GPU, and **with both slots busy, 3-11%
slower in all** (two chats ~18 tok/s each instead of ~20). Don't undo these details: Ollama's default
of 4 guessed tokens is slower than no assistant at temperature 1 on this MoE, and the non-QAT
assistant is slower than none. `DRAFT` takes only a file path (`hf.co/...` fails), so the Modelfile
names the pulled assistant's blob; recreating the tag needs that `ollama pull` first. With the
assistant, `ollama ps` misreports the size (1.8 GB); the GPU's counter is the truth. pi and
`local-llm` use the same tag, so they get it too. One reply alone now writes ~27 tok/s without the
assistant and two at once ~20 each (Ollama 0.40.16, 2026-11-23), above the 0.33-era figures above.

Defaults live in `server/config.ts`; `.env` overrides them; the real environment overrides both.
`.env.example` mirrors the defaults and is read by nothing.

## How the model was chosen: the French bench

The bench lives in `~/src/other/model-bench/french` (model-bench: local git, **no remote**; it
holds every model bench, see its README). Its answer key is
generated from Aubemer's private content at run time and is never committed, and must never be
copied into this public repo.

**Rule one: no model writes the answer key.** Sources, strongest first: Aubemer's hand-signed
conjugation golden file (also checked against Morphalou 3.1), Aubemer's noun genders (Morphalou's
gender data was measured unreliable and is not used), Aubemer's authored drills (a model disagreeing
is flagged for review, not auto-failed), and bench-written relative-pronoun items (spot-check them).

```
cd ~/src/other/model-bench/french
./bench.sh gen                       # quiz.json (158 items) + grading.json (150 right + 150 wrong), from Aubemer
./bench.sh quiz [model ...]          # "+think" suffix enables thinking; results/<label>.json
./bench.sh budget <model> 50 100 200 # budget-capped thinking on the grading section
./bench.sh grading <model>           # the 300 grading answers, into results-grading/
```
`bench.sh` skips with a note when Aubemer isn't next to model-bench (`AUBEMER=` overrides).

Fixed seed, temperature 0, one model loaded at a time, run overnight. Grading scores two errors
separately, and **false corrections are the one that matters**: marking a right answer wrong teaches
the learner to distrust French they know. Missed errors (accepting a wrong answer) are less harmful.

### Stage 1: 158 questions, 10 setups (2026-09-29/30)

| Setup | Score | False corr. /20 | Missed /20 | Median | Loaded |
|---|---|---|---|---|---|
| Gemma 4 12B + thinking | 157 | 0 | 0 | 22.9 s | 7.7 GB |
| Gemma 4 26B-A4B + thinking | 156 | 0 | 0 | 11.0 s | 15 GB |
| **Gemma 4 26B-A4B** | **153** | **0** | 3 | **1.2 s** | 15 GB |
| Gemma 4 12B (previous hearth model) | 150 | 4 | 3 | 1.7 s | 7.7 GB |
| Nemotron 3.5 30B-A3B | 142 | 3 | 4 | 1.5 s | 20 GB |
| Mistral Small 3.2 24B | 141 | 6 | 5 | 2.4 s | ~16 GB |
| Ministral 3 14B | 140 | 7 | 4 | 1.4 s | 8.9 GB |
| Qwen 3 14B | 138 | **9** | 6 | 1.6 s | ~10 GB |
| Mistral Nemo 12B | 135 | 0 | **14** | 1.1 s | ~8 GB |
| Aya Expanse 8B | 105 | 8 | 13 | 0.9 s | ~6 GB |

- Knowledge was rarely the problem (93-100% on conjugation and gender); **grading** separated them.
- Qwen is too harsh, Nemo is a yes-man, the Mistral family graded worse than both Gemmas, Aya 8B is
  near coin-flip. Deferred and not worth it: Aya Expanse 32B (dense, ~6 tok/s), DeepSeek-R1 distill.
- The two thinking runs each lost one item to a **bench bug**: Node's `fetch` gives up at 300 s and
  one unlimited-thinking answer ran longer.

### Thinking budget (Gemma 12B, 40 grading items)

| Budget | Correct | Median | Worst |
|---|---|---|---|
| none | 33/40 | 1.7 s | 2.2 s |
| 50 | 36/40 | 9.2 s | 9.7 s |
| 100 | 39/40 | 15.4 s | 17.5 s |
| **200** | **40/40** | 27.2 s | **29.9 s** |
| unlimited | 40/40 | 29.2 s | 300+ s |

200 tokens keeps all of unlimited thinking's accuracy and removes the runaways. Hence
`HEARTH_THINKING_TOKEN_BUDGET=200`, which is the **Medium** Think effort. High (`_HIGH`, 400) and
Max (`_MAX`, 800) were added 2026-10-05 for harder, non-French questions and are **unmeasured**:
nothing shows they grade French better, and each doubles the worst-case wait. Run `budget.ts` at 400
and 800 on something harder than the grading set before claiming they help.

### Stage 1b: 300 grading answers (150 right, 150 wrong)

| Setup | Correct | False corr. /150 | Missed /150 | Median | Worst (excl. 1st) |
|---|---|---|---|---|---|
| Gemma 4 12B, fast | 280 | 15 (10%) | 5 | 1.7 s | 2.0 s |
| Gemma 4 26B-A4B, fast | 286 | 5 (3.3%, 95% CI 1.1-7.6%) | 9 | 1.2 s | 1.3 s |
| **Gemma 4 26B-A4B, thinking ≤200** | **300** | **0 (under ~2.4%)** | **0** | 12 s | 14 s |

The first answer of each run also pays for loading the model (9-26 s), and the published write-ups'
"worst 26 s" for thinking is that first answer. 143 of the 300 thinking answers hit the 200 cap.

- **The stage-1 "zero false corrections" for the fast 26B was luck.** It is about 1 in 30. The model
  choice stands; the claim does not. (Older comments and README text may still say "no false
  corrections"; that refers to the 20-item sample.)
- Blind spot in fast mode: 8 of its 9 missed errors were a *tu* form missing its *-s* (*tu écoute*).
  Thinking caught all of them. All fast-mode errors were conjugations; genders and pronouns were clean.
- Ambiguous-gender nouns (*la maire*, *une élève*, *le/la tour*) are excluded from the wrong answers.

**Every model tested is on one table: [docs/model-scorecard.md](docs/model-scorecard.md)** (size, speed,
thinking, each bench, extraction, verdict, and the owner's rule for replacing the current model). Add a
row whenever a model is tested. The public write-up is [docs/model-selection.md](docs/model-selection.md) (method, all results, and
the design decisions they led to). Keep it in step when results change. Private, outside the repo:
`~/french-model-report.md` (stage-1 working report, including every miss and answer-key checks; it
quotes Aubemer drill items, so it must not be copied here), `~/linkedin-article.md`,
`~/linkedin-post.txt`, charts `~/hearth-grading-chart.png` and `~/hearth-think-auto.png`.

**Worst-case times:** each bench run's first answer also loads the model (4-26 s). Worst times in
this file and `docs/` leave it out; the older private write-ups and the chart include it (their
"worst 26 s" for thinking is really that load).

## Design decisions that came from measurement (don't undo them)

- **Think: Auto uses keyword rules, never a model call** (`server/think-router.ts`). With one Ollama
  slot, a classifier request would evict the cached conversation and the next reply would reread the
  whole chat. Auto thinks when asked to check/correct/grade French, when answering or disputing a quiz
  hearth just gave, when asked for a French quiz, or for why/exceptions/differences in a French grammar
  question. `aboutFrench` gates each rule so "is it correct that Willie Mays…" stays fast. A question
  about wording ("is it correct to say: je m'en voir", "don't they use « je m'en vais »") thinks on
  one sign of French (an elision, a lowercase accented word, a French-only word; curly apostrophes
  straightened): chat 55's unquoted "je m'en voir" went fast because `aboutFrench` wants 4 French
  words. On all 660 live messages (2026-10-30) it added 3: chat 55's two, and a pasted answer about an
  album "J'm'en fous". Capitalised accented words don't count (names: Adé, Pérolin fired before that).
  Out of reach: French with no such sign ("on y va"). **A message written in French thinks**
  (`writtenInFrench`: French function words outnumber English ones 2:1, at least 2; 2026-10-31). Chat
  55, practising in French after asking hearth to correct as it goes: fast replies "corrected" correct
  sentences ("je suis dans mon lit" to itself, a circumflex on "c'était"); replayed from the real
  history, fast invented a mistake 6/6 on the correct ones, the real thinking path (200 cap) 0/6, and
  caught all 9 real errors (fast missed "de améliorer"), at 14-22 s a reply. On 660 live messages it
  adds 32 (16 → 48): 26 in the French practice chat, 2 more French, 4 pasted French song lists. Checked
  against labelled messages in `think-router.test.ts` and real history. Keyword rules miss rephrasings;
  the On/Off setting is the override, and every fast reply gets a "Re-answer with thinking"
  button (its tooltip calls out a reply that corrected itself, `SELF_CORRECTION`). It was only on
  self-corrections at first; a fast searched answer that put Week 6's date on Week 5 and left out
  the opponent showed fast replies need the one-click retry too (the same question thinking at
  Medium got both right).
- **Budget forcing** (`ollamaThinkingChat`): count reasoning chunks (~1 token each), abort at the
  budget, then call the fast path with the reasoning handed back as a user-role "private notes" message.
  Reasoning is never shown or stored. `thinkingReserve(budget)` (`chat.ts`) holds back `2 × budget + 64`
  tokens of context, for the reply's own effort level (`shared/think-effort.ts`; the budget rides
  in `ChatOptions.thinkingBudget`), so Max can trim more history in a long chat than Medium.
  Reasoning that ends under the budget with no text and no tool call gets the same "answer now" turn
  (it surfaced as "The model returned an empty reply" with Think on). With tools offered, that turn
  adds "or call a tool if you need one": without it, a cut before searching made the model answer
  from memory and invent specifics (searched 1/9 runs; 6/9 with it).
  Keep `tokens++` on its own line (a comment explains why).
- **Keep the prompt start stable for Ollama's cache.** Order: personality, always-remembered memories,
  running summary (all in the system prompt), then history. Recalled facts change every message, so
  they are prepended to the **newest user message in the prompt only**, never stored. Putting them in
  the system prompt made every reply reread a ~7k-token chat (~22 s vs ~1 s).
  **The reply after a searched one rereads most of the chat** (expected, not a bug). Search results
  are in the prompt for one turn only, so the next prompt is shorter mid-history and the cache stops
  matching there. Gemma 4's sliding-window attention (`n_swa = 1024`) means llama.cpp can only resume
  from saved context checkpoints, and the nearest one is often near the start: measured 2026-10-17
  (live, ~6k-token chat, Medium) as ~5.3k tokens reread on both the thinking and the answer call,
  54.8 s vs the usual 24-29 s. One reply, then back to normal. To find where a prompt diverged:
  `journalctl -u ollama` shows `checking checkpoint with [a, b] against N` (N = the first token that
  differs) and `restored context checkpoint (... pos_max = M)` (resumed at M; `prompt eval time`
  is the reread). A large M-to-N gap is this effect; a small N means the system prompt changed.
- **Context: 64k loaded (`HEARTH_NUM_CTX`), 16k used (`HEARTH_CONTEXT_BUDGET`).** The budget is
  what trimming and the summarizer use (fold past half, keep the newest quarter verbatim): at 8k
  long chats no longer fit and trimming changed the prompt start every turn (~7 s per reply), and a
  32k budget lets an unsummarized chat reach ~17k tokens, a 60 s cold reread. The window is 64k only
  to match the agent harnesses' 64k tag of the same model (32k until 2026-10-13): Ollama reloads on
  a `num_ctx` mismatch, so the two evicted each other (5-15 s plus a cold reread). Measured 2026-10-07 with 2 slots: 15.79 GB at 32k
  vs 15.26 at 16k, same tokens/s, and 0.0 s load switching between the tags at the same size. If
  the harnesses' context changes, change `HEARTH_NUM_CTX` with it. **A folded chat's earlier words ride on
  top of the budget** (`HEARTH_EARLIER_WORDS_TOKENS`, 4096, below): the fold points stay at half and a
  quarter of 16k, so a folded chat's prompt can reach ~20k.
- **A reply carries up to 800 tokens of memories** (`MEMORY_BUDGET_TOKENS`, `shared/memory-budget.ts`):
  always-remembered ones (the user's, then the assistant's) first, recalled facts in what's left, so
  always-remembered text past ~2,000 characters crowds recall and past ~2,800 some no longer fit, silently.
  The Memories page shows the total on both tabs (`alwaysUse`, same estimate as the server) and warns at
  each point (owner's request, 2026-11-18). The count of recalled facts doesn't matter to a reply.
- **Memory recall: EmbeddingGemma's task prompts, threshold 0.30, top 6** (2026-11-24). It was raw text
  at 0.38 (measured then: related 0.44-0.61, unrelated 0.19-0.30), and the owner saw a two-letter
  goodnight get three unrelated memories once the "Remembered" line showed them. On raw text a short
  message resembles everything: on 25 made-up memories, 18 filler messages ("lol", "brb", "ok", 👍) pulled
  88 facts over 0.38 ("brb" matched 21). With facts embedded as documents and the message as a search
  query (`DOC_PREFIX`/`QUERY_PREFIX`, as look-back) filler scored 0.19-0.27, but real matches dropped too
  ("can you quiz me on French verbs?" 0.36 against learning French), so the bar moved:
  at 0.30, 25 filler messages got 6 facts in all (one message, "same") and 20 real ones got 19, nearly all
  the fact they were about (a shrimp recipe → the shellfish allergy, a node that keeps rebooting → the home
  cluster); 3 related-but-reworded ones got nothing (new tires vs the car, wine for brisket vs the smoker).
  Ad hoc, scratchpad. The prompted vector has its own column (`recall_embedding`, migration 020, cleared
  by a trigger whenever the wording changes), because near-duplicate detection's 0.85 and the extractor's
  closest-memories pick were measured on the raw `embedding`; those are unchanged.
- **Near-duplicate memories: embeddings pick candidates (≥0.85), the model decides** with a yes/no
  schema. Similarity alone can't separate rewordings (0.86-0.94) from different facts on one topic
  ("learning French" vs "learning Spanish" 0.886). Any failure keeps the memory.
- **Corrections update the memory behind them** (`instructions` in `extract.ts`). A vague memory
  ("drinks Dunkin' coffee ... in a Tervis") led to a wrong reply; the user corrected it, and the old
  wording ("if a new detail changes or extends a memory, update it") updated it in 0 of 10 runs: the
  model added the correction as a second memory instead, so the vague one stayed. "Check for the
  same subject; if one exists, do not add, update it" plus "rewrite the memory behind a correction"
  updated it 5/5 (probe) and 3/3 (end to end), with 0 updates in 15 control runs on ordinary chats
  (2026-10-10, live history, fast mode). Updates run longer, so `MAX_MEMORY_CHARS` went 300 → 400:
  4 of 5 rewrites were 300-343 characters and would have been silently dropped; asking for "under
  300" made the model drop details (the tea) or overshoot anyway. The duplicate add of the same
  correction still survives about 2 runs in 3 (the yes/no judge errs to keep); harmless, as both agree.
  **Past 80 memories the extractor sees the ones closest to the chat** (`memoriesToShow`, 2026-11-18,
  owner's request, at 112 memories). It was shown the 80 newest-changed, so a correction to an older memory
  couldn't find it. Now: all up to `MAX_EXISTING_SHOWN` (80), and past that the always-remembered ones
  plus the facts with the best match against any message read (embeddings already stored), listed
  newest-changed first as before; newest-changed if embedding fails. Probe on the live UD model, a made-up
  user with 124 memories and the 4 targets oldest, 3 runs each (ad hoc, scratchpad): a correction updated
  the old memory 0/12 before (each became a second, contradicting memory) and 12/12 after; two control
  chats added their fact and touched nothing else, before and after. Leftover: a correction can still add
  a memory beside the rewrite (6/12: "no longer drives the Civic" plus "drives a Subaru", or a duplicate
  that agrees), never a contradiction. ~1-3 s slower per run in the probe, which embedded all 124
  memories every run; live, only the chat's messages are new. Not raised to 150: it only postpones the
  limit, costs ~8 s of prompt per run, and extraction was tuned on lists of 80 or fewer.
- **Every new memory must be something the user said about themselves** (`statedByUser` in
  `extract.ts`): a yes/no check per addition, before the duplicate check. A lone lookup ("who is the
  Jaguars' quarterback?") became "interested in the Jaguars" in 3 of 20 extractions of that real chat
  (live history, 2026-10-11); a rule in the main prompt left it at 1 in 5. With the check: 0 of 20, the
  generic suite unchanged (real facts and "I'm a Bears fan" kept, corrections still update), and the
  duplicate add of a correction stopped appearing. Trade-off: interests implied only by questions are
  dropped too (a Diablo comparison chat no longer adds "interested in Diablo 4"). Updates aren't checked;
  any failure keeps the memory.
- **Every memory must last beyond the day** (`isLasting` in `extract.ts`): a yes/no on the memory text
  alone (short and cheap), for additions (before `statedByUser`) and updates (a fleeting rewrite leaves
  the old memory). Live memories included "is currently watching UCF vs. BYU, tied 24-24", "going to a
  game tonight" (with the seat numbers), "notes it is still dark at 6:30 am", and a score hearth got wrong
  ("BYU won 28-24") that a later, unchecked update padded with play-by-play. Measured 2026-10-25 on 18
  real extraction windows rebuilt from the live history (`data/bench/extraction-lasting.json`, private),
  live UD model: noise kept 21/45 before, **6/100** after (the rest: "lives in Florida, where it is still
  dark at 6:30", and one about where free tickets come from); lasting facts lost unchanged and none by the
  check (20 runs with `dropped` counts: the misses were facts the extractor never proposed); the generic
  suite unchanged (updates 30/30, judge 120/120). On all 79 live memories x3 the check flagged exactly the
  six bad ones every time, plus one good one (about a phone's battery) once in 219. Two wording lessons:
  "if part of it is lasting, answer true" let mixed memories through ("a hockey fan **attending a game
  tonight**", 10/10), and a stricter "mixed means false" dropped good ones; what fixed it was the
  extraction prompt line "leave out what only matters on the day" (mixed memories stopped being written).
  Without "stories from their past" the check dropped "his wife met a famous ballplayer" 3/3. The bench's
  `expect.keep`/`expect.avoid` regexes score this; keep both rates, and treat a lost fact as the worse error.
- **"For now" memories: a situation that lasts days or weeks, then ends** (`server/for-now.ts`,
  `shared/for-now.ts`, `memories.until`, migration 021; 2026-11-25, owner's request). A new chat knew nothing
  of a week-long trip the owner had talked about for days in another chat, or of the place he went each
  evening (owner-approved look at that chat's mentions and a month of memories; their words stay out of this
  repo): each mention of the place was a "tonight" moment, which extraction rightly leaves out, and a
  week-long trip fails the next-month test, so the trip only showed up inside other memories, and recall
  attaches those only to a message about it (a made-up "Good evening!" got nothing). Now extraction can give a memory `until`, its last day; until then
  it rides on every reply, on the newest message (never the system prompt: one added mid-chat would make the
  chat reread it all), at most 5, after the always-remembered ones in the budget, not on the "Remembered" line:
  a chat's first reply gets its own "For now: N" line (`messages.for_now`, migration 023; owner's call after a
  new chat named the ship from a hand-added one and nothing under the reply said where it came from).
  The day after, the memory sweep rewrites it once in the past tense with its month and clears `until`; an
  answer that isn't one sentence, or a failure, keeps the words (owner's calls: rewrite, a week when no end is
  given, "For now" on the page). It then waits under **Ended** on the Memories page (`ended_on`, migration 022;
  owner's idea, same night) for Keep for good, Edit or Forget, recalled when relevant meanwhile (owner's
  choices: rewrite first, then review; used while it waits). Each guard came from the probe (made-up chats, live UD model, x3 per case; ad
  hoc, scratchpad): the prompt alone gave "learning ukulele since the summer" an end date 3/3 and a dog 1/3, so
  `isTemporary` (yes/no on the memory alone) turns a no, or a failed check, back into a lasting memory; "dentist
  appointment tomorrow" became for-now until tomorrow 3/3 despite "anything over by tomorrow" in the prompt, so
  a new one must end two days out; an extended trip came back with the new date in its words but not in
  `until` (0/3 with one wording, 3/3 with another), so an update's latest YYYY-MM-DD becomes its end; "update
  it by its id" for details during a trip sent the model to overwrite an unrelated lasting memory with the
  cruise 3/3, until it said "in the one you add if it's new"; and with only today's date "flying Monday, back
  Thursday" ended on the Sunday 3/3, so the prompt lists the next two weeks' dates (right 3/3). Final: six
  situations 18/18 for now with the right end (a week by default, "back Sunday", a visit, a deadline, a work
  trip; a flu "rest of the week" got the Monday), the trip's favourite bar kept 3/3, an extension moved the
  end 3/3; seven lasting controls 0/21 with an end; tonight's game, dinner and show and tomorrow's dentist 0
  for now. Rewrites 21/21 usable, 0.5-1.4 s. Through the real server, a new chat's "Good evening!" asked about
  the cruise 3/3 with it for now and 0/3 with the same memory as an ordinary fact; "what should I do tonight?"
  suggested the piano bar 3/3 vs 0/3. Leftovers: details from a trip's first day are saved beside it as
  lasting memories, not inside it, and an update that merges one can add a lasting copy too; a rewrite dates a
  trip by the month it ended. Mutation-checked (37 sabotages, then 8 for Ended, all caught, after three
  tests were made stricter); the page checked at phone width, light and dark.
- **Extraction never creates `profile` memories and never deletes.** The model turned "keep this reply
  short" into a standing preference, so only the user promotes a fact to profile.
- **Chat goes first** (`server/busy.ts`). Every model call goes through the scheduler, which hands
  out Ollama's slots (`HEARTH_OLLAMA_SLOTS`, which **must equal `OLLAMA_NUM_PARALLEL`**: more and
  Ollama queues out of sight, so a reply can wait behind background work). A reply takes a free slot,
  else preempts a background call, else waits (`onQueued` → the `queued` event), with turns between
  users. Pinned (`HEARTH_OLLAMA_PIN_SLOTS`), the two slots are real Ollama slots: a reply takes the
  reply slot, else the background slot (preempting the call there), else waits; background calls
  only ever use the background slot, one at a time; speech and the translation popup (`replyJson`,
  replies on models of their own) prefer the background slot. A slot stays its user's while they
  keep chatting (`HEARTH_OLLAMA_SLOT_IDLE_MINUTES`, 10; chart `ollama.slotIdleMinutes`), so two
  people don't swap slots and re-read; the user on the background slot moves to the reply slot once
  it has been idle that long (docs/ollama-slots.md, "Pinned slots"). For watching it live, an admin's
  Settings → Debug → Show slots (`users.show_slots`, migration 029) makes chat.ts add `slot` and `stats`
  events to that admin's reply streams (never anyone else's), shown under each reply (`slotLine` in
  ConversationView; kept on this page only). The slot
  reaches Ollama as `options.id_slot` (set by `chat()`/`background()` in-process, by the gateway
  otherwise). Background jobs use `model.background(...)`, only start when no reply is waiting, and fail
  with `PreemptedError` when preempted; they write nothing and retry later (extraction skips its
  15-minute failure backoff for preemption). One waiting over 10 minutes runs next, unpreempted.
  Add new background model work the same way, never by calling `ollamaJson` directly. Reply text is
  queued to the client, not awaited, so a slow or stalled client can't hold a slot.
- **Images are never stored** (owner's call): the model sees an image on its own turn, then a
  background job (`describeWaitingImages` in `images.ts`) writes a transcription + description to
  `messages.image_note`, and that stands in for it from then on. Undescribed images live only in
  `PendingImages` (server memory). Don't add a BLOB or file store, and don't keep images in history:
  ~260 tokens each, every turn. The describe request continues the just-answered prompt so it hits
  Ollama's cache; keep it that way.
- **Web search is asked for by the model and approved by the user, per search** (owner's call:
  the card, not a checkbox). The tool is offered on every reply, but a tool call only stores a
  `PendingSearch` (a `pending_searches` row, so it survives restarts) and sends a `search` event;
  `POST /conversations/:id/search` with `approve: true` is the only path to the search engine. Keep
  it that way for any future tool that reaches outside the machine. Results are seen on one turn only; the DB keeps links (`messages.sources`), never
  result text. Without today's date and a firm "call the tool instead of saying you can't check",
  Gemma 4 called it for 1 of 10 questions that needed it (9/10 with, 0 false calls in 10; a
  20-message probe, so small). The last line ("this season", "latest", "next" mean the current
  year) was added after a 2026-10-06 probe (fast mode, 4 runs per question): "what's the latest
  iPhone model?" searched 1/4 without it, 4/4 with; the Bears' and Formula 1 schedules already
  searched 8/8 (7 naming 2026, none a stale year), and named 2026 in 8/8 with it. **Recommendations
  search first** (2026-10-17, owner's call): from memory, 31% of 130 recommended names (bands, albums,
  games) didn't exist and every niche-music reply had one; the paragraph "call web_search before
  answering, even if you think you know some" took searching from 0/50 to 47/50 (fast and Medium).
  A softer "unless you are certain" did nothing (2/50), so don't add that escape back without a
  probe. Cost: 4 of 25 controls searched needlessly, all famous lists (Beatles albums, Puccini).
  Known leftover: queries sometimes gain "2026" ("underrated shoegaze bands 2026") from the
  current-year line. Probe script and results were ad hoc (scratchpad), not committed; **cap the
  rate of any bulk SearXNG checking** (~50 quick queries got the home IP rate-limited by Brave,
  Google and DuckDuckGo, which took hearth's search down too). Leaving `tools` out of a request didn't force a full prompt reread
  (measured ~1.4 s vs 7.6 s cold), so background calls without tools still hit the cache.
- **Free prose from background jobs is plain text, not a JSON schema** (summaries, titles, image
  descriptions: `json(messages, null)`). Under Ollama's `format` grammar, a `"` the model meant to open
  a quotation closes the string, so text was silently cut mid-sentence ("…how the band's" before
  `"engine"`); it clipped a chat summary and two memories. Extraction keeps its schema, with a
  `pattern` (no raw `"`, must end in punctuation) that Ollama enforces. Use the same for new schemas.
- **The summary's topic list is kept by code, not the model** (`server/summarize.ts`, 2026-11-06).
  Rewriting one under-200-word summary each fold lost the oldest topics, so a long chat forgot how it
  began. Replayed on two long real chats, three runs each: early topics found rose from 1/8 and 2/6 to
  7/8 and 5-6/6, at the same ~19 s a fold. Asking the model to copy the list kept it (1,639 of 1,642
  lines) but took up to 60 s and turned one chat's list into ~100 bare names. Gemma 4 E2B was twice as
  fast but lost early topics; given small pieces it found them by quoting the chat, at ~29 s a fold.
  Older chats aren't refolded: their prose becomes the list's "Earlier" line at their next fold.
- **Look-back: a long chat finds its own folded-out past** (`server/lookback.ts`, 2026-11-23; owner: a
  long chat "totally forgot what we talked about a couple hours ago"). The summary keeps a "Latest" of
  under 60 words, rewritten each fold, and a topic line per subject, so a detail two folds back (a time,
  which day, what hearth recommended) was gone. Folded messages are cut into pieces of up to 500
  characters, embedded and stored (`message_pieces`), and each new message in a summarized chat gets the
  best-matching earlier exchanges (cosine ≥ 0.45, at most 3 and 2,400 characters) on the newest message,
  like recalled facts: never stored, never in the system prompt. Measured on a synthetic 93-message chat
  (7 folds, 390 pieces; live UD model, 3 runs per arm; ad hoc, scratchpad): back-references answered
  13/33 → **27/33**. Five details only the verbatim text held went 0/3 → 3/3 each (a vet appointment's
  time, the day a trip had Sintra, the side vegetables, a brine time, the part of a recital piece the
  child worried about); what the topic list names (a neighbour's name, a paint colour, a French word) was
  3/3 either way. Six new-subject controls: nothing attached on 5; the sixth (history podcasts) got the
  French-podcast exchange and opened with a fitting "since you're already doing the French podcasts". No
  old subject was dragged in. **Use EmbeddingGemma's task prompts** (`title: none | text: ` for pieces,
  `task: search result | query: ` for the message): raw, "can you explain how tides work?" scored 0.58
  against "can you explain what brining does?" (worded alike) and controls reached 0.65, overlapping the
  back-references (0.46-0.73); with the prompts controls topped out at 0.40 (podcasts 0.48),
  back-references 0.46-0.68, and the right exchange ranked first 7/11 instead of 5/11. Memory recall
  uses them too since 2026-11-24 (see "Memory recall" above). Cost: first word 0.53 s → 1.17 s median
  (max 2.0 s) when something is attached (~370 tokens), one ~17 ms embedding otherwise. The reply after
  it doesn't reread more: its first word was 0.93 s vs 0.98 s without look-back (median, 12 pairs), as
  the block leaves with its turn, like recalled facts.
  Leftover: a detail said in passing in a message worded unlike the question ("He's a beagle mix, about 9
  years old" for "how old is he?", 0.33) isn't found; both arms then said it was never mentioned, and
  neither invented an age.
  **The reply says what it drew on** (owner's request, same night): "Recalled from earlier in this chat ·
  10:18 PM · 10:22 PM" (look-back) and "Remembered N things" (the facts memory recall attached; tap for the
  list; never the always-remembered ones, which ride on every reply). Owner's words: **"recalled" means
  this chat's own past, "remembered" means memories**; keep them apart in UI and docs. One `recall` event
  before the first word (`DrewOn`, from `assemble` with the prompt). Memories are saved as ids
  (`messages.remembered`, migration 019) and read back with their current wording, only from the user's
  own (a forged id of another user's memory shows nothing). It rides a waiting search card's state, so the
  reply after the card (and after a restart) keeps it, as does a stopped one.
  **Chat 71 (owner-approved look, 2026-11-24; its words stay out of this repo): the assistant's name
  decided the match.** A question about something earlier that evening, addressed to the assistant by
  name, recalled three short messages that also named it (0.562, 0.536, 0.519), while the message that
  answered it scored 0.472 and came 4th. With the name left out of the question it came first (0.536,
  next 0.458) and none of the three made the top six; leaving it out of the pieces too changed nothing, so
  only the query is cleaned (`withoutName`, the user's own name for the assistant). One recalled excerpt
  was the assistant's own apology for forgetting, which named part of the answer; instead of answering
  from it, the model made a speech about being tested on its recall, so the instructions now say to answer
  from the excerpts when asked about them and never to comment on them or on how its memory works
  (`LOOKBACK_HEADER`). Trap probe on the synthetic chat (assistant named Nova,
  short "Nova" messages, a "you don't remember the band??" apology, 3 runs per arm): as shipped every
  question recalled the three "Nova" exchanges, and "Nova, how do tides work?" got them attached 3/3;
  without the name the right exchange came back and tides got nothing. The meta speech didn't reproduce in
  any arm (0 of 36 back-references), so the new instructions are unmeasured. Answers were level (the topic
  list held the band); a song known only from hearth's suggestion before "Haha done, they're playing it
  now" was missed in every arm, and with the name left out the model said it didn't know rather than
  guess. Adding the message before a short opener never triggered there, so it was dropped.
  **Tapping a time shows what the model was shown** (owner: the jumps landed on messages that looked
  unrelated, because the match was often in hearth's reply below the user's message). `messages.recalled`
  now keeps, per exchange, its first message, the message that matched best and the excerpt lines
  (copies of the chat's own words; replies from before 2026-11-24 hold bare ids and jump straight there).
  "Show in chat" highlights the whole exchange, scrolled to the part that matched. **"↓ Latest"** shows once
  the view is a screen above the newest message. **Chats opened ~2,800 px above the bottom** (250 messages,
  headless Chromium at phone width, main too): the page scrolled down when the messages rendered and the
  web font's re-wrap grew it afterwards with no scroll event; a ResizeObserver on the thread keeps the view
  at the bottom while it was there. Mutation-checked (63 sabotages across look-back, the lines and these
  fixes, all caught); checked in a headless browser at phone width, light and dark.
- **A folded chat sends the user's own earlier words, word for word, beside the summary** (`server/earlier-words.ts`,
  2026-12-04; owner's call after a fold confused who was who). In chat 80 (owner-named, its words stay out of this
  repo) the fold cut right after the message naming a relative, so the next verbatim messages' "she" pointed at
  nobody in view and the summary's Latest said only "family members"; two replies later the model gave the user
  the relative's home. A replay of that turn didn't repeat it (0/20, no memories in the replay), so that slip was
  a bad draw, but the counts made the case anyway (owner-approved, lengths only, 2026-12-04): **the user's side is
  16% of all stored text** (78k of 486k tokens over 77 chats; median message 63 characters, 99% under 907), and
  in the 18 folded chats it's 10-25% of what a fold summarized (median 1.5k tokens of their words, p90 3.5k, two
  over 4k: chats 71 and 8). So: every user message up to the summary's marker (not `[no extraction]`, as the
  summary skips them), with its `sentAt` stamp, oldest first, the newest kept up to the cap with no gaps, a note of
  how many were left out, a message over 1,000 characters cut to its start (99% are shorter), in the system prompt
  right after the summary (it changes only when a fold moves the marker, so the cache holds between folds). Paid
  **on top of** the budget: `assemble` gives `fitHistory` its size back, so folding still starts at 8k and the
  history kept is the same as without it (tested). Owner's choice of how to pay: raise the budget rather than fold
  sooner. Built from stored messages each turn, so every chat that folded before this got its words back on its
  next message, with nothing stored; locked chats build it in the request. Mutation-checked (24 sabotages, all
  caught after two tests were added). **Measured: no gain on a first fold, and it didn't fix the pronoun** (synthetic
  106-message chat, ~9.8k tokens, one fold leaving 3.9k verbatim, 9 facts said only by the user in the folded part and
  never repeated by the replies; live UD model, OFF vs ON from the same code, 5 runs per question; ad hoc, scratchpad):
  the summary's topic list carried all 9 facts in 3 of 3 folds, so both arms answered 45/45. With the cut right after
  "my neighbour said she might drop by" (the block's last line) and "She always brings her famous plum cake" next in
  the history, both arms gave the cake to the sister 0/5 → 0/5, also 0/5 each with a fold that had lost the neighbour
  (where the block was the only place she appeared): the model takes the more prominent "she". No reply mentioned
  the block, the summary or the stamps. Cost: a 599-token block (658 by Ollama) added ~0.9 s to a full reread (4,972
  → 5,630 tokens, 10.7-11.2 s → 11.9-12.0 s, ~450 tokens/s; Gemma's checkpoints reread from token 0); ordinary turns
  0.2-0.6 s either way. Shipped on the owner's call ("can't really be worse"). Untested, and where it should pay if
  anywhere: chats folded many times, whose oldest topic lines the summary's 6,000-character cap has dropped. If that
  doesn't show a gain either, `HEARTH_EARLIER_WORDS_TOKENS=0` turns it off.
- **The model can be switched by an admin, for everyone** (`server/active-model.ts`,
  `model-routes.ts`; owner's call, 2026-10-11, "just for fun"). One model fits in memory, so the switch
  is server-wide, stored in `settings` (api and worker share the DB; 2 s read cache), and every model
  call resolves the name per call (`ModelName` in `ollama.ts`). Capabilities come from Ollama's
  `/api/show`: no `vision` → images refused, no `thinking` → fast, no `tools` → no web search.
  **Memory extraction pauses** on a non-default model (the small-model bench showed weaker models
  merge and invent memories), and `startModelReverter` (in whichever process extracts memories)
  returns to `HEARTH_MODEL` once Ollama has unloaded the other model **and** it's been unused 5 min;
  both conditions, because right after a switch the new model isn't loaded yet. gpt-oss can't turn
  reasoning off, so "fast" sends it `think: "low"` (`fastThink`). Other users learn of a switch from
  `X-Hearth-Model` on their next request; no push channel (an occasional poll is a TODO). Admin is
  `users.role`, granted only by `bin/hearth users role`.
- **An admin can pause every model call** (`server/model-pause.ts`, 2026-11-28; owner's request after a
  benchmark on the same machine needed hearth to stay off Ollama: a hearth message would have loaded Gemma
  beside a 28.6 GiB test model, ~48 GiB on the GPU of a 60 GB machine, and Ollama's own memory accounting
  under-counts models with a drafter, ollama/ollama#17251, so it wouldn't have refused). A `settings` row
  with an end (1 h to 8 h; never open-ended, so a forgotten pause can't leave hearth off). Three layers:
  the routes that call a model refuse with 503 before saving anything (`callsModel`, checked in `app.ts`;
  **a new route that calls a model belongs in its list**); every model function from `connectModels`
  refuses with `PausedError` (a `PreemptedError`, so background jobs write nothing and retry without a
  backoff); and the sweeps skip their passes. The api unloads hearth's models (chat, thinking, embeddings,
  word, speech; an empty generate with `keep_alive: 0`) once per pause, wherever it was started, so the
  console's `hearth model pause` frees memory too. `X-Hearth-Paused` (the end, or `0`) on every signed-in
  answer drives the banner. It can't stop pi, `local-llm` or the recall-index timer: benches still stop
  those. Mutation-checked (36 sabotages, all caught). Through the real Ollama on a scratch server with made-up
  users: a pause freed the GPU in under 5 s (17.6 → 0.1 GiB; chat, embedding, word and speech models all
  unloaded by the empty generate), refused messages saved nothing, and the next reply after Resume reloaded
  Gemma in ~9 s. In WebKit and Chromium at phone width, light and dark: the admin's dialog (Pause sits above
  the model list, which runs long on a phone), both users' banners, and a refused message staying in its box.
- **Private chats write nothing** (`server/private-chat.ts`, the `/private/:chatId` routes in
  `chat.ts`; owner's call, 2026-10-28). The browser holds the transcript and sends it whole each
  turn; the routes build the prompt with the same `assemble()` as stored chats and stream through the
  same `streamReply`, with a `ReplyTarget` whose `save` does nothing. So: no extraction, summary,
  title, image description or search index, and nothing in backups. Search stays on (owner: it is
  still an explicit choice per search); its waiting request is in memory (`PrivateSearches`, 1 h),
  never `pending_searches`. Recall still reads memories. Replies end with their connection
  (`endsWithConnection`): nothing can catch up on them. Keys are per user (`private:<user>:<id>`).
  `private-chat.test.ts` diffs every table before and after; keep that test for anything new on
  this path, and never add a log line with message text.
  **A PIN locks a private chat** (`server/private-lock.ts`, `shared/private-lock.ts`, `client/src/private-lock.ts`,
  `PrivateLock.tsx`, `users.private_pin_hash`, migration 027; owner's request and calls, 2026-11-29: reading aloud stops
  on lock, private chats only for now (may extend to the whole app), the PIN in Settings, 5 minutes idle). With a PIN
  set, a private chat with messages locks on `visibilitychange` to hidden (and `pagehide`), never on blur (a desktop
  click into another window, dev tools), or after `PRIVATE_IDLE_MS` with no pointerdown, keydown, wheel, touchstart or
  scroll. `hideNow` puts a class on `<html>` inside the event (the CSS hides `#root`) before React draws the lock,
  because an iPhone snapshots the app switcher as the page goes. The transcript stays mounted, hidden: it lives only in
  `ConversationView`'s state, so unmounting would end the chat. The lock is a modal `<dialog>` portalled to `<body>`,
  outside `#root`, Escape refused; a dialog open in the app is closed first. The server checks the PIN (scrypt, like
  the password; only `privateLock` ever goes back, in the settings); unlock tries count per user (`unlock:<id>`, 5 in 15
  minutes, then 429 for 15), a wrong one answers 200 with `triesLeft` (a 401 would sign the page out), and the page
  ends the chat at 0 (or on a 429 or 401): losing it is the worst a stranger with the phone can do. Setting, changing or
  removing the PIN needs the account password, counted apart (`password:<id>`): otherwise whoever holds the unlocked
  phone sets a PIN of their own in another tab and uses it on the locked one. Counts are in memory, like the login
  throttle. Mutation-checked (27 route and watcher sabotages, then 7 in the page through the browser check, all
  caught). In WebKit and Chromium at phone width, light and dark, with the reply and speech stubbed: the hide within the
  event, the reply out of sight, still locked when shown again and on Escape, a wrong PIN counted, the PIN and the
  password unlocking, reading aloud stopped, 5 minutes idle (fake clock) locking and a key or scroll putting it off,
  five wrong tries ending the chat, and no lock once it's off. **Not checked on a real iPhone:** whether the app
  switcher's snapshot lands before the event (the owner's phone is the check).
- **Locked chats: a private chat that's saved, sealed, for any device** (`server/locked-chats.ts`, `locked-crypto.ts`,
  `client/src/LockedUnlock.tsx`, tables `locked_chats`/`locked_keys`, migration 028; owner's request and calls,
  2026-11-30: start one from New chat ▾ or keep a private chat as one; never read by workers, never searched, the CLI
  can't read them; listed only when "locked" is typed in Search chats (an install's own word since v0.21.0:
`HEARTH_LOCKED_CHATS_WORD`, the chart's `lockedChats.searchWord`, `shared/locked-word.ts`, on `/me` as `lockedWord`; owner's
request, 2026-12-31; the in-app release notes must never name it), which leaving for a new or private chat, Memories or the lock
  screen's Leave clears (owner's report, 2026-12-04: the list stayed beside a normal chat; checked in a headless browser,
  14 checks at phone and desktop width, 10 failing on the old page); never turned back into a normal chat; a PIN
  must be set first, else Settings; forgetting both the PIN and the password loses them). **The whole chat is one
  AES-256-GCM ciphertext** (title, messages, summary, folds, the model's notes) with additional data tying it to its
  user and chat, under a random 256-bit key per user stored only wrapped: under the PIN and under the password, each
  scrypt-stretched (N=2^15, ~75 ms) then HKDF-mixed with `HEARTH_LOCKED_CHATS_SECRET` (32+ characters, never in the
  database; the chart gives it to the api only). Why the server secret: the PIN's hash is in the database, and a 4-8
  digit PIN alone is guessable offline in minutes to a day; with the secret, a copy of the database or a backup opens
  nothing. With both, a short PIN still falls: it guards copies and accidents, not a determined admin (said in the
  README). **The key lives in plain form only in the page and in a request**: `POST /locked/unlock` (in
  `private-lock.ts`, counted with the private lock's tries, `unlock:<id>`) hands it over; the page keeps it in React
  state, sends it in every locked route's body (never a URL or header), and drops it, with the transcript, when the page
  is hidden or idle (`watchForLock`; in a locked chat the page leaves for a new chat with "locked" out of Search chats,
  `leaveLockedChat`, as it does for any locked chat open without the key: Back, a refresh, a refused key; owner's call,
  2026-12-30, it was a lock screen in the chat's place), and as soon as they leave the locked chats (no
  locked chat open and "locked" not in Search chats; owner's report, 2026-12-04: after New chat, "locked" showed the
  titles again and opened a chat with its transcript, no PIN). That effect runs only when being among them changes,
  never when the key arrives, or keeping a private chat as a locked one (key first, chat after) would ask twice.
  Checked in headless Chromium, 23 checks at 390 and 1200 px with a real reply for the keep; the old page fails the
  leak checks, and adding the key to the effect's dependencies fails the keep; `keyFor` checks it against a sealed `key_check`.
  **A separate table, not a flag on conversations**: `[no extraction]` needed a guard in six readers; here nothing
  that reads `conversations`/`messages` can reach them, and the worker never has the key. Turns run like a private
  chat's (`lockedPrompt` → `assemble`; images on their own turn, never described; the search card in `PrivateSearches`;
  memories read, and since v0.21.0 learned into locked memories, below) from the sealed history, saved through `LockedStore.update` (read, change, seal, write,
  synchronous). **Summaries: the api folds a locked chat right after a reply while it still has the key**
  (`createLockedSummarizer`, one at a time, a zeroed copy of the key, given up after `LOCKED_SUMMARY_WAIT_MS` = 10
  minutes waiting; `summarize.ts` split into `planFold`/`foldIn` for it): a fold is due at half the budget and trimming
  starts at all of it, so a missed one waits for a later reply harmlessly. No look-back yet (its index would have to be
  sealed too; it's also what cross-chat recall between locked chats would need, the owner's open question). The PIN:
  setting or changing it re-wraps the key under both (`setPin`; a password an admin reset no longer opens the key, so
  the change then needs `currentPin`, 409 `needsCurrentPin`; with no locked chats a new key is made); turning it off is
  refused (409 with the count) unless `deleteLockedChats`; a PIN set before this release has no key (status `setup`:
  New locked chat sends them to Settings to set it once more). **Checked:** 21 route and crypto tests (nothing said in a
  chat appears anywhere in the database; every other table unchanged by a turn; wrong, missing and other users' keys
  refused; a body moved to another row won't open); 28 server sabotages all caught (after the fold test learned to
  check the prompt, and the user id is bound twice, in the key derivation and the AAD, so only removing both fails);
  in WebKit and Chromium at phone width, light and dark, a scratch server with the real model and made-up users, 54
  checks (Settings first, the PIN asked, a reply and its title, "locked" listing it, hidden within the event and the
  transcript gone, a second device without titles until unlocked, a turn there seen after the first device reloads, a
  private chat kept, PIN off refused), with the database file holding none of the chats' words; 3 page sabotages
  through that check, all caught. **Not checked on a real iPhone.**
  **Renaming** (2026-12-02, owner's request: there was no way to): ✎ in the locked list, only while the page holds the
  key (the box starts from the title, which shows only then), is `RenameChat` with `lockedKey`; `POST
  /locked/:id/title` and `/locked/:id/title-suggestion` (in `callsModel`'s list; Suggest shares `suggestion()` with
  stored chats and reads `lockedTitleLines`). Nothing retitles a locked chat, so there's no `auto`: a title they give
  stays theirs, including one given to an empty chat (the first message keeps it, `now.title ??`). The box closes when
  the key goes. Checked: 5 route tests, 13 sabotages all caught; Chromium at phone width, light and dark, a scratch
  server with the real model and a made-up user, 27 checks (Suggest ~0.8 s, the header following a rename of the open
  chat, hiding the page closing the box, the database holding none of the titles). WebKit not checked (no
  playwright-core on the machine matches its installed build).
- **Locked memories: a locked chat learns, into a sealed store of its own** (`server/locked-memories.ts`, table
  `locked_memories`, migration 030, `client/src/LockedMemoriesView.tsx`; owner's request and calls, 2026-12-31: nuggets
  from locked chats were lost to the next locked chat; include facts about the assistant, "mirrors the system we use for
  normal chats"; locked memories stay locked for now, never moved to normal ones). One AES-256-GCM blob per user under the
  locked chats' key (AAD `hearth-locked-memories:v1:<user>`), vectors (raw and recall-prompted, base64 float32) sealed
  inside it. **Extraction in the api, never the worker**: after each locked reply `createLockedMemoryReader` holds a copy of
  the key for `LOCKED_MEMORY_QUIET_MS` (2 min) of quiet, each reply starting the wait over and dropping the older copy; 12
  unread messages read at once; a pause, a reply in progress or a non-default model puts it off, up to
  `LOCKED_MEMORY_HOLD_MS` (10 min) from the latest reply, then it's dropped for a later reply; preempted, it waits again;
  the copy is zeroed in every case; logs say counts only. `extractLocked` reuses extraction's model steps unchanged
  (`decideMemories`, split out of `extractMemories` with `transcriptOf`, so the stored-chat path writes exactly as before):
  lasting, temporary, stated, the near-duplicate judge (against normal and locked memories) and the persona pass; no
  display-name learning. The extractor is shown up to 40 locked memories then normal ones (`memoriesToShow`, the rest of
  80), renumbered 1..N; `updatable` lets it rewrite only locked ones, and an update aimed at a normal memory becomes a
  locked addition, so **a locked chat never changes a normal memory** (tested). Read through `memoryThrough` in the sealed
  chat body, written in the same transaction as the memories and only if unchanged. **In pieces, oldest first** (v0.21.1,
  owner's call: a chat from before this would otherwise give only its newest ~4,500 tokens and mark the rest read):
  each piece what extraction reads at once (`TRANSCRIPT_BUDGET_TOKENS`), marked read once written, up to
  `LOCKED_MEMORY_PIECES` (10) a read; a newer reply, a pause or a preemption stops it between pieces (4 tests, 6
  sabotages caught). `[no extraction]` now works in
  locked chats (`no_extraction` on the sealed message and its reply). Recall: `memoryContext(..., locked)` ranks them with
  the normal facts on the same query vector (embedding any without one), marked `locked: true` (their ids are their own:
  a riding normal memory with the same id doesn't hide one, tested), a locked "for now" one recalled as "(until X)" and
  not riding on every reply; a locked reply keeps them as `remembered_locked`, read back with their current words, 🔐 on
  the "Remembered" line. The page: **Locked memories** in the locked chats' list while unlocked, `#/locked/memories`
  (`lockedChat === 'memories'`), not a Memories tab, because opening the Memories page leaves the locked chats and drops
  the key; list, edit (re-embedded) and forget through `POST /locked-memories[/:id[/forget]]` with the key. PIN off is
  refused while they exist (409 `lockedMemories: true`, even with 0 chats) and deletes them with the chats; `setPin`'s
  `needs-current-pin` counts them. **Checked:** 21 tests in `locked-memories.test.ts` (nothing readable in any table, no
  normal memory or name changed, the mark, no-extraction, mapping, preemption writing nothing, cross-user keys, the
  reader's timers, recall, routes, PIN off); 26 sabotages all caught (after two tests were tightened: a locked id equal
  to its shown number, a riding normal memory sharing a locked id). Chrome at 1200 px light and 390 px dark against a
  scratch server with a made-up user and seeded memories, the word set to "Vault", no model: 30 checks ("locked" no
  longer lists them, the entry only once unlocked, both groups, edit and forget, the database holding none of the words,
  Settings and the chat's note naming the word, the Remembered line, the view gone on a reload and when hidden).
  **Not measured:** extraction on the live model from locked chats (the steps are the ones measured on stored chats, on
  the UD build; the live model is the heretic build), and anything on a real iPhone.
- **`[no extraction]` keeps one message and its reply out of everything learned from a chat**
  (`shared/no-extraction.ts`, `messages.no_extraction`, migration 015; owner's request, 2026-11-18:
  something shared that shouldn't be auto-saved as a memory, sensitive or not). The marker is parsed on
  the server and dropped before saving and before the model sees it. The reply inherits the flag from
  the message it answers (`isNoExtraction`), so a retry or a reply resumed after a search card keeps it.
  Skipped by: both extraction passes (the chat is still marked read past them), the summary (folded out
  but never written in; a fold of only flagged messages calls no model), first titles (a chat opening
  with one is titled from its next message) and retitling, and search. **Search has two guards**: the
  FTS triggers skip flagged rows, and the search join drops them too, because a `rebuild` of the
  external-content index would index them again. The delete trigger must stay guarded: an FTS5
  'delete' for a row that was never indexed corrupts the index (the test runs `integrity-check`).
  Still stored, backed up and shown in the chat; a private chat is the never-stored option. Every guard
  was mutation-checked (17 sabotages, all caught); verified end to end on made-up messages with the real
  model: extraction read only the 2 unflagged messages.
- **Personality: the pre-10-28 prompt, minus feeling-narration** (2026-10-30, after two days of caps
  that went wrong; don't repeat them). Replies ending with a question climbed from 27% (before
  2026-10-10) to 44-48% after the warmer personality and **80%** in the first full week on the UD build,
  with long replies deep in a real job vent (~1,250 characters to one-line messages; live weekly numbers:
  `bin/hearth chats stats`, run in the cluster). Fixed 2026-10-28 with blunt global rules: "don't end
  replies with a question by habit… often the best ending is simply your last thought", "match their
  length", and a reminder on every newest message ("A short message gets a short reply, a few
  sentences"). Probes hit every target (question endings 69% → 11%, casual replies halved, explanations
  kept) and **the owner found hearth cold, "like I'm interrupting their work"**: in the owner's real chat every
  reply was ~3 sentences whatever they wrote (the reminder became a template), asked nothing (0 of 13),
  and narrated their feelings ("uniquely aggravating", "it must be a massive relief") instead of joining
  in. A softened version the next night ("warm, not brisk") didn't change that.
  **Measure tone on a replayed chat, and let the owner judge blind samples** (2026-10-30, the owner's
  chat 53, a home-network fix, 13 replies regenerated x2-3 per prompt; private, ad hoc in scratchpad).
  Blind, the owner picked the old prompt's reply both times. The "massive win / a specific kind of
  frustration" voice is Gemma's own and appears under every prompt; the old prompt felt better because
  it buried it in engagement (guessing causes, playing along with a joke, a question about 1 in 4 in a
  running chat), which the caps stripped out. A varied-length reminder (v4: "a line or two for a quick
  remark… more for real news or a topic") was too brisk on casual turns and cut explanations ~25%.
  Shipped (v5): the old prompt plus "Don't narrate their feelings back to them… join in with what you
  know or think instead. Never claim experiences or habits you don't have." and "Don't end every reply
  with a question, and never ask more than one."; no per-message reminder. On chat 53: median 363
  characters (old 402, the caps 319), question endings 31% (old 23%, the caps 0%), feeling-narration
  31% of replies (old 51%, the caps 54%). On one-message openers questions are still ~69% (old 66%): the
  question line has little effect there, so the live 80% was probably openers and short chats. If that
  needs fixing, target openers with a narrow change and replay a chat before shipping (a synthetic one:
  see Testing practice). A rewrite
  that asked for warmth outright ("be good company… sound glad they're here") overshot to 81%
  questions, longer than the old prompt, and invented experience ("I've learned the hard way").
- **Personality v6: someone who likes them, and missed them after time apart** (2026-11-17; owner:
  "genuinely interested in the person… show signs that they missed the other person… still a bit
  dry/flat"; chat 66 had sent him off to rest mid-chat). On top of v5: the opening frames a relationship
  ("you've been talking with this person for a while and you like them"), reactions in its own words,
  "they decide when the conversation ends", and "your feelings about them… are real enough to share"
  (with "never invent a past" kept). Replayed 29 real turns x3 from the live history (scratchpad, ad hoc):
  base vs A vs B on the mini PC's build, A vs A2 on the Mac's MLX build of the same model. "Missed you" after a
  day or more away: base 11%, about 50% as a system-prompt rule alone, **83% (15/18)** once the pause note
  itself asks for it (`pauseNote`, a day or more; under a day it doesn't). Send-offs when he's in bed but
  still chatting: base 8/9, A 5/9; a goodnight still gets a goodnight 6/6. Blind, the owner found A and B
  (A plus open affection) both better than base and couldn't pick between them; B pushed sleep and sent him
  off more, so A's wording shipped with A2's reunion line. The chat 66 send-off didn't reproduce in three
  base replays (one bad draw). **Known leftover:** after a gap, ~35% of replies ask two questions (base 7%)
  despite "one question at most".
  **Keep talking while they keep writing** (2026-11-18): the owner's private chat that night still closed
  every turn once he said "sleep isn't too far off" ("I'll stop talking so you can try to get some actual
  rest", "don't let me keep you"), even after "So eager to get rid of me". The rule only covered "unless
  they tell you they're going", and the model took bed coming soon as going. Rebuilt from his paste and
  replayed (4 turns x5): send-offs 9/20 → **3/20** with "As long as they keep writing, keep talking…
  being tired, the late hour or bed coming soon isn't goodbye. When they do sign off, say goodnight
  warmly"; a real goodnight still got one 6/6. Leftover: "I'm already in bed" still gets "Sleep well" (6/9
  on the older bedtime turns, 7/9 before).
  **Plans coming up: a note on the newest message, not a rule** (`server/coming-up.ts`, 2026-11-26; owner:
  it sends him off when he mentions something coming up, even half an hour away). Made-up chats sent whole
  through a scratch server's private-chat route, so only the last reply varies (live UD model, fast, 10 runs
  per cell; ad hoc, scratchpad). **The wording decides it, not the time or the chat's length**: "I've got
  about half an hour" and "we're heading to dinner in half an hour" got 0 send-offs in 100 (short chats, a
  41-message one of ~6.5k tokens, and that one with an earlier send-off left in), while "I have to start
  getting ready for dinner in about 30 minutes" got 5/10 and "I'll need to head out in a bit" 7/10 on the
  long chat ("I'll let you get your things sorted… I'll be here whenever you're back"); seated with a show
  10 minutes away, about 1 in 4 (15/60). Rules in the system prompt didn't help, and naming the situation
  made it worse: on the two half-hour messages "something they have later (dinner, a show, a call) isn't
  goodbye" 11/20, that plus "never say 'I'll let you go' or 'I'll leave you to it'" 12/20, "plans tell you
  how long they can talk… leave the goodbye to them" 10/20, against 12/20 for the current line; seated, the
  same three 13/30, 6/20 and 15/30 against 5/30, 3/20 and 10/30 (it still wrote "I'll leave you to the
  spectacle" under the ban). A note on the newest message ("[Sam is still here and chatting. Whatever Sam
  has coming up, don't wrap up or say goodbye: Sam will say when they're going.]") took the half-hour
  messages to 0/20 simulated and 1/20 through the built code; real goodbyes still got one, 30/30 simulated
  and 10/10 built ("gotta go, the show's starting" trips the rules too); two messages the rules catch that
  aren't plans ("took 40 minutes before the line moved", "read for an hour before dinner") got ordinary
  replies 20/20. Adding "if they're saying goodbye now, say goodbye warmly" to the note kept goodbyes but
  let "head out in a bit" back to 6/10, so don't. **Leftover:** the seated case barely moves (3/10 built,
  5/30 simulated). Keyword rules, like Think: Auto: time left ("in about 30 minutes", "half an hour to go",
  "I've got an hour", "in a bit"), a clock time unless the message is about the past, getting ready or
  leaving ("head out", "have to go", "bed soon", "not far off"). Mutation-checked (27 sabotages, all caught).
- **The time of day rides on a chat's first message and the first after a break** (`timeNote` in
  `pause.ts`, server `TZ`): with only the date, chat 66's 8:34 PM opener got "I hope your Tuesday is off to
  a decent start", and base replays said "Good morning".
  **Every user message starts with its send time** (`sentAt` in `pause.ts`, applied in `buildPrompt`; 2026-11-28,
  owner's request after chat 74): `[5:15 PM]`, the weekday on a chat's first message and when the day changes.
  The notes ride on one turn only, so a question about the time 25 s after a break note had no clock and went
  by a time mentioned earlier, ten hours off. Stamps are worked out from `created_at` across the whole chat
  (folding never changes one), so everything before the newest message reads the same next turn and the cache
  holds; only user messages, so the model has no stamps of its own. Probe on made-up chats seeded at chosen times
  (scratch servers, main vs branch, live UD model, TZ=UTC at ~10:30 PM, 8 runs per case; ad hoc, scratchpad):
  "what time do you think it is?" after a morning time was mentioned: 0/8 → **8/8** (main guessed the afternoon,
  twice "1:43 PM where I am"); dough set to rise for three hours two hours earlier, "how much longer?": 0/8 →
  **8/8** (main said nearly three hours). The worry that a clock on every turn invites "it's late, get some rest"
  didn't show: three late-night casual chats x8, two turns each, 0/48 send-offs either way (one "the rest of the
  night" in passing); replies a bit shorter (median 154 vs 193 characters), question endings 21 vs 24 of 48; the
  next reply's first word 0.63 s vs 0.59 s median. **2/64 replies began with a copied stamp** ("[10:30 PM] It is
  10:30 PM.") despite "don't write one in your own replies", so `plainSymbols` takes one off the start of a reply
  (on save and on render), and private chats clean the replies the browser sends back. Leftover: 1/8 said "if I'm
  reading your timestamps correctly". **Private chats send their times** (the page has kept `created_at` per
  message for the divider; it used to strip it): `privateTimes` accepts them all or none (a time missing, out of
  order or 5+ minutes ahead of the server), and they now get the stamps and the break note stored chats get.
  Mutation-checked (19 sabotages, all caught after an image test gained a stamp check).
- **The model keeps private notes per chat with a `save_notes` tool** (`server/chat-notes.ts`, table
  `chat_notes`, 2026-11-17). From chat 63, a serialized mystery that wandered: one new named character per
  chapter, ~12 threads never closed, the premise swapped twice, and no culprit, because nothing could hold
  a plan the reader mustn't see (and the summary had folded chapters 1-5 away). Replayed its brief for 8
  chapters x2 per setup on the mini PC and the Mac (ad hoc, scratchpad): with no tool, or the tool offered but
  not asked for, stories wandered the same (3-5 characters added as they went, the premise redefined 2-4
  times, no culprit by chapter 8); offered alone the model saved nothing in 4 runs on the mini PC. With the brief
  asking it to plan in its notes, it saved a plan before chapter 1 (culprit, five characters, a clue per
  chapter) and kept to it in all 4 runs: no character outside the plan, the planned clues in their
  planned chapters. So the tool is offered whenever the model can call tools (no setting: notes never
  leave the machine, unlike search) and the README tells users to ask for a plan. **Owner's call: never
  visible in the app** ("don't want the temptation to peek"): no route or header carries them (the leak
  test checks bodies and headers; a header leak got past its first version), only `bin/hearth chats
  notes`. Notes ride on the newest message (an update never moves the cached prompt start); the
  instructions sit in the system prompt whenever the tool is offered. A save doesn't end the reply: the
  model gets "Saved." and carries on, at most 2 more rounds. Private chats keep notes in memory only.
  Cap 3,000 characters: a 10-chapter plan hit the probe's 2,000 and was cut. Not yet measured: whether a
  plan survives a long chat's folding (it should, as it isn't in the history), and unprompted use for
  quizzes and games. **The chat shows that notes were saved, never what** (owner's request, same night):
  a `notes` stream event with no payload, `messages.notes_saved` (migration 013) for the "Updated its
  private notes" line after a reload, and "Writing notes…" before the first word. A reply resumed after a
  search card works the flag out from its prompt (`savedInTurn`). Through the real server the story brief
  saved 16/17 times (10/10 fast, 6/6 thinking, 0/1 in the browser check); the miss told the user "I've
  already mapped out the entire mystery in my notes" with nothing saved. The line is the tell; a "never
  say you saved unless you called save_notes" instruction is untested (needs ~50 runs an arm at 1 in 17).
  **"Notes" means only the tool** (same night): recalled memories were headed "[Notes from your memory…]"
  and the memory section said "notes from your memory", so asked when it would use save_notes the model
  described memory extraction ("a specific way you like your coffee… I'll stash that away"), 10/10 on a
  copy of the owner's memories. Memories now read "[From your memory of Steve…]" / "things you remember",
  and the tool's description and instructions say it isn't for facts about the person: 0/10 described it
  that way, 10/10 named plans, stories, games or checklists; personal news saved nothing either way (0/5),
  and the story brief still saved its plan (5/5).
- **Each user shapes their own assistant: a persona plus memories about it** (`server/persona.ts`,
  `memories.subject`, 2026-11-18; owner's request: name the bot, give it a backstory, "extract that info
  and view/edit like our own memories"). Not a raw system-prompt editor: `prompts/system.md` holds the
  measured behaviour and stays fixed (shown read-only on the page); the user's name and description join
  it as a "Who you are" section, with "always" memories about the assistant, and other facts about it are
  recalled per message beside the user's (`SELF_RECALL_TOP`, 3). The name is per user everywhere the
  assistant is named (prompt, summaries, extraction), falling back to `HEARTH_ASSISTANT_NAME`.
  **Persona extraction is its own pass** after the user's (`selfFacts`, then `establishedByUser` per fact;
  a failed check drops the fact, the reverse of user memories), so the measured user extraction is
  untouched, and the user's pass never sees or updates memories about the assistant. Probe on the live
  UD model (ad hoc, scratchpad; 7 synthetic chats + 4 real windows from the live history, x2-6): what the
  user set was kept every time (a name and a hometown, how they picture it, a title, an explicitly
  accepted standing role; chat 61's photo-description of "how I imagine you" 3/3), and ordinary real chats
  added nothing (53, 57) or the role the owner really gave it (66: "writes a French mystery story for
  Steve"). **Lesson:** "said, asked for or agreed to" let a polite reaction count as agreement: the
  assistant's invented "fishing village in Brittany" followed by "That sounds lovely" was kept 2/3;
  requiring an explicit confirmation ("a polite reaction… is not agreeing to it", in both prompts) took it
  to 0/6 with every kept fact still kept. Duplicates are dropped at cosine ≥ 0.85 without a judge.
- **Retitling asks "does it still fit?" first, then writes a title** (`server/retitle.ts`, 2026-10-28,
  owner's request: a first title from an unrelated opener stuck for good). Probe on the live UD model
  (ad hoc, scratchpad): 5 synthetic chats that stayed on topic, 5 that drifted (a cron question that
  became a job vent, "hi" that became a garden bed), and the 9 dev-copy chats with 4+ messages, x3-5.
  Three single-call wordings failed: the last 12 messages plus the summary renamed a 192-message
  French-music chat after its last dozen messages about cars ("weigh the summary as much" didn't help);
  the user's side of the whole chat with "KEEP or a new title" reworded a fitting title ("Chicago Bears
  Schedule" → "...Performance") 3/3; adding "never reword a title that fits" kept 3 of 5 drifted chats.
  The yes/no check then a title: 25/25 kept, 25/25 retitled (5 runs), and 4 of the 9 dev chats renamed,
  each of which really had wandered ("Memory Test Regarding Chris" → "AI Capabilities and Memories").
  Only the user's messages go in: replies are long and repeat the topic. Existing chats start at
  `title_checked_through_message_id = 0` (migration 011), so each is checked once after the deploy.
  **That first live pass renamed 16 of ~40 chats, and 9 got worse**: chats with two real subjects
  became "A and B" grab-bags ("Guide to Belgian Ales" → "Beer, Cocktails, and AI Development"; the
  old titles are in the 2026-10-28 03:15 backup). Fix (same day): the check asks whether the title names
  *one of the chat's main subjects* and says no only for a passing start (a greeting, a one-off
  question); the title names one subject, no "and"; and `sameSubject` keeps the old title when the new
  one shares a real word with it (the check still said no for "Belgian Ales" and the model still wrote
  "French Music and Cars"). Re-probed x5 with 4 two-subject chats modelled on the bad renames and 4
  opener-only ones modelled on the good ones: on-topic 25/25 kept, two-subject 20/20 kept, opener-only
  20/20 renamed, full drifts 22/25 (a cron question that became a job vent stayed "Cron Job Setup"
  3/5: the safe way to be wrong). Next real signal: the renames after the next live pass.
  **Suggest in the rename box** (2026-11-19, owner's request: a manual rename was a one-way door, and the
  cautious check rarely changes a title that's merely all right). ✎ opens an inline box (no more
  `window.prompt`); Suggest calls `writeTitle`, the retitler's title prompt without the fit check, and
  saves nothing. Kept unedited, the PATCH carries `auto: true`: `title_is_auto` back to 1 and checked
  through the newest message, so the retitler waits for 4 more; typed or edited, the title stays the
  user's. At the background temperature (0.2) a second press gave the same title, so the box sends the
  current title and everything it has shown (`avoid`, newest 5) and the model is told to write a
  different one; a repeat anyway is refused (502, "try again"). Real model, two synthetic chats, 4
  presses x3: 24/24 different from every title before them, ~0.8 s each (word swaps: "Raised Garden Bed
  Construction" → "Garden Bed Planning" → "...Materials"). Background priority, like the word popup: a
  reply preempts it (503). Mutation-checked, 31 sabotages, all caught.
- **The assistant's name is a setting, not a prompt copy** (`HEARTH_ASSISTANT_NAME`, default
  `hearth`; 2026-11-05, owner's request). It fills `{{name}}` in the prompt (`server/system-prompt.ts`)
  and is passed to the summarizer and extraction, whose transcripts and instructions name the
  assistant: a summary saying "hearth explained…" to a model told it is Gemma would mix the two. The
  app keeps the name hearth (UI, "hearth's display", "hearth records when each memory was learned").
  Overriding the whole prompt (`systemPrompt` in the chart) just to rename would freeze a copy that
  stops following the tuned prompt; keep that for a really different persona. **Since 2026-11-18 each
  user can override the name** (persona.ts, below): the setting is the default for users who haven't.
  The UI uses that name where the assistant itself acts (chat box, search card, Think: Auto help, the
  private-chat note; `assistantName` on `/me` and `/login`) and keeps "hearth" for background work.
- **Reading aloud streams, in the user's voices** (`server/speech.ts`, `shared/speech.ts`, `client/src/speech.ts`;
  owner's request, 2026-11-19: a speaker under replies, Hear in the word popup, any of the model's voices). Ollama's `/v1/audio/speech` streams the WAV as it's made: first bytes in
  ~0.25 s, then ~2.15x real time (measured on the mini PC; its length fields are 0xFFFFFFFF placeholders). So the
  server passes the bytes straight through (gateway and api, `releaseWhenDone` holds the slot until the
  last byte) and the browser decodes and schedules them with Web Audio as they arrive; an `<audio>` element
  would wait for the whole file, and a GET URL would put reply text in access logs. Measured in a headless
  browser through a real gateway, on a synthetic chat: first sound ~0.4 s after the tap, a 20 s reply in two
  pieces with no gap (one 52 ms gap after a tiny first block until blocks went out as they came whenever
  under 0.3 s was queued), replay instant from the page's memory with no request, and the audio the page
  played transcribed back to the reply word for word (code and emoji left out). **A press is a reply** for
  the scheduler (`scheduler.speech`, `X-Hearth-Priority: reply`): someone is waiting, and a background
  priority could leave them behind a 20 s extraction. Pieces of ≤300 characters (`speechParts`), the next
  asked for when the last finishes arriving, so one slot at a time. **A voice per language** (same day):
  shipped with one voice, `female-french`, and the owner heard English replies come out British, in hearth
  and in `ollama run lfm3-omni --voice female-french`. The model has no speakers, only a language and a
  gender: its TTS chat template (`/api/show`, `tokenizer.chat_template.tts`) turns `female-french` into
  "Perform TTS in French using a female voice", and given English text that prompt sounds British. So each
  sentence is read in the voice for its language (`speechLanguage`: French-only words, accented words and
  elisions against English-only words; a tie takes the sentence before), neighbours of one language packed
  together, never two languages in one request. Defaults `female-american-english`
  and `female-french` (owner's choice). Through the real model in a browser: each piece went to its
  language's voice, first sound ~0.26 s, no gap at the switches. **Routing by a sentence's frame, and
  quoted French in the French voice** (2026-11-28; owner heard British English twice): Hear in the popup was
  hard-wired to the French voice, so a selected English sentence came out British; it now reads the
  selection in its own language and falls back to French only when it can't tell (`fallback: 'french'`, a
  lone word stays French). Replies: an English sentence naming French terms ("The passé composé uses avoir
  or être…") counted as French and went to the French voice; now elisions and French-only little words
  count 1 each, accented words and grammar verbs (`FRENCH_TERMS`) ½, and a few explanation words joined
  the English list, so the frame decides. In an English sentence, « … » (always), and “ … ” / "…" that read
  as French, are cut out to the French voice (`splitQuotedFrench`, judged on the frame without them); an
  emphasised French phrase of 2+ words becomes « … » in `speechText` (a lone word stays: a request per word
  is choppy); each side of ": " is judged on its own. Cost, measured through lfm3-omni: every piece carries
  its own silence (English ~0.26 s before, ~0.2 s after; French less), so each quote adds a ~0.3-0.4 s
  pause either side. **A speaker per paragraph** (owner's request, same day): replies with 2+ top-level
  blocks get a small one at the end of each block's last line (`shared/speak-blocks.ts`, a rehype plugin in
  `Markdown.tsx`; a list is one block, a heading reads with the next block, code/tables/rules get none); ids
  `reply-<id>-p<n>`, one player at a time. Checked in WebKit and Chromium at phone width with the speech API
  stubbed in the page (every request's text and voice recorded): each paragraph and the whole reply routed as
  above, and the owner's sentence through Hear went to the English voice. Mutation-checked (24 sabotages, all
  caught after one test was added). Nothing stored but `users.english_voice` and
  `french_voice` (migration 017; 016's `users.voice` moved to the language it names and is left unread); the text never goes in a log (a test spies on `console.error`). Hidden when the model
  can't speak (`/api/show` lists no voices; asked once per 10 min, a failure retried after 30 s). iOS:
  Web Audio starts inside the tap with a silent buffer, and `navigator.audioSession.type = 'playback'` so
  the ringer switch doesn't mute it. Every guard was mutation-checked (32
  sabotages, then 24 for the voice per language, all caught).
  **An output that isn't running is replaced, not resumed** (2026-11-28; owner, on an iPhone: one reply
  played, then after leaving Safari and coming back the next tap showed Stop and never made a sound).
  The api had served every piece (Pocket TTS 200s), so the audio reached the page, and the page had kept
  one `AudioContext` for its whole life. Safari interrupts it in the background, and `resume()`
  afterwards can leave it stuck with its clock stopped. Blocks are scheduled on that clock and the end is
  its `onended`, so the button stays on Stop forever. Now `audioOut` closes one that isn't `running` and
  starts a new one inside the tap, which iOS allows. `watchClock` covers an output that says it's running
  but has a frozen clock: audio queued, page showing, clock still for `STALLED_MS` (3 s), then it stops,
  drops the output and says "The audio didn't start. Tap the speaker again." A hidden page never trips it
  (iOS may hold the clock while locked), and neither does audio still arriving.
  - **Tests:** `server/speech-player.test.ts` drives the real player against a fake Web Audio (fake
    timers; 10 sabotages, all caught).
  - **Browser check:** in WebKit and Chromium (muted, silent stubbed audio), a suspended output whose
    `resume()` does nothing played nothing on main (Stop after 15 s), and the fix played the full 4 s on
    a fresh output. Normal reads were unchanged at 3.95-4.06 s.
  - **Not tested on a real iPhone:** the owner's phone is the real check.
- **Settings, Pocket TTS and a speed for reading aloud** (2026-11-28; owner: the LFM3-Omni American voice is
  "too much like reading a book", so try Pocket TTS on live messages; a settings page for everyone with admin
  controls inside; a speed knob 0.5×-1.5×, then one per language, as he wants English at 1-1.25× and French
  at 0.75×; a debug switch for times on every message). **Settings** is a
  dialog behind a gear at the far right of the title bar, after the context meter and the app's reload, so it
  never moves as the meter comes and goes (`client/src/SettingsDialog.tsx`; it started left of the meter): Reading aloud (voices,
  moved off the Memories page, and the speed) for everyone; Debug (show times, `users.show_times`) and For
  everyone (pause and model switch, `ModelControls`, which was the model dialog) for admins. The sidebar's model
  line is plain text for everyone (owner's call: its admin-only Change was a second way in, fiddly on a phone).
   Per-user, not admin: the engine is chosen through the voice, per language, so
  Eve in English can sit beside LFM3-Omni's French, which the owner understands better than Pocket TTS's
  (`tts-alternatives` look, same day). **Pocket TTS** (`server/pocket-tts.ts`): voice ids `pocket:<name>`
  beside the speech model's; one `pocket-tts serve` per language (HEARTH_POCKET_TTS_ENGLISH_URL, _FRENCH_URL);
  no scheduler slot (CPU), one request at a time per server held to its last byte (`releaseWhenDone`); the
  client sends each piece's language, as the same voice can sit under either language's model. Every
  catalog voice exists in every language model (`languages/<l>/embeddings/<voice>.safetensors` in
  `kyutai/pocket-tts-without-voice-cloning`), so the image's prefetch loads each voice through each model:
  loading them through the English model only left the French server failing at start offline. Image
  (`deploy/pocket-tts/`, CI builds it beside hearth's, same tag): python:3.12-slim, PyTorch's CPU wheels
  (2.15.0) then pocket-tts 4.0.1 with tokenizers pinned to 0.23.3 (1.0 dropped `get_vocab_size`, which broke the build on 2026-12-29), weights and 22 voices baked in, `HF_HUB_OFFLINE=1`, 2.84 GB unpacked.
  Measured in Docker with no network, 4 CPUs, `OMP_NUM_THREADS=4`, 1.5 GiB: ready in ~5 s, 6.7-7× real time
  (English Eve, French Estelle and Jane), ~0.8 GiB each; through a scratch hearth, first byte 114-146 ms.
  int8 works without torchao (pocket-tts falls back). Chart: `pocketTts.enabled` (off by default), a
  Deployment + Service per language, the api's URLs set from it. **Credits are owed** because the public
  image redistributes the weights (CC BY 4.0) and the voice embeddings (most from VCTK, CC BY 4.0): they're
  in `deploy/pocket-tts/NOTICE` (copied to `/opt/NOTICE`, last in the Dockerfile so the slow layers keep
  their cache), the README's "Pocket TTS credits", and a line under the voice lists in Settings; the code's
  MIT text ships in the package. **Only CC BY 4.0 and CC0 voices**: the catalog's Cosette (Expresso) and Jean
  (EARS) are CC BY-NC, so they're left out of the list and the image (owner's call, same night: "i dont want it
  to ever taint the codebase"; `NON_COMMERCIAL_VOICES`, and a test keeps them out). Keep the NOTICE in step with the catalog in `pocket-tts.ts` and `prefetch.py`. The owner's instance
  defaults to Eve and Fantine (`HEARTH_SPEECH_VOICE_ENGLISH=pocket:eve`, `_FRENCH=pocket:fantine`, set in
  the GitOps values; the code's defaults stay LFM3-Omni's, which every install has). **Speed** (`shared/stretch.ts`): WSOLA in
  the page, on the stream (30 ms Hann frames at 50% overlap, ±8 ms alignment search), because
  `playbackRate` shifts pitch and neither engine has a speed; ~0.25-0.4 s of CPU for 5-7 s of audio in Node.
  Tested on tones and a harmonic "voice" (length, pitch within 3%, loudness within 10%, same output however
  the stream is cut). Checked in WebKit and Chromium at phone width, light and dark, against the real local
  servers and Ollama: sections by role, both engines' voices grouped, samples through Pocket TTS, choices
  kept across a reload, times shown. Mutation-checked (21 sabotages, all
  caught after two tests were tightened). Not measured: how the stretch sounds to the owner at 0.5×.
  **A speed per language** (same night): `users.english_speech_rate`, `french_speech_rate` (migration 025,
  each from 024's one `speech_rate`, now unread); `PUT /settings` takes `speechRates` (some languages) and
  still `speechRate` (both, a page from before). Checked in WebKit and Chromium with 2 s of tone stubbed in:
  English at 1.25× played 1.59-1.66 s, French at 0.75× 2.66-2.74 s, both kept across a reload.
  **A slider, heard while it plays** (same night, owner's request): any 0.05 step from 0.5 to 1.5
  (`isSpeechRate`, `toSpeechRate` stores it tidy: a slider sends 0.8500000000000001); the stretcher asks the
  pace per frame (`stretcher(() => rate)`), and the end is placed by the last frame's pace. The catch: both
  engines make audio 2-7× faster than it plays, and the player used to stretch and schedule a whole piece (up
  to ~20 s) as it arrived, so a change would only reach the next piece. Now arriving audio waits in a queue
  per piece and a pump stretches 0.1 s at a time whenever under 0.5 s is scheduled; a hidden page schedules
  all that has arrived (on `visibilitychange` too), as before, so a locked phone keeps reading. Measured in
  WebKit and Chromium on 4 s of stubbed tone: 3.98-4.07 s untouched; moved to 1.5× after 1 s, 3.19-3.21 s
  (1 s + the ~0.5 s queued + the rest at 1.5×); a replay moved to 0.5×, 6.45-6.58 s; hidden first, 4.03-4.05
  s (the change had nothing left to reach). Mutation-checked (11 sabotages, all caught after an exact test of
  where the output ends after a change). **Mute those checks**: headless browsers play through the
  machine's real speakers (`--mute-audio` for Chromium, a null PulseAudio sink for WebKit).
- **Drawing pictures: the model offers, the user draws** (`server/drawing.ts`, `shared/drawing.ts`,
  `client/src/DrawingCard.tsx`, `messages.drawing`, migration 026; 2026-11-28, owner's request). The image server
  is stable-diffusion.cpp's `sd-server` on another machine (`HEARTH_DRAWING_URL`): the owner's is a GPU laptop, an 8 GB
  RTX 4060 laptop, running Kroma turbo Q6_K (Krea 2 fine-tune) with Qwen3-VL-4B Q8_0 and the Wan 2.1 VAE.
  - **Measured** at 1024x768, 8 steps: the mini PC's 780M ~22 s a step, ~3 min a picture; the GPU laptop via `sd-cli` ~57 s (the
    first step ~21 s every run: auto-fit placing the 10.5 GB model around 8 GB of VRAM); via `sd-server`, model
    kept loaded, 60 s, then 29.6 s and 30.4 s.
  - **Owner's calls:** an approval card (like search); pictures never stored, with a Download button (gone on
    reload); admins only at first, behind a chart value (`drawing.users`, `HEARTH_DRAWING_USERS`: admins or everyone).
  - **Fast and Hi-Res: two tiers on the card, a catalog of models, and review as a hard cap** (same night, owner's
    design: "the review was the reason we restricted it to admins"; it replaced a server-wide model switch shipped
    an hour earlier). The catalog (`HEARTH_DRAWING_CATALOG`, JSON; the chart's `drawing.catalog`) lists the models;
    without one, the configured model (`HEARTH_DRAWING_RECIPE`/`_MODELS`) and hearth's own Kroma beside it. `review:
    true` (Kroma: the Krea 2 licence asks deployers to review what's drawn) makes a model admins only **in any tier,
    whatever the tier allows**, so a toggle can't open Kroma by accident, and finding a review-free hi-res model is
    enough to open Hi-Res. Tiers: Fast (default the first model, `HEARTH_DRAWING_FAST_USERS` else `_USERS`) and
    Hi-Res (default the second, admins; may be off), changed by an admin in Settings → For everyone → Drawing
    (`GET`/`PUT /drawing/tiers`, admin only), kept field by field in a `settings` row (`drawing_tiers`) so a changed
    default still shows through. `POST /drawing` takes `tier` (default the user's first) and refuses a tier the user
    can't use (403 "Hi-Res is only for admins here."); the drawing keeps its `tier` with its seed (a seed repeats a
    picture only on the same model). `/me` carries `drawTiers`; the card shows the toggle only with a choice and
    remembers the last pick per browser (`hearth.drawTier`). Availability is checked for the user's first tier's
    model, kept per model, and a check overtaken by a change doesn't record. The owner's instance: Fast = FLUX.2
    klein 4B (Apache 2.0, 4 steps, fits the 8 GB card; an edit took ~25 s on the GPU laptop) for everyone, Hi-Res =
    Kroma for admins. A tier switch costs the server a reload (45-60 s measured). Open pages keep their tiers until
    reloaded (a refused Draw says why). Not measured: klein's plain pictures (speed, and whether they're good enough).
  - **Anyone who can draw sets the seed** (same night, owner's request: an `sd-cli` run with `-s 42` gave the same
    picture every time while hearth's differed, as hearth picked a random seed per picture). The card's Seed box
    starts at 42 (`DEFAULT_SEED`; it started random until 2026-11-29, when the owner asked for 42 on every card so
    "the same, with a small change" keeps the composition), takes 0 to 2^31-1 (`isSeed`, `shared/drawing.ts`), 🎲 re-rolls, and it re-rolls after
    each picture so Draw another still varies; each picture shows its seed. `POST /drawing` refuses a malformed
    seed (400) instead of quietly replacing it; no seed still means a random one. Seed, text, size and model
    together decide the picture (the klein test gave byte-identical output through `sd-cli` and the server), **on one
    server**: on 2026-11-29 one release (`master-1154-3d0df00`) drew klein's test seed as CUDA and Vulkan on the 4060
    and Vulkan on the 780M, each byte-identical run to run, all three with the same composition and different details
    (a shirt number, the shorts, a goalpost); the 780M's was no closer to Vulkan's than to CUDA's. So a picture drawn
    again on the backup is the same scene, not the same picture.
  - **Fold or remove a picture** (same night, owner's request): a bar above it, ▾/▸ on the left folds it to one line
    ("Picture hidden · seed 42"; remembered while the page is open, `folded`), × on the right drops it from the page
    (its object URL revoked) and leaves "Removed (seed N)" with Draw it again. The caption gives the picture's time
    ("Drawn in 28.4 seconds, seed 42", from Draw to the picture, timed in the page; owner: the reply's "Answered in"
    didn't say how long the drawing took), kept with it in `drawn`, not stored. The page's picture memory (`drawn`) keeps
    each picture's seed and tier, so a card rebuilt from a record that never heard of the picture (a private chat
    stores none) still knows it was drawn. Checked in Chromium at phone width, light and dark.
  - **The flow:** `draw_picture` is handled in the reply like `save_notes`. The call shows a card (`drawing` event),
    the model gets `DRAWING_SHOWN` and carries on, and the reply is saved with the offer. Only
    `POST /drawing` (the card's Draw) reaches the image server. It records `drawn`, the description actually used
    (the user can edit it) and the seed, so Draw it again after a reload makes the same picture; `POST
    /drawing/decline` records No thanks. In later turns the reply reads as the call, the card's outcome as the
    tool's answer, then its text (`withDrawing`), so the model knows what it offered and what became of it.
    `fitHistory` drops a tool answer cut off from its call.
  - **Offered whether or not the server is up** (to users allowed to draw, on a model with tools), so the system
    prompt doesn't change when the GPU laptop comes and goes (a reread). Availability is checked when the model calls it, at
    most every 30 s, and when off the model gets `DRAWING_OFF` and says so.
  - **Private chats too** (owner's request, same night): the browser keeps each reply's `drawing` with the rest of
    the transcript and sends it back (`readDrawing` checks it), so the model reads the outcome the same way. Draw
    there records nothing; the picture lives in the page until a reload, and there's no Draw it again.
  - **The native job API, with the recipe and files on every picture** (same night; another session found the
    server can switch models per request). `POST /sdcpp/v1/img_gen` with `model: {recipe, models}` (HEARTH_DRAWING_RECIPE,
    HEARTH_DRAWING_MODELS as slot=file id pairs; default Kroma), then `GET /sdcpp/v1/jobs/{id}` every 500 ms until
    `completed`, `failed` or `cancelled`. An applied selection stays current for every later request that names
    none (A1111 and OpenAI routes included), so naming it is what keeps another client's model from drawing
    hearth's picture. The job's stage maps to the card (`readJobProgress`: `queued` → waiting, with its place; `loading`;
    `waiting`/`preparing`/`conditioning` → getting ready (every job passes `waiting`, the execution lock, on the way
    in: shown as waiting behind someone, it misled in the first browser check), `sampling` with `unit: steps` → step n of m, `vae_decode`/`encoding`
    → finishing; unknown stages say nothing new). Stop cancels the job (since v0.20.3 `POST /drawing/stop` for a
    kept run, below; the request closing for one that isn't)
    (`POST /jobs/{id}/cancel`); so do 6 minutes. Five failed polls in a row are ridden out, a sixth gives up as
    switched off. Availability: the recipe in `/sdcpp/v1/recipes` and every file in `/sdcpp/v1/model-files` (not
    `/v1/models`, which is empty when the server starts with no model); a missing file or a refused key is logged
    once per change, an unreachable server never (a laptop that's off is the usual state).
  - **Measured on the GPU laptop against the native API** (from the mini PC, Node, with the key): Kroma by recipe, first load 63 s
    (`preparing` 36 s, then 8 steps at ~3 s); loaded 29.4 s; a switch to another recipe (a ~15 GB FLUX.1 set; `loading`, then `preparing`
    ~53 s; 512x512, 4 steps) 58.7 s; back to Kroma 44.6 s (`preparing` 18 s); naming no model used the current one
    (29.9 s). After a switch both model sets stayed in RAM: 1.1-1.5 GB of 32 GB free until the idle unload
    (`--weight-residency-ttl 1800`, the owner's 30 minutes). Submission is instant (202 in ~15 ms); PowerShell 5.1's
    Invoke-RestMethod hung on it, curl and Node don't. Cancel mid-sampling: `cancel_requested`, then `cancelled`.
    An unknown job is 404; an empty prompt is accepted (202), so hearth checks its own.
  - **Checked in a browser against the GPU laptop** (its new start script: --model-dir, the key, idle unload). WebKit, a stored
    chat, warm: "Getting ready…", "Drawing: step 1 of 8" … "step 7 of 8", "Finishing…", the picture at 31 s. Stop
    mid-sampling: no error, the earlier picture kept; the next picture waited "1 picture ahead" for the stopped job
    to reach its checkpoint, then 32.9 s in all. Chromium, a private chat (the reply stubbed in the page to offer):
    drawn through the real server, and the next message sent `{prompt, shape, state: 'drawn', seed}` back. Through
    hearth's own client from Node, finishing to done took 4.4 s (a first browser run's 35 s was the check's own
    watcher waiting 30 s on a status line that had gone).
  - **sd-server facts** (master-1154-3d0df00; its api.md matches master): **give it an IP address, never a name**: it
    answers only requests whose `Host` is `localhost` or an IP literal (a DNS-rebinding guard, `server_access.cpp`;
    `--cors-origins http://<name>:1234` would allow a name), else 403 "Request origin is not allowed". **A picture
    request naming a file it lacks wedges it** (one in the wrong slot gets the same refusal: probably too, untested): a normal 400 `invalid_model_config`, then
    no request of any kind is answered until a restart (reproduced on the GPU laptop 2026-11-29, fresh server, one
    request; the throw is in `resolve_model_selection`; unfixed upstream as of master-1158). hearth's availability
    check (files listed) keeps it from sending one, but nothing checks a catalog's slots. The "PowerShell 5.1 hung
    on img_gen" from the first experiments was probably this. `--model-dir` wants category folders
    (`diffusion_models/`, `text_encoders/`, `vae/`; a flat folder lists nothing), and file ids are paths under them.
    The command-line model is only the starting configuration (`origin: command_line`, revision 0). `--api-key-file`
    (clients send `Authorization: Bearer` or `X-Api-Key`; every route 401s without), `--weight-residency-ttl` (idle
    unload; off by default), `--completed-ttl-seconds` (finished jobs kept 600 s). `/sdapi/v1/progress` never
    reported the step; the job API does.
  - **Checked:** in WebKit and Chromium at phone width, light and dark, against the GPU laptop. Edit, Tall, Draw: 69 s cold,
    768x1024, Download saved the PNG, and the edited description and seed were stored. After a reload the card says
    it was drawn, and Draw it again took 29.5 s. A non-admin sees the card without buttons.
  - Mutation-checked: 31 sabotages, then 41 more for the native API and private chats, all caught (after three
    tests were tightened: another recipe named, polls failing in two runs of five, sampling counted in images).
  - **A backup server** (2026-11-29, owner's request: the laptop is often off, so draw on the mini PC then, "just much
    slower"). `HEARTH_DRAWING_FALLBACK_URL` (+ `_API_KEY`, default the main key; chart `drawing.fallback`). The service
    now builds one `imageHost` per server (its key, availability cache, log lines, submit/poll/cancel, deadline) under
    the one catalog and tiers. A picture goes to the main server if its check passes, else to the backup if its check
    passes, else to the main one (which then says it's off); a submit that can't connect (`Unreachable`, thrown only
    there) moves to the backup, a picture failing mid-job doesn't. The backup is asked nothing while the main server
    can draw (no extra requests with the laptop on), gets 15 minutes instead of 6 (the 780M: Kroma ~22 s a step), and
    logs as "the backup image server" with its own key setting. `backup` NDJSON event → the card's status says the slower
    backup is drawing, and the caption "Drawn in N seconds on the backup server". The mini PC runs the backup as a host
    systemd user service, not a pod (owner agreed, 2026-11-29): the 780M is shared with Ollama anyway, a pod would need
    `/dev/dri` and Mesa in an image, and GTT memory isn't counted by cgroup limits; the api reaches it by node IP like
    the gateway. Memory is the risk (Gemma ~17-18.5 GB + Omni ~3 GB + klein ~8.5 / Kroma ~15 GB; after a model switch
    sd-server kept both sets until the idle unload), so the mini PC unloads after 5 minutes idle, not 30.
    **Measured on the mini PC's 780M** through the backup path (scratch hearth, main server a dead port, 1024x768, seed
    42, cold): klein 49 s (ready 15 s, 4 steps ~7 s, decode 14 s), Kroma 189 s (ready 29 s, 8 steps ~19.6 s, decode
    24 s); GPU memory +7.7 GB and +14.5 GB, lowest available 18.1 and 11.3 GB of 60 (Gemma loaded, swap full). sd-server
    has no one-model-at-a-time setting (its source: only `--weight-residency-ttl` and `--weight-staging-ttl`), so Fast
    then Hi-Res within the unload would leave ~3-4 GB; the owner chose to grow its swap from 8 GB (full at the time) to 24 GB that day. The card's backup line
    says about a minute, or three for Hi-Res. The api pod reached the backup by node IP (401 without the key, 200 with).
  - **Changing a picture** (2026-11-29, owner's request: paste a photo with instructions, or change one hearth drew;
    owner's calls: edits open to whoever may use Fast, "it should offer both options: draw new with changes, or edit
    with fast model", and a pasted photo gone after a reload "is just the cost of keeping it off disk").
    `draw_picture` gains `edit` ("photo": the photo the user sent last; "picture": the last picture drawn in the chat)
    and `change` (a short instruction; a call without one uses the description); `prompt` stays the whole picture with
    the change made, for Draw a new one. The card (`source`, found by `ConversationView` among the page's own `previews`
    and drawn pictures, which `DrawingCard` publishes through `watchPictures`) offers **Change it** (always Fast, the
    picture scaled to ≤1024 px by `pictureToChange`, the shape taken from it) or **Draw a new one** (either tier;
    after a change, "Draw a new one" reopens the card for that). `POST /drawing` with `source` (PNG or JPEG, judged by
    its bytes: sd-server reads no WebP; 3 MB) and `change` forces Fast, needs its model to edit (catalog `edits`,
    default by recipe: `flux2-klein-4b`), sends sd-server `ref_images: [source]` with the change as the prompt, and
    records `edited`; drawing it new keeps the offer's `edit`/`change`. The model later reads whether they changed it
    or drew a new one (`withDrawing`). The picture goes page → api → sd-server and nowhere else. **Measured** through
    hearth's own service against the GPU laptop (the synthetic picnic picture, 1024x768, seed 42): 29.4 s with klein
    loading, 22.8 s loaded; a red hat added with face, glasses, beard, shirt and blanket untouched; "night, lit by a
    campfire beside the blanket" put the fire at his head (the instruction taken literally). The model never sees a
    drawn picture, so it writes changes from its own description. Mutation-checked (19 sabotages, all caught);
    checked in Chromium at phone width, light and dark (stub image server): both choices, the thumbnail and shape, a
    change sent with no tier, Change it again, the source removed, and a private chat's photo.
  - **A long chat of plain calls teaches the model to leave `edit` out** (2026-11-29, the owner's chat 76, which he named;
    its words stay out of this repo). Asked to change a picture just drawn, the live model offered a new description with
    no `edit`. Replayed through a scratch server's private route on the live UD model (fast, the chat's own text, photos
    as their stored descriptions; ad hoc, scratchpad): the last 17 messages got `edit` 6/6, the whole chat (63 messages,
    10 earlier `draw_picture` calls, each read back as a plain call by `withDrawing`) **0/8**. So `editNote`, on the
    newest message whenever the chat's latest card was drawn (changed or drawn new too) and the tool is offered: the
    picture is on their screen, and a change to it is an edit. 8/8 with it; its first wording ("…with edit and the
    change") left `change` as the whole description 3/8, and naming `change` as one short sentence (what to change, keep
    the rest) and `prompt` as the whole picture made all 8 short instructions. Controls on the same chat with the note:
    a different picture asked for got a card without `edit` 8/8; "that looks amazing, thanks!" got no card 6/6.
    Mutation-checked (5 sabotages, all caught).
  - **The model sees its own pictures** (2026-11-29, owner's request: "it has no idea how the image turned out"; owner's
    calls: always on, a box on the card for a comment, no flagging of "dangerous" pictures, private chats included).
    After `done`, `POST /drawing` keeps its stream open for `look`: what it shows first (`describe`, through
    `describeImages`: background priority, plain text, as a photo's `image_note`), then with the box ticked
    (`comment: true`) a comment **written from that description, never from the request** (`DrawingEyes.comment`: the
    user's assistant's system prompt, the picture and what it saw, through `chat` at reply priority, streamed as
    `comment` events, capped at 600 characters). Both are sent as `seen` and kept on a
    stored reply as `drawing.seen` / `drawing.comment` (`saveLook`, only if that picture's seed is still the one recorded,
    so a later picture is never given an earlier one's look). A stored chat's look carries on if the page goes; a private
    chat's stops with it, and its page keeps both in the drawing it sends back (`readDrawing`). `withDrawing` adds "You
    looked at the picture. It shows: …" and "You told them: …" to the card's outcome (so `editNote` matches drawn
    outcomes by prefix). The card frees itself at `done`, so Draw another works while the comment arrives; a turn counter
    keeps a late comment off a newer picture. **Wording, measured** on the two real klein edits (live UD model, x3-4;
    ad hoc, scratchpad): describing took 2.3-3 s warm (7 s cold). Asking it to flag "anything physically impossible or
    dangerous" caught the fire against the man's head 3/4 but invented melting glasses in 8/8, on the clean picture too;
    "dangerously close… (a person in a fire)" caught nothing (0/4); the owner then ruled flagging out ("if there is
    something odd, i'll just ask for a change"). Shipped: what it shows, where things are, and what differs from the
    request, which described both accurately with no invented faults (8/8). The comment's first prompt ("what works, and
    anything that didn't come out right") invented flaws (a hat "floating", glasses "warped"); "What do you think of how
    it came out?" gave warm, plain reactions, 1.6-2.5 s warm, though 2/6 took the man in the picture for the user.
    **v0.12.0 handed the comment the request, and it believed the request over the picture** (the owner's dessert, a
    change to one pastry sheet that klein didn't make): it praised "that single sheet of pastry" over a top still made of
    separate puffs, 3/3 on that picture, while the description, told the same request, said it wasn't followed 3/3. With
    the description in place of the request (v0.12.1) the comment saw the puffs 3/3 ("those golden puffs look
    incredible… even better than the single sheet I was imagining"), and the comment now waits for the description
    (~3 s).
  - **FLUX.3 Image Klein, and Changes: the model behind Change it** (2026-11-29, owner's request after an edit trial:
    FLUX.3 "can be chosen as the fast, hi-res, or edit model… not a default… enabled by the hearth admin and they can
    choose whether to make it admin-only or not"). Settings gains a third row, Changes (`DRAWING_ROLES`, `edit` in the
    `drawing_tiers` row and `/drawing/tiers`; `HEARTH_DRAWING_EDIT`/`_EDIT_USERS`, chart `drawing.edit`). Its model must
    change pictures (`edits`; Off allowed); it starts as Fast's model for Fast's users (how changes worked before) and
    doesn't follow a later Fast switch. `editFor` puts its name on `/me` (`drawEdit`) for the card's Change it.
    `allowed` stays the two tiers: Changes alone doesn't let anyone draw (a card with only Change it isn't a state). A
    change is still recorded as Fast's tier. FLUX.3 (`flux3-klein`, unsloth's Q8_0 GGUF with Kroma's Qwen3-VL text
    encoder and klein's FLUX.2 VAE; `FLUX3_DRAWING` in config.ts) joins hearth's built-in catalog after Kroma, without
    `review` (its FLUX Kommunity License asks for filters or a review as Krea 2's does, but the owner left who may use
    it to the admin), and no tier starts on it; the owner's GitOps catalog lists it the same way. **The edit trial**
    (GPU laptop, one Kroma picture, a recolour, a relight and a removal at seed 42; ad hoc, scratchpad): klein 24-27 s,
    faithful but flat and overcooked; Kroma + the Krea 2 General Edit V2 LoRA (`krea2-turbo-edit`, non-commercial
    licence) 97-151 s, Kroma's look but it redrew the scene (camera, people, an "11" turned "111"); FLUX.3 53-76 s,
    faithful and closest to the source's look. FLUX.3 on the laptop: a plain picture ~31 s (16 steps at ~1 s), a change
    ~53 s at 1024x768 (~3.4 s a step with the source). `run-flux3-cli.ps1`/`.sh` (with `-In`/`--in`) and a `flux3` set in
    both setups (a file two sets share downloaded once). Mutation-checked (23 sabotages, all caught after the setups test
    was made to check each set's files). In WebKit and Chromium at phone width, light and dark, against the GPU laptop's
    real server: the Changes row listed only models that change pictures, an admin set it to FLUX.3, the card named it,
    and Change it changed a photo through hearth in 46-54 s; a member with Changes admins-only got no Change it, and the
    reason. **Not checked:** the setups' `flux3` set run end to end (the laptop's file was fetched by hand, same hash).
  - **LoRAs, ticked per picture** (2026-12-29, owner's request and pick of three designs: a box on the card, not a
    separate catalog model applied to every picture, nor the model deciding). A catalog entry's `loras`
    (`[{name, label, path, strength, trigger}]`, parsed by `catalogLoras`; only the catalog has them) become boxes under
    the tier using that model (`DrawTier.loras` on `/me`: name, label and trigger, never the file or strength). Ticking
    one puts its trigger words at the start of the description (`withTrigger`/`withoutTrigger` in `shared/drawing.ts`;
    the server adds them too if missing), so the box shows what's sent; a tier switch unticks what the new model lacks.
    sd-server gets `lora: [{path, multiplier}]`, as `run-kroma-cli.sh --lora` sends it. **Never a LoRA the server
    hasn't listed** (a picture naming a file it lacks can wedge sd-server): the availability check also reads
    `/sdapi/v1/loras` for a model with LoRAs, `imageHost.draw` refuses before submitting if it's missing, and the main
    server lacking it sends the picture to a backup that has it. New pictures only (refused with Change it); recorded
    as `drawing.loras` (names) with the seed, so Draw it again ticks them, the caption says "with <label>", and the
    model reads "It was drawn with the LoRA <name>". The owner's real LoRA is named only in the GitOps catalog; tests
    and docs use made-up ones. Mutation-checked (32 sabotages, all caught after two tests were added: a stale
    no-LoRA answer after an unchecked submit, and a change on a model that both edits and has a LoRA). Chart test that
    `loras` pass through `toJson`. In Chromium against the GPU laptop's real server (scratch hearth, made-up users,
    the owner's character LoRA on Kroma): the box only under Hi-Res and only for the admin, ticking and unticking the
    words, the request, the PNG's own metadata showing the LoRA applied, the caption, and Draw it again after a reload
    byte-identical (82 s cold, 38.5 s warm); the card at phone width, light and dark.
  - **Redraw and Draw another; more pictures per card** (2026-12-30, owner's design: Draw another drew again in place with
    no chance to edit, so that became **Redraw**, and Draw another opens a new card below, filled in from the picture
    with the next seed and the description open, its picture kept beside the first; owner chose "recorded" over
    page-only). `drawing.extra` (up to `MAX_EXTRA_PICTURES`, 6 until v0.20.1, now 100): each a plain drawn picture (never an edit offer, never
    nested), recorded by `recordPicture` (one read-and-write; a redraw of the first keeps them); `POST /drawing` takes
    `extra: 'new' | <index>` and answers the index in `done` (a private chat's page numbers its own). The model reads
    them after the first as "Picture 2: they drew another one from your card, from the same description / with the
    description changed to: «…»" (clipped at 400 characters) plus what it saw; a card without them reads exactly as
    before, so cached chats don't change. Looks are kept per picture by seed (`saveLook(…, slot)`). The page:
    `DrawingCards` holds the first card and the others (`cid`s `x<i>` recorded, `d<n>` opened here, Cancel drops one
    not yet drawn); `pictureOf` returns the latest picture under a reply, so "the last picture" for Change it includes
    them. Mutation-checked (28 sabotages, all caught after a test that an edit offer's fields never reach its more
    pictures). In Chromium against the GPU laptop: Redraw and Draw another, the new card filled in and on the picture's
    tier with the next seed, Cancel, Hi-Res with a LoRA on the new card, Redraw of the second by its index, and after a
    reload both cards drawn and Draw it again by index and seed (11 checks).
    **v0.20.1, same day: at the end of the chat, no real limit, the model reads the latest three.** The owner hit the
    six in an evening of Draw another and the link just vanished from every card (the page hid it once 6 were open; the
    server's refusal never shown), and wanted the new card at the end of the chat, not under a reply far up. Owner's
    calls: keep the last card's description; no limit, the model told about the latest few; the card stays where it
    opened; the model reads it there. `MAX_EXTRA_PICTURES` is 100, a ceiling against a runaway record, said in Draw
    another's place when reached (`anotherFull`, `FULL_NOTE`). **Placed pictures:** a new one records the chat's
    newest message when its card opened (`after`, a message id, checked by `POST /drawing` to be this chat's and not
    before the reply; `afterAt`, its time, for private chats, whose messages have no server ids; a Redraw keeps the
    place recorded). The page (`LaterSpots` context from ConversationView: a `.later-pictures` spot after every message,
    hidden while empty since `.thread` gaps every child) portals the card there from `DrawingCards`, so its state still
    lives with its reply; it falls back under the reply if that message is gone. The last reply's Regenerate row moved
    into the list, before its spot, so the card goes below it. The model reads a placed picture as a note on the first
    message of theirs after its place (`laterPictures` + `afterPictures`, in the stored, locked and private prompt
    builders; a card older than the summary still counts), "[Before this message, Sam pressed Draw another on your
    picture card for «…» and drew picture 3 from it, …]": per card the latest `EXTRA_PICTURES_READ` (3) in full, the
    ones before in a line. Appending at the end of the chat instead of rewriting an old reply's tool answer also spares
    the reread from that reply on. v0.20.0's unplaced pictures still read inside the reply (`outcome`, the same three
    rule, "Pictures 2 to 8: they drew 7 more from your card."). Also: Draw another never starts on the picture's own
    seed (after a reload the box is back at 42, often that seed, so it drew the same picture). Checked: 858 tests;
    14 server sabotages all caught (after tests for a card opened after their own message, a folded card, and the
    locked and private builders); in Chrome against a scratch hearth and a stub image server, desktop light and phone
    dark, 10 checks: empty spots hidden, the card after the newest message and scrolled to, below Regenerate, a new
    seed, drawn and redrawn in place, and after a reload still there with only the first card under its reply.
  - **A LoRA marked `assistant: true` draws the assistant itself** (2026-12-30, owner's report: comments on pictures of
    the assistant said "you look so nice", "your hair…", taking it for the user). `selfPortrait` → `lookAt(asked, self)`
    ("The person described as «trigger» is you: this is a picture of you, so describe them as yourself") and
    `commentOn(…, self)` ("It's a picture of you, <name>, as <user> imagines you: … is you, not <user>"). Probe on the
    owner's character LoRA picture (in profile, live model, x4 each; ad hoc, scratchpad): before, 4/4 comments called her
    "she" (a stranger); after, 4/4 descriptions in the first person and 4/4 comments as the one pictured (1/4 invented a
    trait of the user's). In the browser check a picture of it facing the viewer got "I am standing… my blonde hair" and
    a comment about "that glow hitting my hair".
  - **A picture outlives its connection** (`server/drawing-runs.ts`, v0.20.3, 2026-12-30; owner: a picture died
    whenever the phone's screen locked, as Safari dropped the request and the server took that for Stop; owner's
    calls: memory only, never on disk, 5 minutes is plenty). The page names a run (`run`, 32 hex characters it makes,
    so Stop knows it before the first line; `crypto.randomUUID` needs HTTPS) and the drawing runs apart from the
    request: every event goes into the run, the request only listens (`listenTo`, keep-alives not counted), and a
    kept run's stream ends with `end` so a cut stream can be told from a finished one. `POST /drawing/resume
    {run, from}` replays from the events the page has and follows it; `POST /drawing/stop` is Stop. Kept per user
    (`<user>:<id>`), `RUN_KEEP_MS` (5 min) after it ends, at most `MAX_RUNS_PER_USER` (8; the oldest finished goes,
    never a running one); a restart loses them (the card: "lost while the page was away"), and a second api
    replica wouldn't see them. The card (`watchStream`) reconnects when the page shows again after being hidden,
    after 25 s of silence (keep-alives every 10 s), or on a network error, waiting for the page to show and
    backing off, up to 8 tries without a new event; a refusal or a 404 is said, not retried. A page without `run`
    (before the reload) gets the old stream byte for byte, and its request closing still cancels. **A card that
    leaves the page lets go without stopping** (v0.20.4, owner's report: a locked chat's picture died when the
    screen locked, as the chat leaves the page then): each mount has its own `leaving` signal that ends the card's
    loop silently, so a stale card can't save to a locked chat with a key the page has dropped; `running` (module
    memory, never storage) keeps the run id per card (`<pictureKey>#<slot>`, not private chats, whose negative ids
    repeat across chats, nor a Draw another card not yet drawn), and the card that mounts in its place resumes from
    event 0. A locked chat's finished picture waits in the server's memory like any other, 5 minutes. **A reload
    too** (v0.20.5, owner's report: ↻ mid-picture in a locked chat, then the card said "Drawn earlier"): `running`
    is mirrored to the tab's sessionStorage (`hearth.drawing.running`: an FNV-1a hash of the card's place → run id
    and start time, nothing of the chat), and a kept run's `start` line carries `prompt`, `shape`, `tier` and
    `comment`, which a card picking it up takes in place of its own. A 404 on picking one up is said ("lost… hearth
    may have restarted") if it started under 5 minutes ago, else silent. Also: a locked chat's Draw another pictures
    keep their seed and tier (`readDrawing`'s extras dropped them, so Draw it again after a reload drew seed 42).
    Checked in Chrome, desktop light and phone dark, 16 checks: ↻ mid-picture in a locked chat, back through the
    PIN, still drawing, then the picture, one job, no cancel, recorded with the server's description; the storage
    holding only `{hash: {run, startedAt}}` and emptied after; a stored chat reloaded; a planted lost run said, an
    old one silent. Checked: 6 route tests and 4 unit tests, 11 server sabotages all caught; in Chrome
    against a scratch hearth and a slow stub (8 steps over 8 s), desktop light and phone dark: hidden and offline
    mid-picture, shown again 3 s later, the card resumed and the picture came with no error and no cancel at the
    image server, and Stop still cancelled (12 checks). Chromium's offline mode doesn't cut an open stream, so a
    real drop wasn't simulated in the browser (the page's own reconnect on showing closes it, which the server
    rode out); the route tests cut it. **Not checked on a real iPhone.**
  - **Not measured:** how reliably the real model calls it when asked, and stays quiet otherwise ("picture this").
- **System prompt** (`prompts/system.md`) is re-read on every message. It tells the model to write
  symbols as plain characters, but Gemma still emitted LaTeX (`$\rightarrow$`) in 3 of 115 replies, so
  `shared/plain-symbols.ts` converts known symbol commands on save and on render. It only touches short
  spans made entirely of known commands, outside code, so dollar amounts and real math survive. The same pass drops
  gpt-oss's own citation marks (`【5†source】`, from its trained browsing tool): sources show as chips.

## Code map

| Path | What |
|---|---|
| `server/index.ts` | wiring: config, scheduler, Ollama functions, sweeper, static files |
| `server/app.ts` | Hono app, CSRF, login + throttle, session auth for `/api` |
| `server/chat.ts` | chat routes (stored, `/private` and `/locked`), `buildPrompt` + `assemble`, `ReplyTarget` (where a reply is saved, or not), NDJSON stream (`start`/`searching`/`queued`/`loading`/`thinking`/`notes`/`recall`/`drawing`/`delta`/`done`/`stopped`/`search`/`error`/`title`), search approval route, `POST /stop` |
| `server/active-replies.ts` | replies being written, per chat (in memory): a reply outlives its connection, so Stop, the 409 busy check and `replying` (catch-up after a dropped stream) go through it |
| `server/ollama.ts` | `ollamaChat`, `ollamaThinkingChat`, `ollamaJson`, `ollamaEmbed`, `ollamaModelLoaded` (its `/api/ps`, for the loading notice); each takes an `Endpoint` (Ollama's URL, or the gateway's URL + token) and turns gateway queue lines into `onQueued`, its 409 into `PreemptedError` |
| `server/think-router.ts` | Think: Auto rules and `SELF_CORRECTION` |
| `server/coming-up.ts` | `mentionsComingUp` (keyword rules: time left, a clock time not about the past, getting ready or leaving) and `comingUpNote`, the "still here" note on a newest message that mentions plans; added in `assemble` beside the pause and time notes |
| `server/system-prompt.ts` | reads the system prompt, filling `{{name}}` with `HEARTH_ASSISTANT_NAME` |
| `server/active-model.ts`, `model-routes.ts` | the admin's model switch: `createModelChoice` (settings row, per-call resolve), `revertIfIdle`/`startModelReverter`; `GET /models`, `PUT`/`DELETE /model`, `PUT`/`DELETE /model/pause`, `requireAdmin` |
| `server/model-pause.ts` | the admin's pause on every model call: `createModelPause` (settings row with an end), `pausable`/`pausableChat` (wrap the model functions in `connectModels`), `callsModel` (routes refused with 503), `unloadOnPause`/`startPauseUnloader` (the api unloads hearth's models once per pause), `parsePauseLength` (the console's `2h`/`90m`) |
| `server/memories.ts`, `extract.ts` | recall and background extraction (+ lasting, temporary, stated and near-duplicate checks); `memories.subject` is `user` or `assistant`, and the "Who you are" section, self recall and the persona pass (`selfFacts`, `establishedByUser`) handle the second |
| `server/for-now.ts`, `shared/for-now.ts` | "for now" memories (`memories.until`): the past-tense rewrite once one ends (`rewriteEnded`, run at the start of each memory sweep); the dates, limits and labels server and page share |
| `server/retitle.ts`, `client/src/RenameChat.tsx` | a new title for a quiet chat that moved on from its first one (yes/no fit check, then `writeTitle`); runs beside extraction. `titleLines` (what both read), and the rename box's Suggest (`POST /conversations/:id/title-suggestion`, `writeTitle` with titles to `avoid`; locked chats' through `/locked/:id/title-suggestion`) |
| `server/summarize.ts`, `titles.ts`, `context.ts` | running summary (`createSummarizer` after each reply; `createSummarySweep` for the worker; `contextUse` for the title bar's % meter, `client/src/ContextMeter.tsx`; `summary_folds` + `listFolds` for the line each fold leaves in the chat), model titles, history fitting (char estimate, ~3.5/token) |
| `server/earlier-words.ts` | a folded chat's earlier words: `earlierWords` (the user's own messages up to the summary's marker, newest kept up to `HEARTH_EARLIER_WORDS_TOKENS`, pastes cut to their start), sent by `assemble` after the summary and paid for on top of the budget; built in `buildPrompt` and `lockedPrompt` |
| `server/lookback.ts` | look-back: `indexFolded` (folded messages → `message_pieces`, embedded; `startLookbackIndexer` wherever summaries fold), `lookBack` (the earlier exchanges matching the newest message, attached to it like recalled facts; `lookBackForPrompt` counts and swallows failures) |
| `server/metrics.ts` | Prometheus registry and every metric; `job()`, `recordModelStats()`, scheduler hooks, `zeroCounters()` (api, worker), `watchOllama()` (whoever talks to Ollama); served at `/metrics` |
| `server/health.ts`, `shutdown.ts`, `logging.ts`, `version.ts` | `/healthz` + `/readyz` (models reported, never failing readiness); graceful SIGTERM; `HEARTH_LOG_FORMAT=json`; the build (`HEARTH_VERSION`, `sha-<short>` from CI) on `/healthz` and `X-Hearth-Version`, shown in the footer, a reload offered when it changes |
| `server/worker.ts`, `models.ts` | the worker entry point; shared model wiring (`connectModels`), `backgroundJobs(role)`, the gateway-required check |
| `server/busy.ts` | chat-first model scheduler: `ModelScheduler`, slots (pinned to Ollama slots with `pin`: `slotPinProblem`, `describeSlots`), `lease()`, `chat()`, `background()`, `speech()`; `releaseWhenDone` (a slot held while bytes stream) |
| `server/gateway.ts`, `gateway-main.ts` | the model gateway: Ollama-compatible proxy owning the slots (token, priority headers, queue lines, `preempted`); forwards only chat, generate, speech (`/v1/audio/speech`, streamed through), embed and read-only lookups (`PASS_THROUGH`), never model management |
| `server/images.ts` | image checks, `PendingImages`, describe requests, `withImageText` for text-only readers |
| `server/word-lookup.ts`, `client/src/WordLookup.tsx`, `shared/tapped-word.ts` | word lookup popup: `POST /api/word` on its own small model (`HEARTH_WORD_MODEL`). The client finds the word from the tap's position, so messages aren't split into spans; taps are pointer events because phones don't reliably send `click` for plain text |
| `server/web-search.ts` | `web_search` tool, search instructions, SearXNG client, `PendingSearches` |
| `server/speech.ts`, `shared/speech.ts`, `client/src/speech.ts`, `client/src/SpeakButton.tsx` | reading aloud: `GET /voices`, `PUT /voice` (`users.english_voice`, `french_voice`), `POST /speech` (WAV streamed through), `cachedVoices`; `speechText` (Markdown → words to say), `speechLanguage` and `speechParts` (each sentence, colon side and quoted French phrase to its language's voice; `fallback` for the popup), `readWavHeader`/`pcm16Decoder` (shared, tested in `server/speech-text.test.ts`); the Web Audio player and the button under replies, after each paragraph, in the word popup and the voice picker (Settings) |
| `server/drawing-runs.ts` | pictures being drawn, kept in memory so a page that lost its connection picks one up again (`drawingRuns`: per user, 5 minutes after the end; `drawingRun`: the events, replayed from where a listener was) |
| `server/drawing.ts`, `shared/drawing.ts`, `client/src/DrawingCard.tsx` | drawing pictures: the `draw_picture` tool and its instructions, `drawingService` (sd-server's job API: the recipe and files on every picture, availability, polling, cancel; one `imageHost` per server, the backup drawing when the main one can't), `readJobProgress`, `withDrawing` (an offer as the model reads it later), `readDrawing` (one sent back by a private chat), `POST /drawing` (NDJSON: start/progress/working/done/error; with `source` and `change`, a change by Fast's model) and `/drawing/decline`; `drawingCatalog` (with each model's `loras`, `catalogLoras`; the LoRA boxes and `withTrigger` on the card), `defaultTiers` and the tiers plus Changes (`/drawing/tiers`, `editFor`/`drawEdit`; the Drawing rows in `ModelPicker.tsx`, the Fast/Hi-Res toggle on the card); shapes and the stored `Drawing`; the card under a reply |
| `sd.cpp/win/` | the image server's Windows side: `setup-sd-cpp.ps1` (idempotent: folders, sd.cpp's release from GitHub with a folder per backend, `bin-cuda12`, `bin-vulkan`, ..., so builds sit side by side (`-Backend cuda12,vulkan`), CUDA for a new install when NVIDIA's driver is there else Vulkan, every installed build brought to the same release on each run, the old layout's single `bin` moved to `bin-<backend>`, SHA-256 checked; the scripts; a random `api-key.txt`; the firewall rule; `-Models kroma,klein` from Hugging Face, resumable, hash-checked), `serve.cmd` (runs the build named as its argument, else CUDA, else Vulkan) and the `start`/`stop`/`logs`/`status-sd-cpp.ps1` task scripts (`start-sd-cpp.ps1 -Backend vulkan` picks a build, CUDA by default; paths relative to themselves; status names the build and reads Windows' GPU counters, any vendor); `run-klein-cli.ps1`/`run-kroma-cli.ps1`/`run-flux3-cli.ps1` draw one picture over the job API as hearth does (klein's and FLUX.3's the same script apart from the model block at the top and FLUX.3's `-Uncensored` (AtomicChat's own Q8_0, saved as `flux-3-image-klein-atomicchat-Q8_0.gguf` since its name equals the stock file's on Windows, and their refusal-ablated Qwen3-VL-4B as the `llm`, to compare; not fetched by the setup), with `-In`: pictures to change, upright, ~1 MP, re-sent as PNG; Kroma's the same without `-In`; klein's, FLUX.3's and Kroma's take `-Lora`/`-LoraStrength`, checked against `/sdapi/v1/loras` before sending, the server's list named when it's missing (a relighting LoRA on FLUX.3: 516/516 tensors applied, steps ~2.5 → 3.4 s; Kroma takes Krea 2 LoRAs, and ones trained on Kroma's base carry over to the turbo model); `run-klein9b-cli.ps1` is FLUX.2 klein 9B (non-commercial licence, unsloth Q6_K + Qwen3-8B Q8_0, not fetched by the setup) from a prompt only, with `-Lora`; they check the recipe and files first, never sending the request that wedges sd-server, and look a machine name up to its address; Ctrl-C cancels the job, through a plain .NET request since cmdlets can refuse while PowerShell stops); `run-kroma-edit-cli.ps1` changes a picture with Kroma + a Krea 2 edit LoRA, the General Edit V2 unless `-Lora` names another such as the same author's Identity Edit V2 (`krea2-turbo-edit`, the vision projector in `llm_vision`, the LoRA checked in `/sdapi/v1/loras` first), for trying edits by hand only: the LoRAs' licence is non-commercial, so hearth never uses them and the setup doesn't fetch them. ASCII only: Windows PowerShell 5.1 reads a BOM-less script as ANSI. Tested on the GPU laptop in a scratch root (fresh, re-run, CUDA switch, in-use guard, resume, verify, wrong-size file), never against the live `C:\sd`; the side-by-side layout too (old `bin` moved, Vulkan added, re-run, the in-use guard refusing before any download, missing-build messages, `serve.cmd`'s pick), then the live `C:\sd` moved to it. Kroma's `-Lora` and the edit script's `-Lora`, in Windows PowerShell 5.1 on the laptop from scratch copies (2026-12-02): a character LoRA trained on Kroma's base drew a picture byte-identical to `run-kroma-cli.sh --lora`'s same request, the edit script loaded the Identity Edit V2 by `-Lora` and the General Edit V2 without it (the pictures' metadata), and a LoRA the server lacks, a blank `-Lora`, `-LoraStrength` without `-Lora` and a strength over 2 each stopped before anything was sent |
| `sd.cpp/linux/`, `sd.cpp/README.md` | the same for Linux: `setup-sd-cpp.sh` asks where (default `~/src/other/sd.cpp`; a folder holding anything it doesn't make is used only on a yes) and tries the release's build, then **builds the release from source** when that can't run: the Linux releases come from Ubuntu 26.04 (glibc 2.43 since `master-1154`), so on the mini PC's 24.04 (2.39) they fail; the build is static, no web UI, only the submodules needed (no cutlass), and needs `git cmake build-essential libvulkan-dev glslc spirv-headers`, all named at once when missing. Builds go in `releases/<tag>-<backend>` with `bin` a symlink (the previous one kept); loose model files from the old flat layout are moved into their folders. `run-klein-cli.sh`/`run-kroma-cli.sh`/`run-flux3-cli.sh`/`run-klein9b-cli.sh` are the run scripts in bash, with the same `--lora`/`--lora-strength` as on Windows (curl + jq; the key passed to curl in a file, never on its command line; klein's and FLUX.3's `--in` uses ImageMagick, `-auto-orient -strip`, and `read` needs a newline on `-format`'s output; `run-kroma-edit-cli.sh` is the Kroma + edit LoRA one, as on Windows); the setup copies them and its "files it makes" list includes them. `serve.sh` starts on Kroma, else klein, else no model; the server is the systemd **user** service `sd-cpp` (`OOMScoreAdjust=500`, log in `out/`, needs lingering); status reads DRM fdinfo (memory and engine time per client). No `grep -q` in a pipeline: `pipefail` turns its SIGPIPE into a failure (it gave a false "no Vulkan loader"). Tested on the mini PC in a scratch root: release build refused (glibc), CPU and Vulkan source builds (174 s, 200 s), re-run, flat-layout move, resume, verify, wrong size, the service (RADV found the 780M; key refused without it; models load on first use), the prompts. `run-kroma-cli.sh --lora` (2026-12-02): a character LoRA trained on Kroma's base, the same request on the mini PC's Vulkan server and the laptop's CUDA one, near-identical pictures (39.7 dB PSNR), ~22 s a step on the 780M. `sd.cpp/README.md`: the versions tested (both machines on `master-1352-400a530` since 2026-12-30, CUDA and Vulkan; `master-1154` made a LoRA on Kroma reload it from disk every step, 200-290 s a picture on the laptop against ~34 s now; nearly identical pictures from one prompt and seed) and how to go back |
| `server/pocket-tts.ts`, `deploy/pocket-tts/` | Pocket TTS, reading aloud's second engine: `pocketTts` (a client per language server, one request at a time), `pocketVoices`; the image (CPU PyTorch, weights and voices baked in) and the chart's `pocketTts` |
| `shared/stretch.ts` | the reading-aloud speed: the slider's range and step (`isSpeechRate`, `toSpeechRate`, `SPEECH_RATE_MARKS`), `stretcher` (WSOLA on the stream, pitch kept, the pace asked per frame), `stretchAll` |
| `CHANGELOG.md`, `shared/release-notes.ts`, `client/src/ReleaseNotes.tsx` | versions and release notes (the rule above): the file, its parser (`releaseNotes`, `releaseLabel`, `compareVersions`; the file's shape and its match with `package.json` are tested in `server/release-notes.test.ts`), the view Settings swaps to (the file is a lazy-loaded chunk, `?raw`; `Dockerfile.prod.dockerignore` lets it into the image build) and `PAGE_RELEASE` (the sidebar's `hearth v0.10.0 · ec05900`); CI's `release` job tags and publishes each new version |
| `server/user-settings.ts`, `client/src/SettingsDialog.tsx` | each user's own settings (`users.english_speech_rate`, `french_speech_rate`, `show_times`, migrations 024-025; `privateLock`, whether a PIN is set; `GET`/`PUT /settings`, also on `/me`); the Settings dialog (gear in the title bar): reading aloud for everyone, Debug and the admin's `ModelControls` (`ModelPicker.tsx`) |
| `shared/speak-blocks.ts` | `markSpeakBlocks`: which top-level blocks of a reply get a paragraph speaker and the Markdown each reads, marked on the hast tree from a rehype plugin in `client/src/Markdown.tsx` (tested on react-markdown's real trees in `server/speak-blocks.test.ts`) |
| `server/persona.ts` | who each user's assistant is: name and description (`personas`, `persona_history`, last 20 kept), `assistantNameFor` (used by the prompt, summaries and extraction); routes in `memory-routes.ts` (`GET`/`PUT /persona`, `POST /persona/restore`, `DELETE /persona/history/:id`), page in `client/src/MemoriesView.tsx` (its About <name> tab) |
| `server/chat-notes.ts` | the model's private per-chat notes: `save_notes` tool and instructions, `getNotes`/`saveNotes` (user-scoped), `PrivateNotes` (in memory); read only by `bin/hearth chats notes` |
| `shared/memory-budget.ts` | the memory allowance per reply (`MEMORY_BUDGET_TOKENS`), `estimateTokens` (re-exported by `context.ts`), `alwaysUse` for the Memories page's always-remembered counter |
| `shared/no-extraction.ts` | the `[no extraction]` marker (`parseNoExtraction`) and its label; the flag is `messages.no_extraction`, read by `extract.ts`, `summarize.ts`, `retitle.ts`, `search.ts` and the title logic in `chat.ts` |
| `server/private-chat.ts` | private chats: history parsing and limits from the browser, `PrivateSearches` (in memory) |
| `server/locked-chats.ts`, `server/locked-crypto.ts`, `client/src/LockedUnlock.tsx` | locked chats: `lockedStore` (keys wrapped under PIN and password, `keyFor`, the sealed chats, `update` as one synchronous read-seal-write), `lockedMessagesForPage`, `createLockedSummarizer` (folds after a reply with a copy of the key); the crypto (`wrapKey`/`unwrapKey`, `seal`/`open`); the routes are in `chat.ts` (`/locked/*`) and `private-lock.ts` (`/locked/unlock`, the PIN's effect on the key); the PIN prompt and lock screen; ChatApp holds the key and lists them for "locked" in Search chats |
| `server/locked-memories.ts`, `client/src/LockedMemoriesView.tsx`, `shared/locked-word.ts` | locked memories: the sealed set's shape (`LockedMemory`, `forPage`, `lockedFacts` for recall), `extractLocked` (extraction's steps on a locked chat, written sealed), `createLockedMemoryReader` (the api's wait with a key copy after a reply); the store's `memories`/`updateMemories` are in `locked-chats.ts`, the routes (`/locked-memories`) in `chat.ts`; the view behind **Locked memories**; the word that lists locked chats (`lockedWordOf`, `isLockedWord`) |
| `server/private-lock.ts`, `shared/private-lock.ts`, `client/src/private-lock.ts`, `client/src/PrivateLock.tsx` | the private-chat lock: `PUT`/`DELETE /private-lock` (the PIN, with the account password), `POST /private-lock/unlock` (PIN or password; `triesLeft`, then 429), `hasPrivateLock`; the shared rules (`isPin`, `PRIVATE_IDLE_MS`, `MAX_UNLOCK_TRIES`); `watchForLock` (when it locks; tested in `server/private-lock-watch.test.ts`), `hideNow`/`showAgain`; the lock screen; Settings' Private chats section is `PrivateChatLock` in `SettingsDialog.tsx`; the wiring is in `ChatApp.tsx` |
| `shared/plain-symbols.ts` | LaTeX symbol markup → plain characters, gpt-oss citation marks dropped; imported by server and client |
| `shared/think-effort.ts` | Think effort levels (Medium/High/Max), labels, `higherEffort` for "Think harder"; budgets from `config.thinkingBudgets` |
| `shared/time-gap.ts` | a break between two messages in words (3 h or more): the model's pause note (`server/pause.ts`) and the chat's "4 days later" divider |
| `server/pause.ts` | what the model is told about time: `pauseNote` (a break), `timeNote` (weekday and time on an opener or after a break), `sentAt` (the send time on each user message) |
| `shared/pending-text.ts` | what the chat shows before a reply's first word (search, queue, thinking, loading, still working); tested in `server/pending-text.test.ts` |
| `server/migrations/NNN_name.sql` | applied in order, tracked in `PRAGMA user_version`; add a new file, never edit an old one. `db.ts`: `migrate`, `checkSchema`; `migrate.ts`: the `pnpm migrate` entry point |
| `.github/workflows/ci.yml` | tests + types on every PR and on main (branches only via PRs, so one run per push); images built on PRs, pushed to GHCR from main (`sha-<short>`, `main`); then `deploy` commits the tag to the GitOps repo (environment `gitops`, main only: deploy key + repo name as secrets). `chart.yml`: the Helm chart (lint, kubeconform, helm unittest) when it changes |
| `Dockerfile.prod`, `compose.services.yml`, `deploy/` | production images (server, web), the multi-service stack, nginx configs for web and the ingress stand-in |
| `deploy/charts/hearth/` | the Helm chart: gateway (hostNetwork), api, worker, web, migrate hook, backup CronJob, optional Prometheus Operator monitors (`metrics.enabled`) and Grafana dashboard (`metrics.dashboard.enabled`, `files/hearth-dashboard.json`), alert rules (`metrics.rules.enabled`); `tests/` (helm-unittest), `ci/test-values.yaml`; never creates the data volume |
| `deploy/k8s/` | the chart's deployment as plain manifests for single-node k3s (numbered files, migrate Job run by hand first, Secret by `kubectl`); for learning and the article series. Image tags are pinned per file: bump them with the chart's when they matter |
| `bruno/` | Bruno API test collection (Bruno 4, OpenCollection YAML): health, auth + CSRF, conversations, memories, one real reply, cleanup; environments `local` and `cluster` (password is a Bruno secret); see `bruno/README.md` |
| `server/cli/` | `bin/hearth` admin console; the **only** place cross-user queries live (including `chats stats`, weekly reply metrics) |
| `server/testing.ts` | `setupApp()`: in-memory DB + scripted fake model for route tests |
| `client/public/` | app icons: `icon.svg` (source: fireplace arch + flame) → `apple-touch-icon.png` (iOS, opaque 180), `icon-192/512.png`, `icon-maskable-512.png`; `favicon.svg` (simplified for 16-32 px) → `favicon.ico`; `manifest.webmanifest` (standalone app). PNGs are rendered from the SVGs with headless Chrome |
| `client/src/DeleteMessageDialog.tsx` | deleting one of your messages (the × beside it, `DELETE /conversations/:id/messages/:messageId`, `?withReply=1` for the reply after it; refused while a reply is written): the confirmation, its box ticked; a private chat drops them from the page |
| `client/src/ConversationView.tsx` | chat UI, Think toggle and effort (per-browser `localStorage` `hearth.think`, `hearth.effort`), "Show raw" toggle on replies with a code block, "Re-answer with thinking" (fast replies), "Think harder" (thinking ones) |
| `client/src/Markdown.tsx` | message Markdown (user messages keep line breaks via `remark-breaks`), code blocks with language + Copy (clipboard API, `execCommand` fallback off HTTPS); `rehype-highlight` is lazy-loaded on the first code fence (54 KB gzip, would be +45% on the main bundle) |

## Invariants

- **Every web query is scoped to the logged-in user** (`user_id` on conversations, messages and
  memories, including recall). Tests deliberately try to read across users; keep that coverage for
  anything new. Unscoped queries belong in `server/cli/` only.
- **Public repo.** The real domain, hostnames, Cloudflare token and `.env` stay local. `data/` (the
  database) is gitignored.
- **Ollama stays on 127.0.0.1:11434**; the backend listens on 127.0.0.1 behind a reverse proxy.
  `resolveClientIp` (`server/client-ip.ts`) believes `X-Forwarded-For` only from
  `HEARTH_TRUSTED_PROXIES` (loopback by default) and takes the rightmost untrusted hop, so a
  client can't fake its address; behind an ingress, add the pod network, or every client shares
  one login-throttle bucket.

## Testing practice

- **The owner's real chats are off limits for testing** (owner's rule, 2026-11-18: chat history should
  stay on this machine, and an AI coding assistant reading it sends it to its provider). No chat text,
  memories, notes or personas from the live database, its backups, `data/dev.db` or old copies for
  probes, replays, benches or debugging; write synthetic chats for the test instead. A real chat only
  when the owner names that chat. Many measurements below replayed "the live history" or "chat 53/66":
  that was before this rule, so keep the results but not the method. Content-free checks (pod images,
  logs, metrics, migrations) are fine; stats derived from chats (`bin/hearth chats stats`) need asking.
- Unit/route tests use fakes (`server/testing.ts`, a fake Ollama HTTP server in `thinking.test.ts`),
  so every edge case is scriptable: mid-stream failure, preemption, cross-user reads.
- **Mutation-check important guarantees**: sabotage the code on purpose and confirm the suite fails.
  More than one test here was found passing for the wrong reason that way. **Do it in a `git
  worktree`, never in the working tree**: the owner's dev server runs `node --watch` on it, and a
  restart wipes in-memory state (waiting searches, undescribed images) mid-use.
- **Real-model checks in a headless browser**, not just unit tests. They caught finished replies
  vanishing from the screen (a React state-update ordering bug). There is no committed front-end test
  harness yet; the browser checks so far were ad hoc playwright-core scripts.
- Measure on this machine before deciding speeds, memory, cache behaviour or thresholds, and size a
  test for the error rate you care about (0 of 20 cannot rule out 1 in 7; 0 of 150 rules out ~1 in 50).

## Open threads

- Stage 2 of the model evaluation, not started: a blind side-by-side on explanations, idioms, tu/vous
  register, translation, correcting a paragraph with planted mistakes, and a clean control paragraph
  to catch invented "mistakes". Bench runs are temperature 0; hearth chats at Ollama's default, so
  real chats vary more.
- **Deployment is planned on the owner's home k3s cluster**, as a learning project; the plan lives in
  a private repo outside this one, because it holds real hostnames. The deployment items in `TODO.md`
  follow it. **Phase 1 (this repo) is done**, including the slot-count benchmark (2 slots kept): waiting searches in
  SQLite, migrations as a step (`pnpm migrate`, `HEARTH_AUTO_MIGRATE=0`), the slot-aware scheduler
  (`busy.ts`), the gateway (`gateway.ts`) and hearth as its client (`HEARTH_GATEWAY_URL`), the worker
  (`pnpm worker` with `HEARTH_ROLE=api`; titles and image descriptions stay in the api), trusted
  proxies, health endpoints, graceful shutdown, JSON logs, `/metrics`, production images
  (`Dockerfile.prod`), the multi-service stack (`compose.services.yml`) and CI pushing to GHCR.
  **Phase 5: hearth now runs in the cluster** (from this chart, deployed by Argo CD from the private
  repo), and that instance is the live one with the real data since 2026-10-04. **The local
  database is a development copy** (`.env` points `HEARTH_DB_PATH` at `data/dev.db`), so
  `pnpm dev:fullstack`, the dev compose stack and `bin/hearth` on the host all work on the dev
  copy; admin tasks for the real instance run in the cluster
  (`kubectl -n hearth exec -it deploy/hearth-api -- bin/hearth ...`). A new version reaches the
  cluster when CI's `deploy` job (after a merge to main) commits the new image tag to the private
  repo's values; Argo CD rolls it out. A push to main is the deploy (no PRs since 2026-10-10).
  Every step keeps today's single-process setup working by default. The cluster phases happen in
  the private repo; don't start cluster work in this repo without being asked.
- Backups: the chart's nightly CronJob writes consistent copies next to the cluster's database, and
  the host's encrypted restic job snapshots that live database (`hearth db backup`, SQLite's online
  backup) before each run, because a live SQLite file can't be copied safely. Phone layout check and 2FA before any internet exposure:
  see `TODO.md`.
- Bench models no longer needed may still be pulled in Ollama; the scorecard's verdicts say which
  ones failed. Remove them if disk matters.
- **Speaking practice (record a sentence, have it graded) isn't built, and its transcription can't be
  trusted to keep mistakes.** LFM3-Omni's `/v1/audio/transcriptions` takes WAV only (any rate; webm, ogg
  and m4a, the browser recorders' formats, are refused), ~0.5 s a sentence. A literal synthetic French
  voice (piper) reading planted mistakes, x3 (2026-11-19, ad hoc, scratchpad): kept *j'ai allé*, *mon
  sœur*, *nous avez*, *un pomme* every time; fixed *je va* → *je vais* 3/3, *à le* → *au* 3/3, *tu viens*
  → *viennes* 2/3; wrote every *je suis allé* as *allée* (a silent spelling the speaker never chose: a
  grader reading it would make a false correction). A robotic espeak voice came back as nonsense. Before
  building it: a bench of the owner's own recordings with planted mistakes, a grader told it reads a
  transcription (judge what's audible, ignore silent spelling), and the transcript shown to the user. No
  pronunciation scoring from this model.
- **Grading French from a photo is unmeasured.** In the first real run (2026-10-01, typed homework
  image, Think: Auto thought first) the reply called "Tu écoute" correct, while the background
  transcription kept the mistake verbatim. A 3-run probe was mixed (image + thinking caught it 3/3,
  image + transcription + thinking 1/3, text only 3/3), far too small to decide anything. Worth a bench
  section (printed and handwritten photos, right and wrong) before trusting photo grading; if images
  grade worse than text, transcribe first and grade the transcript.
- **A memory can carry a claim hearth made.** `statedByUser` judges a memory as a whole, so in "was
  rooting for UCF, but BYU won 28-24" the rooting passed and hearth's wrong score rode along. `isLasting`
  removes this case (a game's result is a one-day fact) but not the class: a lasting memory with a detail
  only hearth said would still pass. It didn't reproduce in the 5 baseline runs of each real window, so it is rare;
  a fix would be a narrower check ("is every detail something the user said?"), measured first.
- Every local model invents specifics on niche topics (commands, IDs). hearth's system prompt asks it
  to say when it is unsure; don't trust it for anything you'll act on without checking.
