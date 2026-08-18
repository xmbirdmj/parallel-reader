import { App, Notice, TFile, normalizePath } from "obsidian";
import * as pdfjsLib from "pdfjs-dist/build/pdf.js";
import * as pdfjsWorkerModule from "pdfjs-dist/build/pdf.worker.js";
import type { ParallelReaderPlugin } from "../main";
import { EngineError, isFatalEngineError, type TranslationEngine } from "../engines/types";
import { glossaryPromptSection, loadGlossary } from "../core/glossary";
import { sha256, sleep } from "../util";
import type { TranslationStoreData } from "../core/types";
import { TranslationStore } from "../core/store";
import { L } from "../i18n";

// pdf.js parses on the main thread (Obsidian's CSP blocks blob:-URL workers).
// The main-thread handler is read from globalThis.pdfjsWorker — a global that
// Obsidian's own PDF viewer ALSO reads, so it must only exist for the
// synchronous PDFWorker constructor call below. Never leave it set.
type PdfWorkerLike = { destroy(): void };
let ourGlobalHandler: unknown = null;

function createScopedWorker(): PdfWorkerLike {
  const g = globalThis as { pdfjsWorker?: unknown };
  const saved = g.pdfjsWorker;
  g.pdfjsWorker = pdfjsWorkerModule;
  ourGlobalHandler = pdfjsWorkerModule;
  try {
    const lib = pdfjsLib as unknown as {
      PDFWorker: new (opts: { name?: string }) => PdfWorkerLike;
    };
    return new lib.PDFWorker({ name: "pagesync-translate-pdf" });
  } finally {
    if (saved === undefined) delete g.pdfjsWorker;
    else g.pdfjsWorker = saved;
  }
}

/** Remove our handler from the global if it is somehow still set (plugin unload). */
export function cleanupPdfWorkerGlobal(): void {
  const g = globalThis as { pdfjsWorker?: unknown };
  if (ourGlobalHandler !== null && g.pdfjsWorker === ourGlobalHandler) {
    delete g.pdfjsWorker;
    ourGlobalHandler = null;
  }
}

/** Minimal structural types for the pdf.js objects we use. */
interface PdfPageLike {
  getViewport(opts: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: unknown[] }>;
  render(opts: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
  cleanup(): void;
}
interface PdfDocumentLike {
  numPages: number;
  getPage(n: number): Promise<PdfPageLike>;
}

export type PdfMode = "text" | "vision";

export interface PdfImportResult {
  mdFile: TFile;
  store?: TranslationStoreData;
}

/** Symbols that suggest the text layer contains typeset math (extraction will be lossy). */
const MATH_GLYPHS = /[∑∫√∞≤≥±≠≈∂∇∈∀∃⊕⊗⨁⨂²³¹⁰⁴⁵⁶⁷⁸⁹₀-₉]/g;

/** Import a PDF as a page-marked markdown file; vision mode also fills the translation cache. */
export async function importPdf(
  app: App,
  plugin: ParallelReaderPlugin,
  pdfFile: TFile,
  mode: PdfMode,
  onProgress?: (page: number, total: number) => void,
  /** Called before any LLM spend; return false to abort. */
  confirm?: (pages: number, mode: PdfMode) => Promise<boolean>
): Promise<PdfImportResult> {
  const worker = createScopedWorker();
  const data = await app.vault.readBinary(pdfFile);
  let pdf: PdfDocumentLike;
  try {
    pdf = await pdfjsLib.getDocument({ data: new Uint8Array(data), worker }).promise;
  } catch (e) {
    (worker as PdfWorkerLike).destroy();
    throw e;
  }
  const total = pdf.numPages;

  if (confirm && !(await confirm(total, mode))) {
    throw new EngineError(L("Import cancelled before start.", "导入在开始前已取消。"), undefined, false);
  }

  const engine: TranslationEngine = plugin.getEngine();
  if (mode === "vision" && !engine.supportsVision()) {
    throw new Error("The configured engine cannot accept images. Pick a vision-capable model.");
  }
  const glossary = await loadGlossary(app, plugin.settings.glossaryPath, null, "");
  const glossarySection = glossaryPromptSection(glossary.entries);

  const originals: string[] = [];
  const translations: string[] = [];

  // Sequential per page (rendering is the bottleneck; LLM calls go through a
  // small pipeline below in vision mode).
  const visionTasks: { pageNo: number; base64: string }[] = [];
  for (let p = 1; p <= total; p++) {
    if (plugin.pdfImportAbort) {
      throw new EngineError(L("Import cancelled.", "导入已取消。"), undefined, false);
    }
    const page = await pdf.getPage(p);
    if (mode === "text") {
      originals.push(await extractPageText(page));
      onProgress?.(p, total);
    } else {
      visionTasks.push({ pageNo: p, base64: await renderPagePng(page, plugin.settings.pdfImageScale) });
    }
    page.cleanup();
  }

  if (mode === "vision") {
    // Pre-flight: one tiny request before rendering 88 pages. Fatal errors
    // (no balance / wrong key / model not covered) abort with a single notice.
    await preflightVision(engine);
    const results = new Map<number, { original: string; translation: string }>();
    let fatalAbort: string | null = null;
    const errorCounts = new Map<string, number>();
    let cursor = 0;
    const workers = Array.from({ length: Math.max(1, plugin.settings.concurrency) }, async () => {
      while (cursor < visionTasks.length) {
        if (fatalAbort || plugin.pdfImportAbort) return;
        const task = visionTasks[cursor++];
        // Per-page retries with backoff — transient rate limits and timeouts
        // shouldn't permanently fail a page.
        let lastErr: Error | null = null;
        for (let attempt = 1; attempt <= plugin.settings.maxRetries; attempt++) {
          if (fatalAbort || plugin.pdfImportAbort) return;
          if (attempt > 1) await sleep(Math.min(15000, 1000 * 2 ** (attempt - 1)));
          try {
            results.set(
              task.pageNo,
              await engine.visionTranslatePage(task.base64, task.pageNo, glossarySection || undefined)
            );
            lastErr = null;
            break;
          } catch (e) {
            const msg = (e as Error).message ?? String(e);
            if (isFatalEngineError(e) || isFatalEngineError(new EngineError(msg, undefined, true))) {
              fatalAbort = msg;
              return;
            }
            lastErr = e as Error;
          }
        }
        if (lastErr) {
          const msg = (lastErr as Error).message ?? String(lastErr);
          errorCounts.set(msg, (errorCounts.get(msg) ?? 0) + 1);
          results.set(task.pageNo, {
            original: `> [!warning] ${L(`Page ${task.pageNo}: transcription failed — click to retry.`, `第 ${task.pageNo} 页：转录失败——点击重试。`)} (${msg})`,
            translation: "",
          });
        }
        onProgress?.(task.pageNo, total);
      }
    });
    await Promise.all(workers);
    if (fatalAbort) {
      // Nothing saved — clean state; the user fixes config and re-runs.
      throw new EngineError(L(`Import aborted: ${fatalAbort}`, `导入中止：${fatalAbort}`), undefined, false);
    }
    if (plugin.pdfImportAbort) {
      throw new EngineError(L("Import cancelled.", "导入已取消。"), undefined, false);
    }
    if (errorCounts.size > 0) {
      const failedPages = [...errorCounts.values()].reduce((a, b) => a + b, 0);
      const top = [...errorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2)
        .map(([msg, n]) => `${n}× ${msg.slice(0, 60)}`).join("; ");
      new Notice(L(`${failedPages} page(s) failed — ${top}. Retry them from the bilingual view after import.`, `${failedPages} 页失败——${top}。导入后可在双语对照视图中重试。`), 10000);
    }
    for (let p = 1; p <= total; p++) {
      const r = results.get(p);
      originals.push(r?.original ?? "");
      translations.push(r?.translation ?? "");
    }
  }

  // Write the markdown file with page markers.
  const parts: string[] = [];
  for (let p = 1; p <= total; p++) {
    parts.push(`[p.${p}]`);
    const text = originals[p - 1].trim();
    parts.push(text || `> [!warning] ${L("Empty page", "空白页")}`);
  }
  const outPath = normalizePath(
    `${pdfFile.parent?.path ? pdfFile.parent.path + "/" : ""}${pdfFile.basename}.md`
  );
  let mdFile = app.vault.getFileByPath(outPath);
  const content = parts.join("\n\n") + "\n";
  if (mdFile) {
    await app.vault.process(mdFile, () => content);
  } else {
    mdFile = await app.vault.create(outPath, content);
  }

  // Vision mode: fill the page-granular translation store directly.
  if (mode === "vision") {
    const storeManager = new TranslationStore(app, plugin.settings.cacheFolder);
    const store: TranslationStoreData = {
      sourcePath: mdFile.path,
      engine: engine.id,
      model: engine.model,
      glossaryHash: glossary.hash,
      pageMarkerPreset: "bracket-p",
      mode: "page",
      pdfPath: pdfFile.path,
      blocks: {},
    };
    for (let p = 1; p <= total; p++) {
      const original = originals[p - 1].trim();
      const translation = translations[p - 1].trim();
      if (!translation) {
        store.blocks[String(p - 1)] = {
          hash: await sha256(original),
          translated: "",
          status: "failed",
          error: "vision transcription failed",
        };
        continue;
      }
      store.blocks[String(p - 1)] = {
        hash: await sha256(original),
        translated: translation,
        status: "ok",
        updatedAt: Date.now(),
      };
    }
    await storeManager.save(mdFile, store);
    (worker as PdfWorkerLike).destroy();
    return { mdFile, store };
  }
  (worker as PdfWorkerLike).destroy();
  return { mdFile };
}

/** Re-run vision transcription + translation for one page of an existing page-mode import. */
export async function retryPdfPage(
  app: App,
  plugin: ParallelReaderPlugin,
  pdfFile: TFile,
  mdFile: TFile,
  pageNo: number
): Promise<boolean> {
  const worker = createScopedWorker();
  const data = await app.vault.readBinary(pdfFile);
  let pdf: PdfDocumentLike;
  try {
    pdf = await pdfjsLib.getDocument({ data: new Uint8Array(data), worker }).promise;
  } catch (e) {
    (worker as PdfWorkerLike).destroy();
    throw e;
  }
  if (pageNo < 1 || pageNo > pdf.numPages) {
    new Notice(`Page ${pageNo} is out of range (1–${pdf.numPages}).`);
    (worker as PdfWorkerLike).destroy();
    return false;
  }
  const page = await pdf.getPage(pageNo);
  const base64 = await renderPagePng(page, plugin.settings.pdfImageScale);
  page.cleanup();
  (worker as PdfWorkerLike).destroy();

  const engine = plugin.getEngine();
  const glossary = await loadGlossary(app, plugin.settings.glossaryPath, null, "");
  const glossarySection = glossaryPromptSection(glossary.entries);

  const content = await app.vault.read(mdFile);
  const markerRegex = /\[p\.(\d+)\]/;
  const lines = content.split("\n");
  const markerIdx = lines.findIndex((l) => markerRegex.test(l.trim()) && parseInt(l.trim().match(markerRegex)![1], 10) === pageNo);
  if (markerIdx === -1) {
    new Notice(`Marker [p.${pageNo}] not found in ${mdFile.path}.`);
    return false;
  }
  // Page content = lines until the next marker.
  let end = lines.length;
  for (let i = markerIdx + 1; i < lines.length; i++) {
    if (markerRegex.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  const original = lines.slice(markerIdx + 1, end).join("\n").trim();

  const result = await engine.visionTranslatePage(base64, pageNo, glossarySection || undefined);

  // Rewrite the markdown original + the store entry.
  const newContent =
    lines.slice(0, markerIdx + 1).join("\n") +
    "\n" +
    result.original.trim() +
    "\n" +
    (end < lines.length ? lines.slice(end).join("\n") : "");
  await app.vault.process(mdFile, () => newContent);

  const storeManager = new TranslationStore(app, plugin.settings.cacheFolder);
  const store = await storeManager.load(mdFile);
  if (store) {
    store.blocks[String(pageNo - 1)] = {
      hash: await sha256(result.original.trim()),
      translated: result.translation.trim(),
      status: "ok",
      updatedAt: Date.now(),
    };
    await storeManager.save(mdFile, store);
  }
  return true;
}

/** 64×64 white PNG with a black square — valid for engines that reject tiny images. */
const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAf0lEQVR4nO3PgQnAMAwEsey/dDtDXcMR0A3wts5zead+4G8AdQB1AHUAdQB1AHUAdQB1AHUAdQB1a4DzsbW7a0MAw7trQwDDu2tDAMO7a0MAw7trQwDDu2tDAMO7a0MAw7trQ7cDqgDqAOoA6gDqAOoA6gDqAOoA6gDqAOquB7zwr9WV711AmAAAAABJRU5ErkJggg==";

/**
 * One tiny vision request before a big import. Throws a fatal EngineError
 * when the key/balance/model is unusable; malformed replies to a blank image
 * still count as "reachable" (the request was accepted and billed normally).
 */
export async function preflightVision(engine: TranslationEngine): Promise<void> {
  try {
    await engine.visionTranslatePage(TINY_PNG, 0);
  } catch (e) {
    if (isFatalEngineError(e) || isFatalEngineError(new EngineError((e as Error).message, undefined, true))) {
      throw new EngineError(`Vision model check failed: ${(e as Error).message}`, undefined, false);
    }
    // Reachable but the blank-image reply was not usable JSON — fine.
  }
}

/** Extract a page's text layer with line and paragraph reconstruction. */
async function extractPageText(page: PdfPageLike): Promise<string> {
  const tc = await page.getTextContent();
  interface Item {
    str: string;
    transform: number[];
    height: number;
    hasEOL: boolean;
  }
  const items = tc.items as Item[];
  type Line = { y: number; height: number; parts: { x: number; s: string }[] };
  const lines: Line[] = [];
  for (const it of items) {
    if (!it.str) continue;
    const y = Math.round(it.transform[5]);
    const height = it.height || 10;
    let line = lines.find((l) => Math.abs(l.y - y) <= Math.max(2, height * 0.4));
    if (!line) {
      line = { y, height, parts: [] };
      lines.push(line);
    }
    line.parts.push({ x: it.transform[4], s: it.str });
    if (it.hasEOL) line.parts.push({ x: Infinity, s: "\n" });
  }
  lines.sort((a, b) => b.y - a.y);

  const out: string[] = [];
  let prevY: number | null = null;
  let prevHeight = 10;
  for (const line of lines) {
    line.parts.sort((a, b) => a.x - b.x);
    // Join parts: direct concat when x is continuous, else add a space.
    let text = "";
    let lastEnd: number | null = null;
    for (const part of line.parts) {
      if (part.s === "\n") {
        text += "\n";
        lastEnd = null;
        continue;
      }
      if (lastEnd !== null && part.x - lastEnd > 1) text += " ";
      text += part.s;
      lastEnd = part.x + part.s.length * prevHeight * 0.5;
    }
    text = text.replace(/\n+$/, "").replace(/\n/g, " ").replace(/\s{2,}/g, " ").trim();
    if (!text) continue;

    const gap = prevY !== null ? prevY - line.y : 0;
    const isHeadingish = /^[A-Z0-9][A-Z\s\d.]{3,}$/.test(text) && text.length < 80;
    if (prevY !== null && (gap > prevHeight * 1.6 || isHeadingish)) {
      out.push(""); // paragraph break
    }
    if (isHeadingish && text.length < 60) {
      out.push(`## ${text.replace(/\s+/g, " ")}`);
    } else {
      out.push(text);
    }
    prevY = line.y;
    prevHeight = line.height || prevHeight;
  }

  let result = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const mathGlyphs = (result.match(MATH_GLYPHS) ?? []).length;
  if (mathGlyphs > 8) {
    result = `> [!warning] This page contains ${mathGlyphs} math glyphs extracted from the text layer — formulas may be corrupted. Use vision import or check the original PDF.` + "\n\n" + result;
  }
  return result;
}

/** Render one PDF page to a base64 PNG at the configured scale. */
async function renderPagePng(page: PdfPageLike, scale: number): Promise<string> {
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  await page.render({ canvasContext: ctx, viewport }).promise;
  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}
