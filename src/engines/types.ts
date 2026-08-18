/** Engine-agnostic request/response types. */

export interface EngineRequest {
  /** Blocks to translate, in order. */
  items: { index: number; text: string }[];
  /** Read-only trailing context from the previous batch. */
  context?: string;
  /** Glossary prompt section (already rendered). */
  glossarySection?: string;
  /** Target language, e.g. "Simplified Chinese". */
  targetLang: string;
}

export interface EngineResponse {
  /** index -> translated text. */
  translations: Record<number, string>;
  /** Raw token usage if the provider reports it. */
  usage?: { input: number; output: number };
}

export interface DictSense {
  pos: string;
  def: string;
}

export interface DictEntry {
  kind: "dict";
  term: string;
  phonetic?: string;
  senses: DictSense[];
  examples?: { en: string; zh: string }[];
}

export interface LookupTranslation {
  kind: "translation";
  text: string;
}

export type LookupResult = DictEntry | LookupTranslation;

export interface VisionPageResult {
  /** Markdown transcription of the page (formulas as $$LaTeX$$). */
  original: string;
  /** Chinese translation aligned with the transcription's paragraphs. */
  translation: string;
}

/** Capability-aware translation engine. */
export interface TranslationEngine {
  readonly id: string;
  readonly model: string;
  /** True when the configured model accepts images (PDF vision import). */
  supportsVision(): boolean;
  translate(req: EngineRequest): Promise<EngineResponse>;
  lookup(text: string, targetLang: string): Promise<LookupResult>;
  visionTranslatePage(base64Png: string, pageNo: number, glossarySection?: string): Promise<VisionPageResult>;
}

export class EngineError extends Error {
  constructor(
    message: string,
    /** HTTP status when the request reached the server. */
    public readonly status?: number,
    /** True when retrying the same request could plausibly succeed. */
    public readonly retryable: boolean = true
  ) {
    super(message);
    this.name = "EngineError";
  }
}

/**
 * Fatal engine errors: wrong key, no balance/quota, no permission — retrying
 * more pages just repeats the same failure (and the same notice).
 */
export function isFatalEngineError(e: unknown): boolean {
  if (!(e instanceof EngineError)) return false;
  if (!e.retryable) return true;
  return /余额|balance|insufficient|quota|exceed|arrear|unauthorized|forbidden|invalid[ _-]?(api[ _-]?key)?|api[ _-]?key|权限|401|402|403/i.test(
    e.message
  );
}
