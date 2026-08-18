import { parseLooseJson } from "../util";
import {
  dictionarySystemPrompt,
  translationSystemPrompt,
  translationUserPrompt,
  visionPageSystemPrompt,
} from "./prompt";
import {
  EngineError,
  type EngineRequest,
  type EngineResponse,
  type LookupResult,
  type TranslationEngine,
  type VisionPageResult,
} from "./types";
import { extractUsage, postJson } from "./http";

export interface AnthropicConfig {
  apiKey: string;
  model: string;
  visionModel: string;
  temperature: number;
}

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export class AnthropicEngine implements TranslationEngine {
  readonly id = "anthropic";

  constructor(private readonly cfg: AnthropicConfig) {}

  get model(): string {
    return this.cfg.model;
  }

  supportsVision(): boolean {
    return true;
  }

  private async chat(
    system: string,
    content: unknown,
    opts: { maxTokens?: number; model?: string } = {}
  ): Promise<{ text: string; usage?: { input: number; output: number } }> {
    const body: Record<string, unknown> = {
      model: opts.model ?? this.cfg.model,
      system,
      max_tokens: opts.maxTokens ?? 4096,
      temperature: this.cfg.temperature,
      messages: [{ role: "user", content }],
    };
    const res = await postJson(
      ANTHROPIC_URL,
      { "x-api-key": this.cfg.apiKey, "anthropic-version": "2023-06-01" },
      body
    );
    const parsed = parseLooseJson<Record<string, unknown>>(res.text);
    const blocks = parsed?.content as { type?: string; text?: string }[] | undefined;
    const text = (blocks ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    if (!text.trim()) {
      throw new EngineError("Empty response from Anthropic", res.status, true);
    }
    return { text, usage: extractUsage(parsed ?? {}) };
  }

  async translate(req: EngineRequest): Promise<EngineResponse> {
    const { text, usage } = await this.chat(
      translationSystemPrompt(req.targetLang, req.glossarySection),
      translationUserPrompt(req)
    );
    const parsed = parseLooseJson<{ blocks?: Record<string, string> }>(text);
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
    const { text: out } = await this.chat(dictionarySystemPrompt(targetLang), text);
    const parsed = parseLooseJson<LookupResult>(out);
    if (!parsed || (parsed.kind !== "dict" && parsed.kind !== "translation")) {
      return { kind: "translation", text: out.trim() };
    }
    return parsed;
  }

  async visionTranslatePage(base64Png: string, pageNo: number, glossarySection?: string): Promise<VisionPageResult> {
    const { text } = await this.chat(
      visionPageSystemPrompt(glossarySection),
      [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: base64Png },
        },
        { type: "text", text: `Transcribe and translate page ${pageNo} of the attached PDF.` },
      ],
      { maxTokens: 8000, model: this.cfg.visionModel || undefined }
    );
    const parsed = parseLooseJson<VisionPageResult>(text);
    if (!parsed?.original || !parsed?.translation) {
      throw new EngineError(`Vision model returned malformed JSON for page ${pageNo}`, undefined, true);
    }
    return parsed;
  }
}
