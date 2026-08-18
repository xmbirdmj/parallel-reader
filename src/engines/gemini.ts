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

export interface GeminiConfig {
  apiKey: string;
  model: string;
  visionModel: string;
  temperature: number;
}

export class GeminiEngine implements TranslationEngine {
  readonly id = "gemini";

  constructor(private readonly cfg: GeminiConfig) {}

  get model(): string {
    return this.cfg.model;
  }

  supportsVision(): boolean {
    return true;
  }

  private async generate(
    contents: unknown,
    systemInstruction: string,
    opts: { maxTokens?: number; model?: string } = {}
  ): Promise<{ text: string; usage?: { input: number; output: number } }> {
    const model = opts.model ?? this.cfg.model;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(this.cfg.apiKey)}`;
    const body: Record<string, unknown> = {
      contents,
      systemInstruction: { parts: [{ text: systemInstruction }] },
      generationConfig: {
        temperature: this.cfg.temperature,
        maxOutputTokens: opts.maxTokens ?? 4096,
      },
    };
    const res = await postJson(url, {}, body);
    const parsed = parseLooseJson<Record<string, unknown>>(res.text);
    const candidates = parsed?.candidates as
      | { content?: { parts?: { text?: string }[] } }[]
      | undefined;
    const text = (candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("");
    if (!text.trim()) {
      throw new EngineError("Empty response from Gemini", res.status, true);
    }
    return { text, usage: extractUsage(parsed ?? {}) };
  }

  async translate(req: EngineRequest): Promise<EngineResponse> {
    const { text, usage } = await this.generate(
      [{ role: "user", parts: [{ text: translationUserPrompt(req) }] }],
      translationSystemPrompt(req.targetLang, req.glossarySection)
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
    const { text: out } = await this.generate(
      [{ role: "user", parts: [{ text }] }],
      dictionarySystemPrompt(targetLang)
    );
    const parsed = parseLooseJson<LookupResult>(out);
    if (!parsed || (parsed.kind !== "dict" && parsed.kind !== "translation")) {
      return { kind: "translation", text: out.trim() };
    }
    return parsed;
  }

  async visionTranslatePage(base64Png: string, pageNo: number, glossarySection?: string): Promise<VisionPageResult> {
    const { text } = await this.generate(
      [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/png", data: base64Png } },
            { text: `Transcribe and translate page ${pageNo} of the attached PDF.` },
          ],
        },
      ],
      visionPageSystemPrompt(glossarySection),
      { maxTokens: 8000, model: this.cfg.visionModel || undefined }
    );
    const parsed = parseLooseJson<VisionPageResult>(text);
    if (!parsed?.original || !parsed?.translation) {
      throw new EngineError(`Vision model returned malformed JSON for page ${pageNo}`, undefined, true);
    }
    return parsed;
  }
}
