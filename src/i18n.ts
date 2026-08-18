/**
 * Lightweight bilingual UI helper. Call sites keep both languages inline:
 *   L("Translate current note", "翻译当前笔记")
 * The mode comes from settings; "auto" follows Obsidian's locale.
 */

export type UiLanguageMode = "auto" | "en" | "zh" | "bilingual";

let mode: UiLanguageMode = "auto";
let obsidianLocaleIsChinese = false;

export function configureUiLanguage(m: UiLanguageMode, obsidianLocale: string | undefined): void {
  mode = m;
  obsidianLocaleIsChinese = Boolean(obsidianLocale && obsidianLocale.toLowerCase().startsWith("zh"));
}

/** Resolve "auto" to a concrete single language. */
export function effectiveUiLanguage(): "en" | "zh" {
  if (mode === "zh") return "zh";
  if (mode === "auto" && obsidianLocaleIsChinese) return "zh";
  return "en";
}

/** Pick (or combine) the string for the current mode. */
export function L(en: string, zh: string): string {
  if (mode === "zh") return zh;
  if (mode === "en") return en;
  if (mode === "bilingual") return `${en} · ${zh}`;
  return obsidianLocaleIsChinese ? zh : en;
}
