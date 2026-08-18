import type { App, TFile } from "obsidian";

/** Block-level unit produced by the segmenter. */
export type BlockType =
  | "frontmatter"
  | "page-marker"
  | "heading"
  | "paragraph"
  | "list"
  | "quote"
  | "table"
  | "code"
  | "math"
  | "html";

export interface Block {
  /** Unique index across the whole document. Used as cache key and sync anchor. */
  index: number;
  /** Page number of the page this block belongs to; null before the first marker / for markerless docs. */
  pageNo: number | null;
  type: BlockType;
  /** Original markdown text (verbatim). */
  raw: string;
  /** Text after masking formulas/code/links. Same as raw when nothing masked. */
  masked: string;
  /** SHA-256 of masked content; drives incremental re-translation. */
  hash: string;
  /** False for frontmatter, page markers, and pure code/math blocks. */
  translatable: boolean;
}

export interface DocPage {
  /** Page number from the marker; null when the doc has no page markers. */
  pageNo: number | null;
  blocks: Block[];
}

export interface SegmentedDoc {
  file: TFile;
  /** Raw frontmatter including delimiters, empty string when absent. */
  frontmatter: string;
  pages: DocPage[];
  /** Flat block list; block.index === position in this array. */
  blocks: Block[];
  hasPageMarkers: boolean;
}

export type BlockStatus = "ok" | "warn" | "failed" | "pending";

export interface StoredBlock {
  hash: string;
  translated: string;
  status: BlockStatus;
  /** Error message when status === "failed". */
  error?: string;
  /** Epoch ms of last successful translation. */
  updatedAt?: number;
}

export interface TranslationStoreData {
  sourcePath: string;
  engine: string;
  model: string;
  glossaryHash: string;
  pageMarkerPreset: string;
  /** "block" = segmenter paragraphs (default); "page" = one entry per page (PDF vision import). */
  mode?: "block" | "page";
  /** Source PDF for vision imports, used to retry failed pages. */
  pdfPath?: string;
  blocks: Record<string, StoredBlock>;
}
