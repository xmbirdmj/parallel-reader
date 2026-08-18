import type { MaskTarget } from "./presets";

/**
 * Masks formulas, code, links etc. with ⟦Xn⟧ placeholders so the engine never
 * touches them, then restores originals after translation.
 *
 * Placeholder alphabet: ⟦ (U+27E6) + tag letter + index + ⟧ (U+27E7).
 * These brackets are absent from normal prose, so LLMs copy them verbatim.
 */

export interface MaskResult {
  /** Text with masked spans replaced by placeholders. */
  masked: string;
  /** Placeholder -> original content. */
  map: Map<string, string>;
}

interface MaskPattern {
  tag: string;
  target: MaskTarget;
  /** Global regex; group 1 or whole match is replaced. */
  regex: RegExp;
}

// Order matters: earlier patterns protect spans later patterns would corrupt.
// Fenced code blocks are handled separately in maskText (no lookbehind —
// unsupported on iOS < 16.4).
const PATTERNS: MaskPattern[] = [
  // Inline code (after fences are gone).
  { tag: "c", target: "code", regex: /`[^`\n]+`/g },
  // Display math: $$ ... $$ possibly across lines.
  { tag: "M", target: "math", regex: /\$\$[\s\S]+?\$\$/g },
  // Inline math with heuristics to avoid currency ("$5 and $10").
  { tag: "m", target: "inlineMath", regex: inlineMathPattern() },
  // Image embeds: ![[img.png]] and ![alt](url)
  { tag: "I", target: "image", regex: /!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^)\n]+\)/g },
  // Wikilinks (plain, without !): [[note]] or [[note|alias]]
  { tag: "L", target: "wikilink", regex: /\[\[[^\]\n]+\]\]/g },
  // HTML tags (not the content between them).
  { tag: "H", target: "html", regex: /<\/?[A-Za-z][^>\n]*>/g },
  // Bare URLs.
  { tag: "U", target: "url", regex: /https?:\/\/[^\s<>)\]]+/g },
];

/**
 * Builds the inline-math regex lazily; the heavy lifting happens in
 * looksLikeInlineMath() because JS regex can't express "no space after $".
 */
function inlineMathPattern(): RegExp {
  // Broad candidate match; refined by looksLikeInlineMath.
  return /\$[^$\n]{1,120}\$/g;
}

function looksLikeInlineMath(inner: string, before: string, after: string): boolean {
  // No leading/trailing whitespace inside the dollars ("$ 5 " is currency prose).
  if (/^\s|\s$/.test(inner)) return false;
  // Contains at least one math-ish character.
  if (!/[\\^_{}=+\-*/<>|]|\b(sin|cos|tan|log|ln|exp|max|min|lim|sum|prod|int)\b/.test(inner)) {
    // Allow simple variables like $x$, $n$ too.
    if (!/^[A-Za-z](?:_[A-Za-z0-9]+|\^[A-Za-z0-9]+|[A-Za-z0-9]*)$/.test(inner)) return false;
  }
  // Currency heuristics: "$100", "$5-$10", preceded by a digit+space.
  if (/^\d/.test(inner) && !/[a-zA-Z\\^_{}]/.test(inner)) return false;
  if (/\d\s*$/.test(before) && /^\d/.test(inner)) return false;
  if (/^\s*[-–]/.test(after) && /^\d/.test(inner)) return false;
  return true;
}

/** Mask all enabled target structures in `text`. */
export function maskText(text: string, targets: MaskTarget[]): MaskResult {
  const enabled = new Set(targets);
  const map = new Map<string, string>();
  const counters = new Map<string, number>();
  let out = text;

  // Fenced code blocks, incl. ~~~ fences and indented fences inside lists.
  // The leading newline/anchor is captured (not lookbehind — iOS < 16.4) and
  // kept outside the token so paragraphs stay on their own lines.
  if (enabled.has("code")) {
    out = out.replace(
      /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g,
      (match: string, lead: string) => {
        const idx = counters.get("C") ?? 0;
        counters.set("C", idx + 1);
        const token = `⟦C${idx}⟧`;
        map.set(token, match.slice(lead.length));
        return lead + token;
      }
    );
  }

  for (const pattern of PATTERNS) {
    if (!enabled.has(pattern.target)) continue;
    out = out.replace(pattern.regex, (match: string, ...rest: unknown[]) => {
      // For the fence pattern the whole match is the block (including fences).
      const replacement = match;
      const idx = counters.get(pattern.tag) ?? 0;
      counters.set(pattern.tag, idx + 1);
      const token = `⟦${pattern.tag}${idx}⟧`;

      // Inline math heuristics need surrounding context.
      if (pattern.target === "inlineMath") {
        const offset = rest[rest.length - 2] as number;
        const before = out.slice(Math.max(0, offset - 8), offset);
        const after = out.slice(offset + match.length, offset + match.length + 8);
        const inner = match.slice(1, -1);
        if (!looksLikeInlineMath(inner, before, after)) return match;
      }

      map.set(token, replacement);
      return token;
    });
    // Counters continue across patterns with distinct tags; no reset needed.
  }

  return { masked: out, map };
}

/**
 * Restore placeholders in translated text. Whitespace drift around tokens
 * ("⟦M0⟧" vs "⟦ M0 ⟧", fullwidth brackets) is tolerated.
 */
export function unmaskText(translated: string, map: Map<string, string>): string {
  let out = translated;
  // Normalize whitespace inside/around tokens and common LLM mutations.
  out = out.replace(/⟦\s*([A-Za-z])(\d+)\s*⟧/g, "⟦$1$2⟧");
  out = out.replace(/[［[]\s*([A-Za-z])(\d+)\s*[］\]]/g, (_m, tag: string, idx: string) => `⟦${tag}${idx}⟧`);
  for (const [token, original] of map) {
    out = out.split(token).join(original);
  }
  // Stray escaped pipes that models add inside tables.
  return out;
}

export interface UnmaskValidation {
  /** Placeholders the engine dropped or altered beyond repair. */
  missing: string[];
  /** Placeholder-looking tokens with no mapping (model hallucination). */
  unknown: string[];
}

/** Verify every placeholder that was sent came back. */
export function validatePlaceholders(translated: string, map: Map<string, string>): UnmaskValidation {
  const missing: string[] = [];
  const known = new Set(map.keys());
  const found = new Set(translated.match(/⟦[A-Za-z]\d+⟧/g) ?? []);
  for (const token of map.keys()) {
    if (!found.has(token)) missing.push(token);
  }
  const unknown: string[] = [];
  for (const token of found) {
    if (!known.has(token)) unknown.push(token);
  }
  return { missing, unknown };
}
