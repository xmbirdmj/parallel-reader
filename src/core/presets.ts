/** Built-in page marker presets and mask target definitions. */

export interface PageMarkerPreset {
  id: string;
  label: string;
  sample: string;
  /** Regex source with one capture group for the page number. Matched per line. */
  regex: string;
}

export const PAGE_MARKER_PRESETS: PageMarkerPreset[] = [
  { id: "bracket-p", label: "[p.23]", sample: "[p.23]", regex: String.raw`^\s*\[p\.?\s*(\d+)\]\s*$` },
  { id: "bracket-page", label: "[Page 23]", sample: "[Page 23]", regex: String.raw`^\s*\[\s*page\s+(\d+)\s*\]\s*$` },
  { id: "brace-p", label: "{p.23}", sample: "{p.23}", regex: String.raw`^\s*\{\s*p\.?\s*(\d+)\s*\}\s*$` },
  { id: "hr-page", label: "--- Page 23 ---", sample: "--- Page 23 ---", regex: String.raw`^\s*-{2,}\s*page\s+(\d+)\s*-{2,}\s*$` },
  { id: "comment-page", label: "%%page: 23%%", sample: "%%page: 23%%", regex: String.raw`^\s*%%\s*page:\s*(\d+)\s*%%\s*$` },
];

/** Resolve the page-marker regex for the current settings. Returns null when markers disabled or regex invalid. */
export function resolvePageMarkerRegex(
  presetId: string,
  customRegex: string
): RegExp | null {
  if (presetId === "none") return null;
  let source: string | null = null;
  if (presetId === "custom") {
    source = customRegex?.trim() || null;
  } else {
    const preset = PAGE_MARKER_PRESETS.find((p) => p.id === presetId);
    source = preset ? preset.regex : null;
  }
  if (!source) return null;
  try {
    // "m" so ^$ match line-wise when applied to multi-line text; we match per line anyway.
    return new RegExp(source, "i");
  } catch {
    return null;
  }
}

/** Structures that can be masked with placeholders before translation. */
export type MaskTarget =
  | "code"
  | "math"
  | "inlineMath"
  | "image"
  | "wikilink"
  | "html"
  | "url";

export const MASK_TARGETS: MaskTarget[] = [
  "code",
  "math",
  "inlineMath",
  "image",
  "wikilink",
  "html",
  "url",
];
