/** Shared helpers. Web APIs only (SubtleCrypto), no Node APIs — keeps mobile support. */

/** SHA-256 hex digest of a string (Web Crypto, works on desktop & mobile). */
export async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Parse JSON that a model may have wrapped in prose or ```json fences.
 * Returns null instead of throwing so callers can retry.
 */
export function parseLooseJson<T = unknown>(text: string): T | null {
  if (!text) return null;
  let s = text.trim();

  // Strip markdown code fences.
  s = s.replace(/^```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");

  // Direct parse.
  try {
    return JSON.parse(s) as T;
  } catch {
    /* keep going */
  }

  // Find the first balanced {...} or [...] and parse that slice.
  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"],
  ] as const) {
    const start = s.indexOf(open);
    if (start === -1) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = !inString;
      if (inString) continue;
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          const slice = s.slice(start, i + 1);
          try {
            return JSON.parse(slice) as T;
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

/** Estimate tokens from characters (crude but directionally useful for cost previews). */
export function estimateTokens(chars: number): number {
  return Math.max(1, Math.round(chars / 3.6));
}

/** Escape user text that goes into an HTML attribute-free text node is unnecessary with createEl; keep for title attrs. */
export function truncate(text: string, max = 80): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max - 1) + "…";
}

/** Debounce helper (trailing edge). */
export function debounce<T extends (...args: never[]) => void>(
  fn: T,
  waitMs: number
): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (...args: Parameters<T>) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), waitMs);
  };
}

/** Sleep helper used by retry backoff. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Number of CJK + latin words — used to pick dictionary mode vs sentence mode. */
export function countWords(text: string): number {
  const t = text.trim();
  if (!t) return 0;
  const cjk = (t.match(/[一-鿿぀-ヿ]/g) ?? []).length;
  const latinWords = (t.replace(/[一-鿿぀-ヿ]/g, " ").match(/[A-Za-z0-9'’\-]+/g) ?? []).length;
  return cjk + latinWords;
}
