import { requestUrl } from "obsidian";
import { EngineError } from "./types";

export interface HttpResult {
  status: number;
  text: string;
}

/** POST JSON via Obsidian's requestUrl (avoids CORS, works on mobile). */
export async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<HttpResult> {
  let res;
  try {
    res = await requestUrl({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      throw: false,
    });
  } catch (e) {
    throw new EngineError(`Network error contacting ${new URL(url).host}: ${(e as Error).message}`, undefined, true);
  }
  if (res.status >= 200 && res.status < 300) {
    return { status: res.status, text: res.text };
  }
  const retryable = res.status === 429 || res.status >= 500;
  let detail = res.text ?? "";
  try {
    const j = res.json;
    if (j?.error?.message) detail = j.error.message;
    else if (j?.message) detail = j.message;
  } catch {
    /* text is fine */
  }
  throw new EngineError(`HTTP ${res.status}: ${detail.slice(0, 300)}`, res.status, retryable);
}

/** Extract an error message from a failed JSON body. */
export function extractUsage(body: Record<string, unknown>): { input: number; output: number } | undefined {
  const b = body as {
    usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  if (b.usage) {
    return {
      input: b.usage.prompt_tokens ?? b.usage.input_tokens ?? 0,
      output: b.usage.completion_tokens ?? b.usage.output_tokens ?? 0,
    };
  }
  if (b.usageMetadata) {
    return {
      input: b.usageMetadata.promptTokenCount ?? 0,
      output: b.usageMetadata.candidatesTokenCount ?? 0,
    };
  }
  return undefined;
}
