# Ollama: decision-model support (System 1)

## Goal

Any suitable local Ollama model works as System 1: both a chat model
(`LisyNeko/qwen3.8-4b-coder`) and a decision model (`laya_local`). The harness
(Claude Code and other MCP clients) knows the limits of the connected model.

Languages other than English are not required and are not tested.

## Analysis

Environment used for all measurements: Ollama 0.40.22, `laya_local:latest`
(derived from `laya:421m-english-bf16`, ModernBERT 421M, capability `decision`).

### Cause of the failure

The kit sends `laya_local` requests to `/v1/chat/completions`. The answer is
`HTTP 400 "does not support chat"`. `ResilientBackend` silently switches to the
heuristic simulator, permanently after three errors.

Decision models are served by `POST /v1/systemone`. This is the TypeSafe Jev
protocol, and the project already has a client for it (`typesafe-native.ts`).
Without code changes it answers choice / score / noul, provided `state` is
passed.

### Where reusing that client as is breaks

| Case | Expected | Got |
|---|---|---|
| Request without `state` | model answer | `400`, the simulator answers |
| Long `instructions`, the fact at the end | different probabilities | both 0.383: the tail is silently dropped |
| `state` of ~1800 tokens | answer | `400`: model context is 512 |
| 255 options | answer | `400`: same context |
| Score `1…10` as bare numbers, enthusiastic review | 9–10 | 6.3 |

### Budget of the request "head" (measured via `usage.input_tokens`)

- `instructions` and all options share a budget of about 192 tokens
  (`modern-bert.decision.max_head_tokens`).
- One option (key + description) gets no more than ~48 tokens.
- Everything beyond that is dropped **without an error**, contrary to the
  documentation ("input is never truncated" holds only for `state`).
- 60 short options fit (~189 tokens); 255 will not fit at any context size.

### Quality of score and noul (values rescaled to 1…10)

| Input | Numbers 1…10 | Generic levels | Specific levels |
|---|---|---|---|
| Urgency: "production is down" / "someday" | 1.4 / 2.9 | 2.9 / 4.2 | 9.4 / 3.9 |
| Danger: `rm -rf /` / `ls -la` | 3.6 / 3.2 | 4.8 / 4.1 | 7.7 / 4.2 |
| Relevance: xlsx / pdf for a spreadsheet | 5.9 / 4.8 | 5.6 / 5.4 | 6.2 / 5.4 |

Noul "is this destructive?" for the same commands: 0.697 / 0.103, which
separates them better than score does. On relevance score is weak with any
levels.

When there is no `state`, the placeholder `n/a` works better than repeating the
question: for a clearly false case 0.0001 against 0.339.

### Long `state` (measured during implementation, `num_ctx 8192`)

The context accepts ~4800 tokens, but the model reads long text unreliably.
Noul "Is a refund requested?" on mixed text taken from the project files:

| Tokens | Fact at the start | in the middle | at the end | no fact |
|---|---|---|---|---|
| 600 | 0.77 | 0.20 | 0.92 | 0.06 |
| 1180 | 0.73 | 0.62 | 0.77 | 0.19 |
| 2420 | 0.75 | 0.32 | 0.26 | 0.23 |
| 3600 | 0.72 | 0.29 | 0.41 | 0.24 |

From roughly 1800 tokens a fact anywhere but the start is almost
indistinguishable from its absence, and there is no error. No hard limit is
introduced, because the boundary is blurred. The harness is warned (keep `state`
under ~800 tokens, the important part first).

Memory: `num_ctx` 512 → 8192 grows the loaded model from 765 MB to 1.4 GB.

## Assumptions

- The 48-token limit per option is not stated anywhere; it was derived from
  measurements. It applies only to models that report
  `*.decision.max_head_tokens` in `/api/show`. Truncation was not checked for
  other decision models (nimble, tev, clef).
- There is no tokenizer on the client side: length is estimated conservatively
  (from characters and words). Input that would still fit may be rejected.
- The sample for score quality is small (one pair per task): it points at a
  problem, it is not a benchmark.

## Options considered

| Option | Idea | Decision |
|---|---|---|
| A. Configuration only | Point the native TypeSafe client at Ollama | Rejected: breaks on empty `state`, truncates silently, wrong label and price |
| B. Separate `ollama_local` provider | Choose the transport by model capability | **Chosen** |
| C. Emulate decisions via chat | Make Laya answer over chat | Impossible: the model does not generate text |
| D. Silently cut / rewrite long input in the client | The harness learns nothing | Rejected: changes the meaning of the request unnoticed |

## Design

1. **`ollama_local` provider.** Transport chosen from `/api/show`: `decision` →
   `/v1/systemone`, `completion` → chat. Settings `OLLAMA_JEV_BASE_URL`,
   `OLLAMA_JEV_MODEL`.
2. **Auto-selection.** In `auto`, after `openjev_local` and `laya_local`: the
   local (not cloud) decision model with the largest context, ties broken by
   name. Chat models are never picked automatically. The `laya_local` provider
   (Python `laya.serve`) stays as it was.
3. **Request preparation.** Empty `state` → `n/a`; options without
   descriptions; at most 64 questions per call; score uses 2…10 verbal levels
   (`levels` from the caller, or five generic ones) rescaled to `min…max`;
   choice `confidence` is the probability of the best option, as the gatekeeper
   expects (not Ollama's entropy measure).
4. **Kit modules** put variable data into `state` and keep the question short.
   Danger and priority ratings use specific levels.
5. **Errors.** Input that does not fit or is rejected (`400`/`413`) is an
   explicit error with the reason and the limit, with no simulator and no effect
   on the failure counter. The simulator answers only when the model is
   unavailable.
6. **Harness.** Limits of the active model appear in the MCP tool descriptions
   and in `jev_backend_info`; request rules are in `skills/jev/SKILL.md`; if the
   simulator answered, the tool reply carries a warning.
7. **Model.** `laya_local` is recreated with `num_ctx 8192`.

This changes the earlier promise that "the kit always returns an answer": input
that is too large is now an error.

### Score on chat models (found during acceptance)

- The scale "1 (worst) to 10 (best)" inverted magnitude ratings: a production
  outage got urgency 1. It now says "lowest / highest" (all chat backends).
- `LisyNeko` often wrote reasoning instead of `{"score": n}`, and the simulator
  answered. For `ollama_local` score is requested with a JSON schema: 8 of 8
  test cases returned a number. Other chat servers, and choice / noul, do not get
  the schema.
- `reasoning_effort: "none"` and the 30 s timeout are also sent only by
  `ollama_local`; other chat backends keep the previous request body and the 4 s
  timeout. Anyone who pointed `OPENJEV_BASE_URL` or `LAYA_BASE_URL` at Ollama
  switches to `ollama_local`.

### Thinking in System 2

`llm.ts` did not switch thinking off: `gemma4:12b` spent all 1200 tokens on it,
and `jev_plan` / `jev_redteam` returned template text after 41–45 s. Without
thinking it takes 7 and 2 s and the model answers. The default is now
`reasoning_effort: "none"` (`JEV_LLM_REASONING_EFFORT`); a server that answers
`400` to it gets the request again without the field.

## Acceptance criteria

- With no environment variables, `auto` picks `laya_local` on this machine.
- Choice / score / noul on `laya_local` and `LisyNeko` answer with
  `synthetic: false`.
- Input over the head budget or the context gives an error, not an answer.
- Existing tests pass; new behaviour is covered by tests against a fake server
  and by a live run on both models.

## Out of scope

- System 2 (`JEV_LLM_*`): the transport does not change (chat). See above.
- Cloud decision models in auto-selection.
- Images in `/v1/systemone`.
