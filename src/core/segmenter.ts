import type { TFile } from "obsidian";
import type { Block, BlockType, DocPage, SegmentedDoc } from "./types";
import type { MaskTarget } from "./presets";
import { maskText } from "./masker";
import { sha256 } from "../util";

const RE_HEADING = /^#{1,6}\s/;
const RE_LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const RE_QUOTE = /^\s*>/;
const RE_TABLE = /^\s*\|/;
const RE_HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const RE_HTML_OPEN = /^\s*<[A-Za-z/!]/;

/**
 * Splits a markdown document into pages (by page markers) and blocks
 * (paragraph-level units). Sync; call `finalizeDoc` to fill hashes.
 */
export function segment(
  file: TFile,
  content: string,
  pageMarkerRegex: RegExp | null,
  maskTargets: MaskTarget[]
): SegmentedDoc {
  const blocks: Block[] = [];

  const push = (type: BlockType, raw: string, translatable: boolean) => {
    const text = raw.replace(/\s+$/, "");
    if (!text.trim()) return;
    const { masked } = maskText(text, maskTargets);
    blocks.push({
      index: blocks.length,
      pageNo: null, // stamped after page grouping
      type,
      raw: text,
      masked,
      hash: "", // filled by finalizeDoc
      translatable: translatable && masked.trim().length > 0,
    });
  };

  // --- Frontmatter (kept on the doc for export passthrough, not rendered) ---
  let frontmatter = "";
  let body = content;
  const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (fmMatch) {
    frontmatter = fmMatch[0];
    body = content.slice(fmMatch[0].length);
  }

  // --- Body into lines ---
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) {
      push("paragraph", para.join("\n"), true);
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    // Blank line ends the current paragraph.
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }

    // Page marker line (checked before other block types).
    if (pageMarkerRegex) {
      const m = line.match(pageMarkerRegex);
      if (m) {
        flushPara();
        push("page-marker", line, false);
        i++;
        continue;
      }
    }

    // Fenced code block.
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      flushPara();
      const fence = fenceMatch[1].slice(0, 3);
      const buf = [line];
      i++;
      while (i < lines.length) {
        buf.push(lines[i]);
        if (lines[i].trim().startsWith(fence)) break;
        i++;
      }
      i++;
      push("code", buf.join("\n"), false);
      continue;
    }

    // Standalone display math block ($$ on its own lines).
    if (line.trim() === "$$") {
      flushPara();
      const buf = [line];
      i++;
      while (i < lines.length) {
        buf.push(lines[i]);
        if (lines[i].trim() === "$$") {
          i++;
          break;
        }
        i++;
      }
      push("math", buf.join("\n"), false);
      continue;
    }

    // Heading.
    if (RE_HEADING.test(line)) {
      flushPara();
      push("heading", line, true);
      i++;
      continue;
    }

    // Horizontal rule.
    if (RE_HR.test(line)) {
      flushPara();
      push("html", line, false);
      i++;
      continue;
    }

    // Table block.
    if (RE_TABLE.test(line)) {
      flushPara();
      const buf: string[] = [];
      while (i < lines.length && RE_TABLE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      push("table", buf.join("\n"), true);
      continue;
    }

    // List block (consecutive list items, including their wrapped lines).
    if (RE_LIST_ITEM.test(line)) {
      flushPara();
      const buf: string[] = [];
      while (
        i < lines.length &&
        (RE_LIST_ITEM.test(lines[i]) ||
          (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !RE_HEADING.test(lines[i])))
      ) {
        buf.push(lines[i]);
        i++;
      }
      push("list", buf.join("\n"), true);
      continue;
    }

    // Blockquote block.
    if (RE_QUOTE.test(line)) {
      flushPara();
      const buf: string[] = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      push("quote", buf.join("\n"), true);
      continue;
    }

    // HTML block.
    if (RE_HTML_OPEN.test(line)) {
      flushPara();
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim() && !RE_HEADING.test(lines[i])) {
        buf.push(lines[i]);
        i++;
        if (/<\/[A-Za-z]+>|\/>$/.test(lines[i - 1])) break;
      }
      push("html", buf.join("\n"), false);
      continue;
    }

    // Regular paragraph line.
    para.push(line);
    i++;
  }
  flushPara();

  // --- Group blocks into pages ---
  const pages: DocPage[] = [];
  let current: DocPage = { pageNo: null, blocks: [] };
  const openPage = (pageNo: number | null) => {
    if (current.blocks.length || current.pageNo !== null) pages.push(current);
    current = { pageNo, blocks: [] };
  };
  for (const block of blocks) {
    if (block.type === "page-marker") {
      const m = block.raw.match(/(\d+)/);
      openPage(m ? parseInt(m[1], 10) : null);
      continue;
    }
    current.blocks.push(block);
  }
  if (current.blocks.length || current.pageNo !== null) pages.push(current);
  if (pages.length === 0) pages.push({ pageNo: null, blocks: [] });

  // Stamp each block with its page number.
  for (const page of pages) {
    for (const block of page.blocks) block.pageNo = page.pageNo;
  }

  return {
    file,
    frontmatter,
    pages,
    blocks,
    hasPageMarkers: pages.some((p) => p.pageNo !== null),
  };
}

/** Fill block hashes (SHA-256 of masked text). */
export async function finalizeDoc(doc: SegmentedDoc): Promise<SegmentedDoc> {
  for (const block of doc.blocks) {
    block.hash = await sha256(block.masked);
  }
  return doc;
}
