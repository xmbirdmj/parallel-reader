import { App, Notice, TFile } from "obsidian";
import type { ParallelReaderSettings } from "../settings";
import type { TranslationEngine } from "../engines/types";
import { EngineError, isFatalEngineError } from "../engines/types";
import { unmaskText, validatePlaceholders, maskText } from "./masker";
import { glossaryPromptSection, loadGlossary, validateLeaveTerms, type Glossary } from "./glossary";
import { finalizeDoc, segment } from "./segmenter";
import { resolvePageMarkerRegex } from "./presets";
import { TranslationStore } from "./store";
import type { Block, SegmentedDoc, TranslationStoreData } from "./types";
import { estimateTokens, sleep } from "../util";
import { L } from "../i18n";

export interface TranslationPlan {
  file: TFile;
  doc: SegmentedDoc;
  glossary: Glossary;
  store: TranslationStoreData;
  pending: Block[];
  /** Pending blocks grouped into engine-sized batches (in document order). */
  batches: Block[][];
  estimate: { blocks: number; inChars: number; outChars: number };
}

export interface BatchFailure {
  file: TFile;
  indexes: number[];
  error: string;
}

export interface ProgressInfo {
  file: TFile;
  doneBlocks: number;
  totalBlocks: number;
  failed: number;
}

const TARGET_LANG = "Simplified Chinese";

/**
 * Orchestrates background translation for one document: batching, retries,
 * placeholder/term validation, incremental cache writes.
 */
export class DocumentTranslator {
  constructor(
    private readonly app: App,
    private readonly settings: ParallelReaderSettings,
    private readonly engine: TranslationEngine,
    private readonly storeManager: TranslationStore
  ) {}

  /** Segment + hash + diff against cache. No network calls. */
  async prepare(file: TFile): Promise<TranslationPlan> {
    const content = await this.app.vault.read(file);
    const markerRegex = resolvePageMarkerRegex(
      this.settings.pageMarkerPreset,
      this.settings.pageMarkerCustomRegex
    );
    const doc = await finalizeDoc(
      segment(file, content, markerRegex, this.settings.maskTargets)
    );
    const glossary = await loadGlossary(this.app, this.settings.glossaryPath, file, content);
    const store = await this.storeManager.initStore(
      file,
      this.engine.id,
      this.engine.model,
      glossary.hash,
      this.settings.pageMarkerPreset
    );
    const pending = TranslationStore.pendingBlocks(store, doc.blocks);
    const batches = packBatches(pending, this.settings.batchCharLimit, this.settings.batchBlockLimit);
    const inChars = pending.reduce((n, b) => n + b.masked.length, 0);
    return {
      file,
      doc,
      glossary,
      store,
      pending,
      batches,
      estimate: { blocks: pending.length, inChars, outChars: Math.round(inChars * 1.15) },
    };
  }

  /**
   * Translate all pending batches with a small worker pool. Returns failures
   * that survived retries. `shouldStop` is polled between batches so the
   * queue can pause.
   */
  async run(
    plan: TranslationPlan,
    opts: {
      onProgress?: (info: ProgressInfo) => void;
      shouldStop?: () => boolean;
      blockFilter?: (b: Block) => boolean;
    } = {}
  ): Promise<BatchFailure[]> {
    const failures: BatchFailure[] = [];
    const batches = opts.blockFilter
      ? plan.batches
          .map((b) => b.filter(opts.blockFilter!))
          .filter((b) => b.length > 0)
      : plan.batches;
    const total = batches.reduce((n, b) => n + b.length, 0);
    let done = 0;
    let cursor = 0;
    let fatalAbort: string | null = null;
    // Batches never cross page boundaries, so trailing context is tracked per page.
    const ctxByPage = new Map<number | null, string>();

    const worker = async (): Promise<void> => {
      for (;;) {
        if (opts.shouldStop?.() || fatalAbort) return;
        const i = cursor++;
        if (i >= batches.length) return;
        const batch = batches[i];
        const pageKey = batch[0]?.pageNo ?? null;
        try {
          ctxByPage.set(pageKey, await this.translateBatch(plan, batch, ctxByPage.get(pageKey) ?? ""));
        } catch (e) {
          if (isFatalEngineError(e)) {
            // Key/balance/quota problem: stop every worker instead of burning
            // retries on the remaining batches.
            fatalAbort = (e as Error).message;
            return;
          }
          const err =
            e instanceof EngineError ? e : new EngineError((e as Error).message ?? String(e), undefined, false);
          failures.push({ file: plan.file, indexes: batch.map((b) => b.index), error: err.message });
          for (const b of batch) {
            plan.store.blocks[String(b.index)] = {
              hash: b.hash,
              translated: "",
              status: "failed",
              error: err.message,
            };
          }
        }
        done += batch.length;
        opts.onProgress?.({
          file: plan.file,
          doneBlocks: done,
          totalBlocks: total,
          failed: failures.reduce((n, f) => n + f.indexes.length, 0),
        });
        try {
          await this.storeManager.save(plan.file, plan.store);
        } catch {
          // Cache write failures shouldn't abort the run; next batch retries the save.
        }
      }
    };

    const concurrency = Math.max(1, Math.min(this.settings.concurrency, batches.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (fatalAbort && failures.length === 0) {
      throw new EngineError(fatalAbort, undefined, false);
    }
    return failures;
  }

  /** Translate one batch with validation retries. Returns the new trailing context. */
  private async translateBatch(plan: TranslationPlan, batch: Block[], prevCtx: string): Promise<string> {
    const glossarySection = glossaryPromptSection(plan.glossary.entries);
    let lastError: Error | null = null;
    const maskedItems = batch.map((b) => ({ index: b.index, text: b.masked }));

    for (let attempt = 1; attempt <= this.settings.maxRetries; attempt++) {
      if (attempt > 1) {
        await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
      }
      try {
        const res = await this.engine.translate({
          items: maskedItems,
          context: prevCtx || undefined,
          glossarySection: glossarySection || undefined,
          targetLang: TARGET_LANG,
        });

        // Validate + unmask every block.
        const outCtx: string[] = [];
        let anyInvalid = false;
        for (const block of batch) {
          const translated = res.translations[block.index];
          if (typeof translated !== "string" || !translated.trim()) {
            lastError = new EngineError(`Block ${block.index}: engine omitted this block`, undefined, true);
            anyInvalid = true;
            break;
          }
          // Re-mask to get this block's placeholder map.
          const { map } = maskText(block.raw, this.settings.maskTargets);
          const validation = validatePlaceholders(translated, map);
          if (validation.missing.length > 0) {
            lastError = new EngineError(
              `Block ${block.index}: placeholder(s) ${validation.missing.join(", ")} were dropped`,
              undefined,
              true
            );
            anyInvalid = true;
            break;
          }
          const restored = unmaskText(translated, map)
            .split(/⟦[A-Za-z]\d+⟧/)
            .join(""); // strip hallucinated unknown tokens
          const leaveViolations = validateLeaveTerms(block.masked, restored, plan.glossary.entries);
          if (leaveViolations.length > 0 && attempt < this.settings.maxRetries) {
            lastError = new EngineError(
              `Block ${block.index}: LEAVE term(s) ${leaveViolations.join(", ")} were translated`,
              undefined,
              true
            );
            anyInvalid = true;
            break;
          }
          plan.store.blocks[String(block.index)] = {
            hash: block.hash,
            translated: restored,
            status: leaveViolations.length > 0 ? "warn" : "ok",
            updatedAt: Date.now(),
          };
          outCtx.push(restored);
        }
        if (!anyInvalid) {
          return outCtx.slice(-this.settings.contextBlocks).join("\n\n");
        }
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
        if (e instanceof EngineError && !e.retryable) break;
      }
    }
    throw lastError ?? new EngineError("Translation failed", undefined, false);
  }

  /** Cost preview line for the confirmation modal. */
  static estimateLine(plan: TranslationPlan): string {
    const pagePart = plan.doc.hasPageMarkers ? `${plan.doc.pages.length} pages` : "whole document";
    return `${plan.estimate.blocks} block(s) across ${pagePart} — approx. ${estimateTokens(
      plan.estimate.inChars
    ).toLocaleString()} in + ${estimateTokens(plan.estimate.outChars).toLocaleString()} out tokens.`;
  }
}

/** Group pending blocks into engine-sized batches, never crossing page boundaries. */
export function packBatches(blocks: Block[], charLimit: number, blockLimit: number): Block[][] {
  const batches: Block[][] = [];
  let current: Block[] = [];
  let chars = 0;
  let lastPage: number | null | undefined;
  for (const b of blocks) {
    if (
      current.length > 0 &&
      (chars + b.masked.length > charLimit ||
        current.length >= blockLimit ||
        lastPage !== undefined && b.pageNo !== lastPage)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(b);
    chars += b.masked.length;
    lastPage = b.pageNo;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** Show a concise completion notice. */
export function notifyDone(failures: BatchFailure[]): void {
  if (failures.length === 0) {
    new Notice(L("PageSync Translate: translation finished.", "PageSync Translate：翻译完成。"));
  } else {
    const blocks = failures.reduce((n, f) => n + f.indexes.length, 0);
    new Notice(L(`PageSync Translate: finished with ${blocks} failed block(s). Open the queue modal to retry.`, `PageSync Translate：完成，${blocks} 个段落失败。可打开队列面板重试。`), 8000);
  }
}
