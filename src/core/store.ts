import { App, TFile, normalizePath } from "obsidian";
import type { Block, TranslationStoreData, StoredBlock } from "./types";
import { sha256 } from "../util";

/**
 * Per-document translation cache, stored as JSON under the cache folder.
 * Keyed by block index; each record carries the source hash so edited
 * paragraphs are re-translated while untouched ones are reused.
 */
export class TranslationStore {
  constructor(
    private readonly app: App,
    private readonly cacheFolder: string
  ) {}

  private filePathFor(sourceFile: TFile): Promise<string> {
    return this.filePath(sourceFile.path);
  }

  private async filePath(sourcePath: string): Promise<string> {
    const hash = (await sha256(sourcePath)).slice(0, 16);
    const safeName = sourcePath
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\.md$/, "")
      .slice(-60);
    return normalizePath(`${this.cacheFolder}/${hash}-${safeName}.json`);
  }

  async load(sourceFile: TFile): Promise<TranslationStoreData | null> {
    const path = await this.filePathFor(sourceFile);
    if (!(await this.app.vault.adapter.exists(path))) return null;
    try {
      const raw = await this.app.vault.adapter.read(path);
      return JSON.parse(raw) as TranslationStoreData;
    } catch {
      return null;
    }
  }

  async save(sourceFile: TFile, data: TranslationStoreData): Promise<void> {
    const path = await this.filePathFor(sourceFile);
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (!(await this.app.vault.adapter.exists(folder))) {
      await this.app.vault.adapter.mkdir(folder);
    }
    await this.app.vault.adapter.write(path, JSON.stringify(data, null, 2));
  }

  /** Create or update the store header for a translation run. */
  async initStore(
    sourceFile: TFile,
    engine: string,
    model: string,
    glossaryHash: string,
    pageMarkerPreset: string
  ): Promise<TranslationStoreData> {
    const existing = await this.load(sourceFile);
    const sameEngine = Boolean(
      existing &&
      existing.engine === engine &&
      existing.model === model &&
      existing.glossaryHash === glossaryHash &&
      existing.pageMarkerPreset === pageMarkerPreset
    );
    return {
      sourcePath: sourceFile.path,
      engine,
      model,
      glossaryHash,
      pageMarkerPreset,
      // Page-mode metadata (PDF vision imports) must survive re-initialization,
      // or the block pipeline's page-mode guard stops working.
      mode: existing?.mode,
      pdfPath: existing?.pdfPath,
      blocks: sameEngine && existing ? existing.blocks : {},
    };
  }

  /** Which translatable blocks need (re)translation given the current store. */
  static pendingBlocks(store: TranslationStoreData, blocks: Block[]): Block[] {
    return blocks.filter((b) => {
      if (!b.translatable) return false;
      const stored = store.blocks[String(b.index)];
      return !stored || stored.hash !== b.hash || stored.status === "failed";
    });
  }

  static translationFor(store: TranslationStoreData | null, block: Block): StoredBlock | null {
    if (!store) return null;
    const stored = store.blocks[String(block.index)];
    if (!stored || stored.hash !== block.hash) return null;
    return stored;
  }
}
