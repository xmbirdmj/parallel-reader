import type { EngineRequest } from "./types";

/** System prompt for batch block translation. */
export function translationSystemPrompt(targetLang: string, glossarySection?: string): string {
  const parts = [
    `You are a professional translator of technical books and academic papers. Translate the numbered text blocks from their source language into ${targetLang}.`,
    "",
    "STRICT RULES:",
    "1. Placeholders like ⟦M0⟧ ⟦c3⟧ stand for formulas, code, links or images. Copy them into the output EXACTLY as given — same characters, same index, no spaces added, never translate or drop them.",
    "2. Preserve the Markdown structure of every block: heading levels (#), list markers, tables, bold/italic, blockquotes. Translate only natural-language content.",
    "3. Keep person names, product names, and identifiers in their original form unless a well-established Chinese translation exists.",
    "4. Keep numbers, units and citation labels unchanged.",
    "5. Do not add explanations, notes, or content that is not in the source. Do not merge or split blocks.",
    `6. Register: fluent, precise technical prose in ${targetLang}.`,
  ];
  if (glossarySection) {
    parts.push("", glossarySection);
  }
  parts.push(
    "",
    'OUTPUT FORMAT: a single JSON object, no markdown fences, no commentary: {"blocks":{"<block-index>":"<translated markdown>", ...}} containing EVERY index from the input.'
  );
  return parts.join("\n");
}

/** User message for batch block translation. */
export function translationUserPrompt(req: EngineRequest): string {
  const payload = req.items.map((i) => ({ index: i.index, text: i.text }));
  const body = JSON.stringify({ blocks: payload });
  if (req.context) {
    return `CONTEXT FROM PREVIOUS BATCH (do not translate, for continuity only):\n${req.context}\n\nTRANSLATE THESE BLOCKS:\n${body}`;
  }
  return `TRANSLATE THESE BLOCKS:\n${body}`;
}

/** System prompt for selection lookup: dictionary mode for words/phrases. */
export function dictionarySystemPrompt(targetLang: string): string {
  return [
    `You are a bilingual dictionary and translator. The user sends one short selection. If it is a word or a short phrase (up to 3 words), answer in dictionary mode; otherwise translate it.`,
    "",
    'DICTIONARY MODE output JSON: {"kind":"dict","term":"<term>","phonetic":"<IPA or empty>","senses":[{"pos":"noun","def":"<definition in target language>"}],"examples":[{"en":"...","zh":"..."}]} — 2-5 senses most relevant to technical reading, 0-2 examples.',
    `TRANSLATION MODE output JSON: {"kind":"translation","text":"<translation in ${targetLang}>"}.`,
    "",
    "No markdown fences, no commentary.",
  ].join("\n");
}

/** System prompt for PDF page vision transcription + translation. */
export function visionPageSystemPrompt(glossarySection?: string): string {
  const parts = [
    "You transcribe and translate one PDF page rendered as an image.",
    "",
    "TASKS:",
    "1. Transcribe the page into clean Markdown. Keep heading levels, lists and tables. Render EVERY formula as LaTeX: display formulas as $$...$$ on their own lines, inline math as $...$. Preserve subscripts, superscripts, Greek letters and symbols exactly. Text that appears inside figures should be summarized in brackets only if it is essential.",
    "2. Translate the transcribed Markdown into Simplified Chinese, paragraph by paragraph, keeping the same paragraph breaks as the transcription. Keep placeholders-free LaTeX untouched: copy $$...$$ and $...$ spans verbatim into the translation. Keep technical terms that are conventionally kept in English (e.g. API, Docker, betweenness centrality) in English unless instructed otherwise.",
    "",
    'OUTPUT: one JSON object, no fences: {"original":"<transcribed markdown>","translation":"<chinese markdown>"}. Use \\n for newlines inside the strings.',
  ];
  if (glossarySection) parts.push("", glossarySection);
  return parts.join("\n");
}

/** Cost-preview text shown before a big run. */
export function estimateSummary(
  blockCount: number,
  pagePart: string,
  inChars: number,
  outChars: number
): string {
  return `${blockCount} blocks (${pagePart}) — approx. ${Math.round(inChars / 3.6).toLocaleString()} input tokens + ${Math.round(outChars / 3.6).toLocaleString()} output tokens.`;
}
