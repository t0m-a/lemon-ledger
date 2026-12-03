/**
 * Pluggable LLM provider adapter for Lemon Ledger.
 * Supports Cloudflare Workers AI (with automatic fallback model),
 * OpenAI-compatible HTTP endpoints, and Anthropic Messages API.
 */

import type { CompiledLedgerConfig } from "./config";
import type {
  Env,
  LlmChatOptions,
  LlmChatResult,
  LlmMessage,
  LlmProvider,
  LlmProviderName
} from "./types";
import { LEDGER_USER_AGENT } from "./version";

export const DEFAULT_WORKERS_AI_MODEL = "@cf/openai/gpt-oss-20b";
export const DEFAULT_WORKERS_AI_FALLBACK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const DEFAULT_OPENAI_COMPATIBLE_MODEL = "gpt-4o-mini";
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-20250514";
export const DEFAULT_ANTHROPIC_API_BASE = "https://api.anthropic.com";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 1024;

const JSON_MODE_SYSTEM_INSTRUCTION =
  "Respond with valid JSON only. Do not include markdown fences or explanatory prose.";

const SUPPORTED_PROVIDERS: ReadonlySet<string> = new Set<LlmProviderName>([
  "workers_ai",
  "openai_compatible",
  "anthropic"
]);

interface DynamicWorkersAiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateMessages(messages: LlmMessage[] | undefined): LlmMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("LlmProvider.chat requires at least one message");
  }
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content
  }));
}

function extractTextFromContentArray(parts: unknown[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      chunks.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    const partType = typeof part.type === "string" ? part.type : "";
    if (partType === "reasoning" || partType === "reasoning_text") {
      continue;
    }
    if (typeof part.text === "string") {
      chunks.push(part.text);
    }
  }
  return chunks.join("");
}

function extractOpenAiChoiceText(choices: unknown): string {
  if (!Array.isArray(choices) || choices.length === 0) {
    return "";
  }
  const first = choices[0];
  if (!isRecord(first)) return "";

  const message = first.message;
  if (isRecord(message)) {
    if (typeof message.content === "string") {
      return message.content;
    }
    if (Array.isArray(message.content)) {
      return extractTextFromContentArray(message.content);
    }
  }

  if (typeof first.text === "string") {
    return first.text;
  }

  return "";
}

function extractResponsesOutputText(output: unknown[]): string {
  const chunks: string[] = [];
  for (const item of output) {
    if (!isRecord(item)) continue;
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "reasoning" || itemType === "reasoning_text") {
      continue;
    }
    if (typeof item.text === "string") {
      chunks.push(item.text);
    }
    if (Array.isArray(item.content)) {
      chunks.push(extractTextFromContentArray(item.content));
    }
  }
  return chunks.join("");
}

/**
 * Extracts assistant text across all known Workers AI output formats:
 * raw string, `{ response }`, OpenAI `{ choices }`, Responses API
 * `{ output_text }` / `{ output }`, and nested `{ result }`.
 */
function extractWorkersAiText(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (!isRecord(raw)) {
    return "";
  }

  if (typeof raw.response === "string") {
    return raw.response;
  }
  if (raw.response !== null && raw.response !== undefined && typeof raw.response === "object") {
    try {
      return JSON.stringify(raw.response);
    } catch {
      return "";
    }
  }

  if (Array.isArray(raw.choices)) {
    const choiceText = extractOpenAiChoiceText(raw.choices);
    if (choiceText) return choiceText;
  }

  if (typeof raw.output_text === "string") {
    return raw.output_text;
  }

  if (Array.isArray(raw.output)) {
    const outputText = extractResponsesOutputText(raw.output);
    if (outputText) return outputText;
  }

  if (raw.result !== undefined) {
    return extractWorkersAiText(raw.result);
  }

  return "";
}

function isInsecureLlmBaseAllowed(env: Partial<Env>): boolean {
  const raw = env.ALLOW_INSECURE_LLM_BASE?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

function validateLlmApiBaseUrl(rawUrl: string, allowInsecure: boolean): string {
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("LLM_API_BASE must be a valid URL");
  }

  if (parsed.protocol === "https:") {
    return normalized;
  }
  if (parsed.protocol === "http:") {
    if (allowInsecure) {
      return normalized;
    }
    throw new Error(
      "LLM_API_BASE must use https:// (set ALLOW_INSECURE_LLM_BASE=true to allow http://)"
    );
  }
  throw new Error(
    `LLM_API_BASE uses unsupported protocol '${parsed.protocol}' (only https:// is permitted)`
  );
}

function normalizeOpenAiCompletionsUrl(apiBase: string, allowInsecure: boolean): string {
  const normalized = validateLlmApiBaseUrl(apiBase, allowInsecure);
  if (normalized.endsWith("/chat/completions")) {
    return normalized;
  }
  return `${normalized}/chat/completions`;
}

function normalizeAnthropicMessagesUrl(apiBase: string | undefined, allowInsecure: boolean): string {
  const rawBase = validateLlmApiBaseUrl(
    apiBase?.trim() || DEFAULT_ANTHROPIC_API_BASE,
    allowInsecure
  );
  if (rawBase.endsWith("/v1/messages")) {
    return rawBase;
  }
  if (rawBase.endsWith("/v1")) {
    return `${rawBase}/messages`;
  }
  return `${rawBase}/v1/messages`;
}

function buildUserAgent(config?: CompiledLedgerConfig): string {
  if (config?.instanceId) {
    return `${LEDGER_USER_AGENT} (${config.instanceId})`;
  }
  return LEDGER_USER_AGENT;
}

function createWorkersAiProvider(env: Env): LlmProvider {
  return {
    name: "workers_ai",
    async chat(options: LlmChatOptions): Promise<LlmChatResult> {
      const messages = validateMessages(options.messages);
      if (!env.AI || typeof env.AI.run !== "function") {
        throw new Error("Workers AI binding (env.AI) is required for workers_ai provider");
      }

      const primaryModel =
        options.modelOverride?.trim() || env.LLM_MODEL?.trim() || DEFAULT_WORKERS_AI_MODEL;
      const fallbackModel =
        env.LLM_FALLBACK_MODEL?.trim() || DEFAULT_WORKERS_AI_FALLBACK_MODEL;

      const payload: Record<string, unknown> = {
        messages
      };
      if (options.temperature !== undefined) {
        payload.temperature = options.temperature;
      }
      if (options.maxTokens !== undefined) {
        payload.max_tokens = options.maxTokens;
      }
      if (options.jsonMode) {
        payload.response_format = { type: "json_object" };
      }

      const aiRunner = env.AI as unknown as DynamicWorkersAiRunner;
      let primaryFailure = "empty response";

      try {
        const rawPrimary = await aiRunner.run(primaryModel, payload);
        const primaryText = extractWorkersAiText(rawPrimary).trim();
        if (primaryText.length > 0) {
          return {
            text: primaryText,
            provider: "workers_ai",
            model: primaryModel,
            usedFallback: false
          };
        }
      } catch (err) {
        primaryFailure = formatError(err);
      }

      if (fallbackModel && fallbackModel !== primaryModel) {
        try {
          const rawFallback = await aiRunner.run(fallbackModel, payload);
          const fallbackText = extractWorkersAiText(rawFallback).trim();
          if (fallbackText.length > 0) {
            return {
              text: fallbackText,
              provider: "workers_ai",
              model: fallbackModel,
              usedFallback: true
            };
          }
          throw new Error("empty response");
        } catch (fallbackErr) {
          throw new Error(
            `Workers AI failed on primary (${primaryModel}: ${primaryFailure}) and fallback (${fallbackModel}: ${formatError(fallbackErr)})`
          );
        }
      }

      throw new Error(`Workers AI failed on model ${primaryModel}: ${primaryFailure}`);
    }
  };
}

function createOpenAiCompatibleProvider(env: Env, userAgent: string): LlmProvider {
  return {
    name: "openai_compatible",
    async chat(options: LlmChatOptions): Promise<LlmChatResult> {
      const messages = validateMessages(options.messages);
      const apiBase = env.LLM_API_BASE?.trim();
      if (!apiBase) {
        throw new Error("LLM_API_BASE is required for openai_compatible provider");
      }
      const apiKey = env.LLM_API_KEY?.trim();
      if (!apiKey) {
        throw new Error("LLM_API_KEY is required for openai_compatible provider");
      }

      const model =
        options.modelOverride?.trim() || env.LLM_MODEL?.trim() || DEFAULT_OPENAI_COMPATIBLE_MODEL;
      const url = normalizeOpenAiCompletionsUrl(apiBase, isInsecureLlmBaseAllowed(env));

      const body: Record<string, unknown> = {
        model,
        messages
      };
      if (options.temperature !== undefined) {
        body.temperature = options.temperature;
      }
      if (options.maxTokens !== undefined) {
        body.max_tokens = options.maxTokens;
      }
      if (options.jsonMode) {
        body.response_format = { type: "json_object" };
      }

      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            "User-Agent": userAgent
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000)
        });
      } catch (err) {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          throw new Error(`OpenAI-compatible API request timed out after 30000ms for model ${model}`);
        }
        throw err;
      }

      if (!res.ok) {
        const errSnippet = (await res.text().catch(() => "")).slice(0, 500);
        throw new Error(
          `OpenAI-compatible API error (${res.status} ${res.statusText})${errSnippet ? `: ${errSnippet}` : ""}`
        );
      }

      const data = (await res.json()) as { choices?: unknown };
      const text = extractOpenAiChoiceText(data?.choices).trim();
      if (!text) {
        throw new Error(`OpenAI-compatible API returned empty response for model ${model}`);
      }

      return {
        text,
        provider: "openai_compatible",
        model,
        usedFallback: false
      };
    }
  };
}

function createAnthropicProvider(env: Env, userAgent: string): LlmProvider {
  return {
    name: "anthropic",
    async chat(options: LlmChatOptions): Promise<LlmChatResult> {
      const messages = validateMessages(options.messages);
      const apiKey = env.LLM_API_KEY?.trim();
      if (!apiKey) {
        throw new Error("LLM_API_KEY is required for anthropic provider");
      }

      const model =
        options.modelOverride?.trim() || env.LLM_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
      const url = normalizeAnthropicMessagesUrl(env.LLM_API_BASE, isInsecureLlmBaseAllowed(env));

      const systemParts: string[] = [];
      const conversationMessages: Array<{ role: "user" | "assistant"; content: string }> = [];

      for (const msg of messages) {
        if (msg.role === "system") {
          if (msg.content) {
            systemParts.push(msg.content);
          }
        } else {
          conversationMessages.push({
            role: msg.role,
            content: msg.content
          });
        }
      }

      let systemPrompt = systemParts.join("\n\n");
      if (options.jsonMode) {
        systemPrompt = systemPrompt
          ? `${systemPrompt}\n\n${JSON_MODE_SYSTEM_INSTRUCTION}`
          : JSON_MODE_SYSTEM_INSTRUCTION;
      }

      const finalMessages =
        conversationMessages.length > 0
          ? conversationMessages
          : [{ role: "user" as const, content: systemPrompt || "Continue." }];

      const body: Record<string, unknown> = {
        model,
        max_tokens: options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
        messages: finalMessages
      };
      if (systemPrompt) {
        body.system = systemPrompt;
      }
      if (options.temperature !== undefined) {
        body.temperature = options.temperature;
      }

      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": ANTHROPIC_API_VERSION,
            "User-Agent": userAgent
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000)
        });
      } catch (err) {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          throw new Error(`Anthropic API request timed out after 30000ms for model ${model}`);
        }
        throw err;
      }

      if (!res.ok) {
        const errSnippet = (await res.text().catch(() => "")).slice(0, 500);
        throw new Error(
          `Anthropic API error (${res.status} ${res.statusText})${errSnippet ? `: ${errSnippet}` : ""}`
        );
      }

      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };

      const text = Array.isArray(data?.content)
        ? data.content
            .filter((block) => block?.type === "text" && typeof block.text === "string")
            .map((block) => block.text)
            .join("")
            .trim()
        : "";

      if (!text) {
        throw new Error(`Anthropic API returned empty response for model ${model}`);
      }

      return {
        text,
        provider: "anthropic",
        model,
        usedFallback: false
      };
    }
  };
}

/**
 * Instantiates a pluggable LlmProvider adapter from Worker env bindings.
 * Defaults to `workers_ai` when `env.LLM_PROVIDER` is omitted or blank.
 */
export function createLlmProvider(env: Env, config?: CompiledLedgerConfig): LlmProvider {
  const rawProvider = (env.LLM_PROVIDER ?? "workers_ai").trim() || "workers_ai";
  if (!SUPPORTED_PROVIDERS.has(rawProvider)) {
    throw new Error(`Unsupported LLM_PROVIDER: ${rawProvider}`);
  }

  const provider = rawProvider as LlmProviderName;
  const userAgent = buildUserAgent(config);

  switch (provider) {
    case "workers_ai":
      return createWorkersAiProvider(env);
    case "openai_compatible":
      return createOpenAiCompatibleProvider(env, userAgent);
    case "anthropic":
      return createAnthropicProvider(env, userAgent);
  }
}
