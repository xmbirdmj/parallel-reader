import { App, Notice, TFile, normalizePath } from "obsidian";
import type { SegmentedDoc, TranslationStoreData } from "./core/types";

export interface ExportOptions {
  /** Keep the original page markers (as %% comments) in the output. */
  includePageMarkers: boolean;
  /** Style for the original block: "plain" or "quote" (interleaved mode only). */
  originalStyle: "plain" | "quote";
  /** "interleaved" = original + translation; "translation-only" = clean translated copy. */
  mode: "interleaved" | "translation-only";
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptions = {
  includePageMarkers: true,
  originalStyle: "quote",
  mode: "interleaved",
};

/**
 * Generate a bilingual markdown document from the translation cache:
 * interleaved (original block + translation) or translation-only.
 */
export async function exportBilingualDoc(
  app: App,
  doc: SegmentedDoc,
  store: TranslationStoreData,
  options: ExportOptions
): Promise<TFile | null> {
  const parts: string[] = [];

  if (doc.frontmatter) parts.push(doc.frontmatter.trimEnd());

  let missing = 0;

  if (options.mode === "translation-only") {
    // Clean translated copy; untranslated paragraphs are skipped and counted.
    const emitTranslation = (pageIdx: number | null, blockIdx: number | null) => {
      void pageIdx;
      if (blockIdx === null) return null;
      const stored = store.blocks[String(blockIdx)];
      if (stored && (stored.status === "ok" || stored.status === "warn")) return stored.translated;
      return null;
    };
    if (store.mode === "page") {
      for (let i = 0; i < doc.pages.length; i++) {
        const page = doc.pages[i];
        if (options.includePageMarkers && page.pageNo !== null) parts.push(`%% [p.${page.pageNo}] %%`);
        const stored = store.blocks[String(i)];
        const translated = stored && (stored.status === "ok" || stored.status === "warn") ? stored.translated : "";
        if (translated.trim()) parts.push(translated);
        else missing++;
      }
    } else {
      for (const page of doc.pages) {
        if (options.includePageMarkers && page.pageNo !== null) parts.push(`%% [p.${page.pageNo}] %%`);
        for (const block of page.blocks) {
          if (!block.translatable) {
            parts.push(block.raw); // formulas and code stay
            continue;
          }
          const translated = emitTranslation(null, block.index);
          if (translated) {
            parts.push(translated);
          } else {
            missing++;
          }
        }
      }
    }
  } else if (store.mode === "page") {
    // Page-granular export for PDF vision imports.
    for (let i = 0; i < doc.pages.length; i++) {
      const page = doc.pages[i];
      if (options.includePageMarkers && page.pageNo !== null) {
        parts.push(`%% [p.${page.pageNo}] %%`);
      }
      const original = page.blocks.map((b) => b.raw).join("\n\n");
      const stored = store.blocks[String(i)];
      const translated = stored && (stored.status === "ok" || stored.status === "warn") ? stored.translated : "";
      parts.push(applyStyle(original, options.originalStyle));
      if (translated.trim()) {
        parts.push(translated);
      } else {
        missing++;
      }
    }
  } else {
    for (const page of doc.pages) {
      if (options.includePageMarkers && page.pageNo !== null) {
        parts.push(`%% [p.${page.pageNo}] %%`);
      }
      for (const block of page.blocks) {
        if (!block.translatable) {
          parts.push(block.raw);
          continue;
        }
        const stored = store.blocks[String(block.index)];
        const translated =
          stored && stored.hash === block.hash && (stored.status === "ok" || stored.status === "warn")
            ? stored.translated
            : null;
        if (!translated) {
          missing++;
          parts.push(applyStyle(block.raw, options.originalStyle));
          continue;
        }
        parts.push(applyStyle(block.raw, options.originalStyle));
        parts.push(translated);
      }
    }
  }

  const content = parts.filter((p) => p.trim().length > 0).join("\n\n") + "\n";
  const suffix = options.mode === "translation-only" ? " 译文" : " 双语对照";
  const outPath = normalizePath(
    `${doc.file.parent?.path ? doc.file.parent.path + "/" : ""}${doc.file.basename}${suffix}.md`
  );

  const existing = app.vault.getFileByPath(outPath);
  if (existing) {
    await app.vault.process(existing, () => content);
  } else {
    await app.vault.create(outPath, content);
  }
  if (missing > 0) {
    new Notice(
      options.mode === "translation-only"
        ? `Exported; ${missing} untranslated block(s) were skipped.`
        : `Exported with ${missing} untranslated block(s) left in original form.`
    );
  } else {
    new Notice("Export complete.");
  }
  return existing ?? app.vault.getFileByPath(outPath) ?? null;
}

function applyStyle(raw: string, style: "plain" | "quote"): string {
  if (style === "quote") {
    return raw
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  }
  return raw;
}
