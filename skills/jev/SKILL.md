---
name: jev
description: Use when a coding agent needs a fast, $0 micro-decision (yes/no routing, confidence-gated execution), an adversarial plan review, a 4-channel research pass, lossless log compaction, or a repo/PR audit instead of ad-hoc free-text reasoning. Symptoms - "should I retry or escalate", "sanity-check this plan", "compact this giant log without losing paths/commands", "audit this repo before merge".
---

# Jev — offline decision layer

Wraps the Jev CLI (`node dist/cli.js <command>`, built from this repo) so routine
micro-decisions run through schema-validated primitives instead of free text.

## When to reach for which command

| Need | Command |
|---|---|
| Yes/no or multi-option routing with a confidence score | `decide "<question>" --options "a,b,c"` |
| Sanity-check / stress-test a plan before executing it | `redteam "<plan or assumption>"` |
| Multi-step plan with hypothesis + anti-thesis scoring | `plan "<goal>" --preset <preset>` |
| Shrink a huge log/context without losing paths, commands, errors | `compact --file <path> --goal "<what to keep>"` |
| Web/academic/code/social research, Jev-ranked | `research "<topic>"` |
| Repo-wide architecture/security/legal/budget scan | `audit <path>` |
| Discover/rank Claude Skills for a task (installed + catalog) | `skills "<task>" [--online]` |
| Pre-execution guardrail for a risky tool call | `guardrail --tool <tool> --args "<args>"` |
| Run tsc+tests and record a reward for self-tuning | `verify --cwd .` |
| TRL/GRPO reward from helpfulness - toxicity | `rljf --file <json with {prompts, completions}>` |
| Guardrail an agent action against its allowed scope | `scope-judge --intent "<intent>" --action "<action>" --rules "rule1\|rule2"` |
| Triage ad copy variants or a sales-call transcript | `marketing --mode ad_copy --variants "v1\|v2"` / `--mode sales_call --transcript "<chunk>"` |
| Score us vs competitors across derived dimensions | `competitor-matrix --file <json with {ourProductDescription, competitorTexts}>` |
| Route a command-bar/voice/chatbot request local vs System-2 | `jarvis-triage "<request>" [--state "<context>"]` |
| Extract a PROJECT_PLAN.md checklist from an agent chat log | `jarvis-auto-plan --file <log path> [--goal "<focus>"] [--writeTo PROJECT_PLAN.md]` |
| Calibrated rating from an existing vision-LLM text description | `media-judge --context "<what>" --description "<vision output>"` |

Run `node dist/cli.js features` for the full feature catalog and
`node dist/cli.js info` to see which backend (local LLM / heuristic) is active.

## Asking the model well

The active System-1 model may be a small decision model (e.g. Laya on Ollama).
Call `jev_backend_info` (or `node dist/cli.js info`) and read `limits` before
relying on answers.

- Put the material being judged (text, diff, log) in `state`; keep `question`
  short and generic. Decision models cut a long question or option **silently**,
  so the kit rejects it: about 170 tokens for question + options, 44 per option.
- Keep `state` under about 800 tokens with the decisive evidence first. Longer
  input is accepted up to the model context, but Laya starts missing facts in the
  middle or at the end — without any error.
- Write requests in English.
- For `score`, pass `levels` (2-10 descriptions, lowest to highest) that name
  what each level means. Bare numbers and vague labels score poorly.
- Prefer `noul` over `score` for yes/no facts. Treat small score differences as
  noise, especially for relevance.
- An `input rejected` error means shorten `state`, use fewer options or split the
  request. Do not retry unchanged.
- A `WARNING` about the heuristic simulator (or `synthetic: true`) means no model
  judged this. Do not act on those numbers.

## Notes

- 100% offline-capable: no API key or GPU required. The deterministic heuristic
  backend answers when no model is reachable, never when input was rejected.
- If an MCP server is configured (see this plugin's `mcpServers` entry), prefer
  the equivalent `jev_*` tools over shelling out to the CLI.
- Full command/tool reference: `README.md` at the repo root.
