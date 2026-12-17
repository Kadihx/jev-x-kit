/**
 * System-1 on Ollama.
 *
 * Decision models (capability `decision`, e.g. Laya) answer on
 * `POST /v1/systemone` — the TypeSafe protocol with a few limits of its own:
 * `state` must be non-empty, at most 64 questions per call, 10 score levels,
 * and for Laya a small "head" budget (instructions + options) that the server
 * truncates WITHOUT an error. This module enforces those limits up front.
 * Chat models keep using the OpenAI-compatible backend.
 */

import { BackendError, InputRejectedError } from "../errors.js";
import { clamp, round } from "../text.js";
import type { ChoiceResult, JevRequest, JevResult, ScoreResult } from "../types.js";
import { NativeJevBackend } from "./typesafe-native.js";

export const DEFAULT_SCORE_LEVELS = ["very low", "low", "medium", "high", "very high"];
const MAX_QUESTIONS_PER_CALL = 64;
const MAX_SCORE_LEVELS = 10;
/** Measured, not documented: an option is cut at ~48 tokens; 44 leaves a margin for the estimate. */
const MAX_OPTION_TOKENS = 44;
/** Head tokens taken by the template itself (type word, markers, noul defaults). */
const HEAD_OVERHEAD_TOKENS = 20;
/** `state` is mandatory; a neutral filler beats repeating the question. */
const NO_STATE = "n/a";

export interface OllamaModelInfo {
  name: string;
  capabilities: string[];
  contextLength: number | undefined;
  /** Shared budget for instructions + options, when the model declares one. */
  headTokens: number | undefined;
}

export function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

async function getJson(url: string, timeoutMs: number, body?: unknown): Promise<unknown> {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export async function inspectModel(baseUrl: string, model: string): Promise<OllamaModelInfo | null> {
  const shown = (await getJson(`${ollamaRoot(baseUrl)}/api/show`, 3000, { model })) as {
    capabilities?: string[];
    serving_context_length?: number;
    model_info?: Record<string, unknown>;
  } | null;
  if (!shown) return null;
  const info = Object.entries(shown.model_info ?? {});
  const numberAt = (suffix: string): number | undefined => {
    const value = info.find(([key]) => key.endsWith(suffix))?.[1];
    return typeof value === "number" ? value : undefined;
  };
  return {
    name: model,
    capabilities: shown.capabilities ?? [],
    contextLength: shown.serving_context_length ?? numberAt(".context_length"),
    headTokens: numberAt(".decision.max_head_tokens"),
  };
}

/** The local decision model with the largest serving context (ties: by name). */
export async function findDecisionModel(baseUrl: string): Promise<OllamaModelInfo | null> {
  const tags = (await getJson(`${ollamaRoot(baseUrl)}/api/tags`, 1500)) as {
    models?: Array<{ name: string; capabilities?: string[]; remote_host?: string }>;
  } | null;
  const names = (tags?.models ?? [])
    .filter((m) => !m.remote_host && m.capabilities?.includes("decision"))
    .map((m) => m.name)
    .sort();
  const infos = (await Promise.all(names.map((name) => inspectModel(baseUrl, name)))).filter(
    (info): info is OllamaModelInfo => info !== null,
  );
  return infos.sort((a, b) => (b.contextLength ?? 0) - (a.contextLength ?? 0))[0] ?? null;
}

/** Deliberately pessimistic: there is no client-side tokenizer. */
export function estimateHeadTokens(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(Math.ceil(text.length / 3), Math.ceil(words * 1.3));
}

function usageNotes(info: OllamaModelInfo): string {
  const head = info.headTokens
    ? ` Keep question + all options under about ${info.headTokens - HEAD_OVERHEAD_TOKENS} tokens and each option under ${MAX_OPTION_TOKENS}.` +
      ` A long "state" is accepted but facts in its middle or end get missed: put the decisive evidence first,` +
      ` keep it under about 800 tokens and split longer material.`
    : "";
  return (
    `Active System-1 model: ${info.name} (decision model, context ${info.contextLength ?? "unknown"} tokens).` +
    ` Put data (text, code, logs) in "state" and keep "question" short.${head}` +
    ` Score takes 2-${MAX_SCORE_LEVELS} "levels", lowest to highest; specific descriptions give much better scores.` +
    ` Noul is more reliable than score for yes/no facts. Write requests in English.` +
    ` Oversized input is an error: shorten it and retry.`
  );
}

export class OllamaDecisionBackend extends NativeJevBackend {
  readonly usageNotes: string;

  constructor(
    private readonly info: OllamaModelInfo,
    private readonly url: string,
    concurrency?: number,
  ) {
    super({
      baseUrl: `${ollamaRoot(url)}/v1`,
      model: info.name,
      concurrency,
      timeoutMs: 30_000,
      pricePerMillionUsd: 0,
      maxQuestionsPerCall: MAX_QUESTIONS_PER_CALL,
      meta: { id: "ollama_local", label: `Ollama ${info.name} (/v1/systemone)`, local: true },
    });
    this.usageNotes = usageNotes(info);
  }

  override async health(): Promise<boolean> {
    return (await inspectModel(this.url, this.info.name)) !== null;
  }

  override async batch(requests: JevRequest[]): Promise<JevResult[]> {
    const prepared = requests.map((request) => {
      this.checkLimits(request);
      return { ...request, state: request.state?.trim() ? request.state : NO_STATE };
    });
    return super.batch(prepared);
  }

  protected override httpError(status: number, url: string, detail: string): BackendError {
    if (status !== 400 && status !== 413) return super.httpError(status, url, detail);
    const hint = /context length/i.test(detail)
      ? ` Model context is ${this.info.contextLength ?? "unknown"} tokens: shorten "state" or raise num_ctx.`
      : "";
    return new InputRejectedError(this.meta.id, `${detail.slice(0, 300)}${hint}`);
  }

  protected override buildQuestion(request: JevRequest): Record<string, unknown> {
    if (request.kind === "choice") {
      // Bare labels: repeating the key as its own description wastes the budget.
      const criteria = Object.fromEntries(request.options.map((option) => [option, null]));
      return { type: "choice", instructions: request.question, criteria };
    }
    if (request.kind === "score") {
      return { type: "score", instructions: request.question, criteria: request.levels ?? DEFAULT_SCORE_LEVELS };
    }
    return { type: "noul", instructions: request.question };
  }

  protected override parseAnswer(...args: Parameters<NativeJevBackend["parseAnswer"]>): JevResult {
    const [request, answer] = args;
    const result = super.parseAnswer(...args);
    if (result.kind === "choice") {
      // The gatekeeper thresholds expect top-1 probability, not Ollama's entropy measure.
      return { ...result, confidence: result.probabilities[result.selectedIndex] ?? 0 } satisfies ChoiceResult;
    }
    if (result.kind === "score" && request.kind === "score") {
      const top = (request.levels ?? DEFAULT_SCORE_LEVELS).length - 1;
      const position = Number(answer.score) / top;
      return {
        ...result,
        score: round(clamp(result.min + position * (result.max - result.min), result.min, result.max), 3),
      } satisfies ScoreResult;
    }
    return result;
  }

  private checkLimits(request: JevRequest): void {
    const reject = (detail: string): never => {
      throw new InputRejectedError(this.meta.id, detail);
    };
    let options: string[] = [];
    if (request.kind === "choice") {
      options = request.options;
      if (options.some((o) => !o.trim()) || new Set(options).size !== options.length) {
        reject("choice options must be non-blank and unique");
      }
    } else if (request.kind === "score") {
      options = request.levels ?? DEFAULT_SCORE_LEVELS;
      if (options.length < 2 || options.length > MAX_SCORE_LEVELS) {
        reject(`score takes 2-${MAX_SCORE_LEVELS} levels (got ${options.length})`);
      }
    }

    const budget = this.info.headTokens;
    if (!budget) return;
    const long = options.find((o) => estimateHeadTokens(o) > MAX_OPTION_TOKENS);
    if (long !== undefined) {
      reject(`option "${long.slice(0, 60)}..." exceeds about ${MAX_OPTION_TOKENS} tokens and would be cut silently`);
    }
    // +1 per option for its marker token.
    const head = estimateHeadTokens(request.question) + options.reduce((sum, o) => sum + estimateHeadTokens(o) + 1, 0);
    if (head > budget - HEAD_OVERHEAD_TOKENS) {
      reject(
        `question + options are about ${head} tokens, limit ${budget - HEAD_OVERHEAD_TOKENS}; ` +
          `the model would cut them silently. Move data into "state" or use fewer options`,
      );
    }
  }
}
