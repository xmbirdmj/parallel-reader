import { parseLooseJson } from "../util";
import {
  dictionarySystemPrompt,
  translationSystemPrompt,
  translationUserPrompt,
  visionPageSystemPrompt,
} from "./prompt";
import { EngineError, type EngineRequest, type EngineResponse, type LookupResult, type TranslationEngine, type VisionPageResult } from "./types";
import { extractUsage, postJson } from "./http";

export interface OpenAiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  visionModel: string;
  temperature: number;
}

/**
 * Works with OpenAI, DeepSeek, Moonshot Kimi, Zhipu, Ollama and any other
 * /chat/completions-compatible endpoint.
 */
export class OpenAiCompatEngine implements TranslationEngine {
  readonly id = "openai";

  constructor(private readonly cfg: OpenAiConfig) {}

  get model(): string {
    return this.cfg.model;
  }

  supportsVision(): boolean {
    return true; // Modern OpenAI-compatible models accept image parts; failures surface with a clear message.
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.cfg.apiKey}` };
  }

  private async chat(
    messages: unknown[],
    opts: { maxTokens?: number; model?: string } = {}
  ): Promise<{ content: string; usage?: { input: number; output: number }; finishReason?: string }> {
    const body: Record<string, unknown> = {
      model: opts.model ?? this.cfg.model,
      messages,
      temperature: this.cfg.temperature,
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    const res = await postJson(`${this.cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, this.headers(), body);
    const parsed = parseLooseJson<Record<string, unknown>>(res.text);
    const choices = parsed?.choices as { message?: { content?: string }; finish_reason?: string }[] | undefined;
    const content = choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new EngineError("Empty response from engine", res.status, true);
    }
    return { content, usage: extractUsage(parsed ?? {}), finishReason: choices?.[0]?.finish_reason };
  }

  async translate(req: EngineRequest): Promise<EngineResponse> {
    const { content, usage } = await this.chat([
      { role: "system", content: translationSystemPrompt(req.targetLang, req.glossarySection) },
      { role: "user", content: translationUserPrompt(req) },
    ]);
    const parsed = parseLooseJson<{ blocks?: Record<string, string> }>(content);
    if (!parsed?.blocks) {
      throw new EngineError("Engine did not return the expected {blocks:{...}} JSON", undefined, true);
    }
    const translations: Record<number, string> = {};
    for (const [k, v] of Object.entries(parsed.blocks)) {
      const idx = parseInt(k, 10);
      if (!Number.isNaN(idx) && typeof v === "string") translations[idx] = v;
    }
    return { translations, usage };
  }

  async lookup(text: string, targetLang: string): Promise<LookupResult> {
    const { content } = await this.chat([
      { role: "system", content: dictionarySystemPrompt(targetLang) },
      { role: "user", content: text },
    ]);
    const parsed = parseLooseJson<LookupResult>(content);
    if (!parsed || (parsed.kind !== "dict" && parsed.kind !== "translation")) {
      return { kind: "translation", text: content.trim() };
    }
    return parsed;
  }

  async visionTranslatePage(base64Png: string, pageNo: number, glossarySection?: string): Promise<VisionPageResult> {
    const res = await this.chat(
      [
        { role: "system", content: visionPageSystemPrompt(glossarySection) },
        {
          role: "user",
          content: [
            { type: "text", text: `Transcribe and translate page ${pageNo} of the attached PDF.` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${base64Png}` } },
          ],
        },
      ],
      { maxTokens: 8000, model: this.cfg.visionModel || undefined }
    );
    const parsed = parseLooseJson<VisionPageResult>(res.content);
    if (!parsed?.original || !parsed?.translation) {
      if (res.finishReason === "length") {
        throw new EngineError(
          `Page ${pageNo}: output truncated by the max-tokens limit — page too dense for one call`,
          undefined,
          false
        );
      }
      throw new EngineError(`Vision model returned malformed JSON for page ${pageNo}`, undefined, true);
    }
    return parsed;
  }
}
