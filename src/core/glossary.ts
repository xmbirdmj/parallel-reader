import { App, TFile } from "obsidian";
import { sha256 } from "../util";

/** A glossary entry: how a specific term must be handled during translation. */
export interface GlossaryEntry {
  term: string;
  /** Target translation, or empty string meaning "keep the original". */
  translation: string;
  /** true when the term must stay untranslated. */
  leave: boolean;
}

export interface Glossary {
  /** Effective entries: document-level overrides merged over the global file. */
  entries: GlossaryEntry[];
  /** Hash of the effective entries — stored with translations for staleness checks. */
  hash: string;
}

const LEAVE_VALUES = new Set(["leave", "keep", "原样", "保留", "不译", "不翻译", "—", "-", ""]);

/**
 * Parses a markdown glossary. Supported syntaxes:
 *   | Term | Translation or LEAVE |
 *   - Term                (bullet = keep untranslated)
 *   - Term => 译文
 */
export function parseGlossaryText(text: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    // Table row: | term | mapping |
    if (line.startsWith("|")) {
      const cells = line.split("|").map((c) => c.trim()).slice(1, -1);
      if (cells.length < 2) continue;
      // Skip header / separator rows.
      const first = cells[0].toLowerCase();
      if (first === "term" || first === "english" || first === "术语" || first === "english term") continue;
      if (/^:?-{2,}:?$/.test(cells[1])) continue;
      addEntry(entries, seen, cells[0], cells[1]);
      continue;
    }

    // Bullet: - term  /  - term => 译文  /  - term | 译文
    const bullet = line.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      const rest = bullet[1];
      const arrow = rest.split(/\s*(?:=>|->|＝>)\s*/);
      if (arrow.length >= 2) {
        addEntry(entries, seen, arrow[0], arrow.slice(1).join("=>"));
      } else {
        addEntry(entries, seen, rest, "");
      }
    }
  }
  return entries;
}

function addEntry(entries: GlossaryEntry[], seen: Set<string>, term: string, mapping: string): void {
  const t = term.trim().replace(/\*\*/g, "");
  if (!t || t.length > 80) return;
  const key = t.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  const isLeave = LEAVE_VALUES.has(mapping.trim().toLowerCase());
  entries.push({ term: t, translation: isLeave ? "" : mapping.trim(), leave: isLeave });
}

/** Builds a regex that finds the term as a whole word (case-insensitive). */
function termRegex(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const needsBoundary = /^[A-Za-z0-9]/.test(term) || /[A-Za-z0-9]$/.test(term);
  const pattern = needsBoundary ? `\\b${escaped}\\b` : escaped;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return new RegExp(escaped, "i");
  }
}

/**
 * Loads the effective glossary for a document:
 * global file + frontmatter overrides (`glossary: path` and `leave-terms: [..]`,
 * `term-map: { term: 译文 }`).
 */
export async function loadGlossary(
  app: App,
  glossaryPath: string,
  docFile: TFile | null,
  docContent: string
): Promise<Glossary> {
  const entries: GlossaryEntry[] = [];
  const seen = new Set<string>();

  const globalFile = app.vault.getAbstractFileByPath(glossaryPath);
  if (globalFile instanceof TFile) {
    const text = await app.vault.read(globalFile);
    for (const e of parseGlossaryText(text)) addEntry(entries, seen, e.term, e.leave ? "" : e.translation);
  }

  if (docFile && docContent) {
    const fm = docContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      // Custom glossary file referenced from frontmatter.
      const pathMatch = fm[1].match(/^glossary:\s*(.+)$/m);
      if (pathMatch) {
        const p = pathMatch[1].trim().replace(/^["']|["']$/g, "");
        const f = app.vault.getAbstractFileByPath(p);
        if (f instanceof TFile) {
          for (const e of parseGlossaryText(await app.vault.read(f))) {
            addEntry(entries, seen, e.term, e.leave ? "" : e.translation);
          }
        }
      }
      // Inline leave-terms list.
      const leaveMatch = fm[1].match(/^leave-terms:\s*\[(.+)\]\s*$/m);
      if (leaveMatch) {
        for (const term of leaveMatch[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, ""))) {
          if (term) addEntry(entries, seen, term, "");
        }
      }
      // Inline term-map.
      const mapMatch = fm[1].match(/^term-map:\s*\{(.+)\}\s*$/m);
      if (mapMatch) {
        for (const pair of mapMatch[1].split(",")) {
          const [k, v] = pair.split(":").map((s) => s.trim().replace(/^["']|["']$/g, ""));
          if (k && v) addEntry(entries, seen, k, v);
        }
      }
    }
  }

  return { entries, hash: await hashEntries(entries) };
}

async function hashEntries(entries: GlossaryEntry[]): Promise<string> {
  const canonical = entries
    .map((e) => `${e.term.toLowerCase()}=>${e.leave ? "LEAVE" : e.translation}`)
    .sort()
    .join("\n");
  return sha256(canonical);
}

/** Render the glossary section injected into translation prompts. */
export function glossaryPromptSection(entries: GlossaryEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map(
    (e) => `- ${e.term}${e.leave ? " → DO NOT TRANSLATE, keep exactly as written" : ` → translate as "${e.translation}"`}`
  );
  return [
    "GLOSSARY (highest priority — these rules override everything else):",
    ...lines,
  ].join("\n");
}

/** Terms that must remain present in the translated output, for post-validation. */
export function leaveTerms(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries.filter((e) => e.leave && /^[A-Za-z][A-Za-z0-9\s'’\-()]*$/.test(e.term));
}

/** Check that every LEAVE term occurring in the source also occurs in the translation. */
export function validateLeaveTerms(
  source: string,
  translation: string,
  entries: GlossaryEntry[]
): string[] {
  const violated: string[] = [];
  for (const entry of leaveTerms(entries)) {
    const re = termRegex(entry.term);
    if (re.test(source) && !re.test(translation)) violated.push(entry.term);
  }
  return violated;
}

/** Append one entry to the global glossary file (creates the file if missing). */
export async function appendGlossaryEntry(
  app: App,
  glossaryPath: string,
  term: string,
  mapping: string // "" = keep original
): Promise<void> {
  const isLeave = !mapping;
  const value = isLeave ? "LEAVE" : mapping;
  const row = `| ${term} | ${value} |`;
  const existing = app.vault.getAbstractFileByPath(glossaryPath);
  if (existing instanceof TFile) {
    let text = await app.vault.read(existing);
    if (!text.trim()) {
      text = "| Term | Translation or LEAVE |\n| --- | --- |\n";
    }
    if (!text.endsWith("\n")) text += "\n";
    await app.vault.process(existing, (data) => data + row + "\n");
  } else {
    const header = "| Term | Translation or LEAVE |\n| --- | --- |\n";
    await app.vault.create(glossaryPath, header + row + "\n");
  }
}
