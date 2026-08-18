"use strict";

// src/core/masker.ts
var PATTERNS = [
  // Fenced code blocks, incl. ~~~ fences and indented fences inside lists.
  // Lookbehind keeps the preceding newline out of the masked span.
  {
    tag: "C",
    target: "code",
    regex: /(?<=\n|^)[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?\n[ \t]*\1[ \t]*(?=\n|$)/g
  },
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
  { tag: "U", target: "url", regex: /https?:\/\/[^\s<>)\]]+/g }
];
function inlineMathPattern() {
  return /\$[^$\n]{1,120}\$/g;
}
function looksLikeInlineMath(inner, before, after) {
  if (/^\s|\s$/.test(inner)) return false;
  if (!/[\\^_{}=+\-*/<>|]|\b(sin|cos|tan|log|ln|exp|max|min|lim|sum|prod|int)\b/.test(inner)) {
    if (!/^[A-Za-z](?:_[A-Za-z0-9]+|\^[A-Za-z0-9]+|[A-Za-z0-9]*)$/.test(inner)) return false;
  }
  if (/^\d/.test(inner) && !/[a-zA-Z\\^_{}]/.test(inner)) return false;
  if (/\d\s*$/.test(before) && /^\d/.test(inner)) return false;
  if (/^\s*[-–]/.test(after) && /^\d/.test(inner)) return false;
  return true;
}
function maskText(text, targets) {
  const enabled = new Set(targets);
  const map2 = /* @__PURE__ */ new Map();
  let counters = /* @__PURE__ */ new Map();
  let out = text;
  for (const pattern of PATTERNS) {
    if (!enabled.has(pattern.target)) continue;
    out = out.replace(pattern.regex, (match, ...rest) => {
      const replacement = match;
      const idx = counters.get(pattern.tag) ?? 0;
      counters.set(pattern.tag, idx + 1);
      const token = `\u27E6${pattern.tag}${idx}\u27E7`;
      if (pattern.target === "inlineMath") {
        const offset = rest[rest.length - 2];
        const before = out.slice(Math.max(0, offset - 8), offset);
        const after = out.slice(offset + match.length, offset + match.length + 8);
        const inner = match.slice(1, -1);
        if (!looksLikeInlineMath(inner, before, after)) return match;
      }
      map2.set(token, replacement);
      return token;
    });
  }
  return { masked: out, map: map2 };
}
function unmaskText(translated, map2) {
  let out = translated;
  out = out.replace(/⟦\s*([A-Za-z])(\d+)\s*⟧/g, "\u27E6$1$2\u27E7");
  out = out.replace(/[［[]\s*([A-Za-z])(\d+)\s*[］\]]/g, (_m, tag, idx) => `\u27E6${tag}${idx}\u27E7`);
  for (const [token, original] of map2) {
    out = out.split(token).join(original);
  }
  return out;
}
function validatePlaceholders(translated, map2) {
  const missing = [];
  const known = new Set(map2.keys());
  const found = new Set(translated.match(/⟦[A-Za-z]\d+⟧/g) ?? []);
  for (const token of map2.keys()) {
    if (!found.has(token)) missing.push(token);
  }
  const unknown = [];
  for (const token of found) {
    if (!known.has(token)) unknown.push(token);
  }
  return { missing, unknown };
}

// src/util.ts
function parseLooseJson(text) {
  if (!text) return null;
  let s = text.trim();
  s = s.replace(/^```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");
  try {
    return JSON.parse(s);
  } catch {
  }
  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"]
  ]) {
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
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }
  return null;
}

// src/core/segmenter.ts
var RE_HEADING = /^#{1,6}\s/;
var RE_LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
var RE_QUOTE = /^\s*>/;
var RE_TABLE = /^\s*\|/;
var RE_HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
var RE_HTML_OPEN = /^\s*<[A-Za-z/!]/;
function segment(file, content, pageMarkerRegex, maskTargets) {
  const blocks2 = [];
  const push = (type, raw, translatable) => {
    const text = raw.replace(/\s+$/, "");
    if (!text.trim()) return;
    const { masked: masked2 } = maskText(text, maskTargets);
    blocks2.push({
      index: blocks2.length,
      pageNo: null,
      // stamped after page grouping
      type,
      raw: text,
      masked: masked2,
      hash: "",
      // filled by finalizeDoc
      translatable: translatable && masked2.trim().length > 0
    });
  };
  let frontmatter = "";
  let body = content;
  const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (fmMatch) {
    frontmatter = fmMatch[0];
    body = content.slice(fmMatch[0].length);
  }
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (para.length) {
      push("paragraph", para.join("\n"), true);
      para = [];
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }
    if (pageMarkerRegex) {
      const m = line.match(pageMarkerRegex);
      if (m) {
        flushPara();
        push("page-marker", line, false);
        i++;
        continue;
      }
    }
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      flushPara();
      const fence2 = fenceMatch[1].slice(0, 3);
      const buf = [line];
      i++;
      while (i < lines.length) {
        buf.push(lines[i]);
        if (lines[i].trim().startsWith(fence2)) break;
        i++;
      }
      i++;
      push("code", buf.join("\n"), false);
      continue;
    }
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
    if (RE_HEADING.test(line)) {
      flushPara();
      push("heading", line, true);
      i++;
      continue;
    }
    if (RE_HR.test(line)) {
      flushPara();
      push("html", line, false);
      i++;
      continue;
    }
    if (RE_TABLE.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && RE_TABLE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      push("table", buf.join("\n"), true);
      continue;
    }
    if (RE_LIST_ITEM.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && (RE_LIST_ITEM.test(lines[i]) || lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !RE_HEADING.test(lines[i]))) {
        buf.push(lines[i]);
        i++;
      }
      push("list", buf.join("\n"), true);
      continue;
    }
    if (RE_QUOTE.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      push("quote", buf.join("\n"), true);
      continue;
    }
    if (RE_HTML_OPEN.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && lines[i].trim() && !RE_HEADING.test(lines[i])) {
        buf.push(lines[i]);
        i++;
        if (/<\/[A-Za-z]+>|\/>$/.test(lines[i - 1])) break;
      }
      push("html", buf.join("\n"), false);
      continue;
    }
    para.push(line);
    i++;
  }
  flushPara();
  const pages = [];
  let current = { pageNo: null, blocks: [] };
  const openPage = (pageNo) => {
    if (current.blocks.length || current.pageNo !== null) pages.push(current);
    current = { pageNo, blocks: [] };
  };
  for (const block of blocks2) {
    if (block.type === "page-marker") {
      const m = block.raw.match(/(\d+)/);
      openPage(m ? parseInt(m[1], 10) : null);
      continue;
    }
    current.blocks.push(block);
  }
  if (current.blocks.length || current.pageNo !== null) pages.push(current);
  if (pages.length === 0) pages.push({ pageNo: null, blocks: [] });
  for (const page of pages) {
    for (const block of page.blocks) block.pageNo = page.pageNo;
  }
  return {
    file,
    frontmatter,
    pages,
    blocks: blocks2,
    hasPageMarkers: pages.some((p) => p.pageNo !== null)
  };
}

// src/core/glossary.ts
var LEAVE_VALUES = /* @__PURE__ */ new Set(["leave", "keep", "\u539F\u6837", "\u4FDD\u7559", "\u4E0D\u8BD1", "\u4E0D\u7FFB\u8BD1", "\u2014", "-", ""]);
function parseGlossaryText(text) {
  const entries2 = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("|")) {
      const cells = line.split("|").map((c) => c.trim()).slice(1, -1);
      if (cells.length < 2) continue;
      const first = cells[0].toLowerCase();
      if (first === "term" || first === "english" || first === "\u672F\u8BED" || first === "english term") continue;
      if (/^:?-{2,}:?$/.test(cells[1])) continue;
      addEntry(entries2, seen, cells[0], cells[1]);
      continue;
    }
    const bullet = line.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      const rest = bullet[1];
      const arrow = rest.split(/\s*(?:=>|->|＝>)\s*/);
      if (arrow.length >= 2) {
        addEntry(entries2, seen, arrow[0], arrow.slice(1).join("=>"));
      } else {
        addEntry(entries2, seen, rest, "");
      }
    }
  }
  return entries2;
}
function addEntry(entries2, seen, term, mapping) {
  const t = term.trim().replace(/\*\*/g, "");
  if (!t || t.length > 80) return;
  const key = t.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  const isLeave = LEAVE_VALUES.has(mapping.trim().toLowerCase());
  entries2.push({ term: t, translation: isLeave ? "" : mapping.trim(), leave: isLeave });
}
function termRegex(term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const needsBoundary = /^[A-Za-z0-9]/.test(term) || /[A-Za-z0-9]$/.test(term);
  const pattern = needsBoundary ? `\\b${escaped}\\b` : escaped;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return new RegExp(escaped, "i");
  }
}
function glossaryPromptSection(entries2) {
  if (entries2.length === 0) return "";
  const lines = entries2.map(
    (e) => `- ${e.term}${e.leave ? " \u2192 DO NOT TRANSLATE, keep exactly as written" : ` \u2192 translate as "${e.translation}"`}`
  );
  return [
    "GLOSSARY (highest priority \u2014 these rules override everything else):",
    ...lines
  ].join("\n");
}
function leaveTerms(entries2) {
  return entries2.filter((e) => e.leave && /^[A-Za-z][A-Za-z0-9\s'’\-()]*$/.test(e.term));
}
function validateLeaveTerms(source, translation, entries2) {
  const violated = [];
  for (const entry of leaveTerms(entries2)) {
    const re = termRegex(entry.term);
    if (re.test(source) && !re.test(translation)) violated.push(entry.term);
  }
  return violated;
}

// src/core/presets.ts
var PAGE_MARKER_PRESETS = [
  { id: "bracket-p", label: "[p.23]", sample: "[p.23]", regex: String.raw`^\s*\[p\.?\s*(\d+)\]\s*$` },
  { id: "bracket-page", label: "[Page 23]", sample: "[Page 23]", regex: String.raw`^\s*\[\s*page\s+(\d+)\s*\]\s*$` },
  { id: "brace-p", label: "{p.23}", sample: "{p.23}", regex: String.raw`^\s*\{\s*p\.?\s*(\d+)\s*\}\s*$` },
  { id: "hr-page", label: "--- Page 23 ---", sample: "--- Page 23 ---", regex: String.raw`^\s*-{2,}\s*page\s+(\d+)\s*-{2,}\s*$` },
  { id: "comment-page", label: "%%page: 23%%", sample: "%%page: 23%%", regex: String.raw`^\s*%%\s*page:\s*(\d+)\s*%%\s*$` }
];
function resolvePageMarkerRegex(presetId, customRegex) {
  if (presetId === "none") return null;
  let source = null;
  if (presetId === "custom") {
    source = customRegex?.trim() || null;
  } else {
    const preset = PAGE_MARKER_PRESETS.find((p) => p.id === presetId);
    source = preset ? preset.regex : null;
  }
  if (!source) return null;
  try {
    return new RegExp(source, "i");
  } catch {
    return null;
  }
}
var MASK_TARGETS = [
  "code",
  "math",
  "inlineMath",
  "image",
  "wikilink",
  "html",
  "url"
];

// src/core/translator.ts
function packBatches(blocks2, charLimit, blockLimit) {
  const batches2 = [];
  let current = [];
  let chars = 0;
  let lastPage;
  for (const b of blocks2) {
    if (current.length > 0 && (chars + b.masked.length > charLimit || current.length >= blockLimit || lastPage !== void 0 && b.pageNo !== lastPage)) {
      batches2.push(current);
      current = [];
      chars = 0;
    }
    current.push(b);
    chars += b.masked.length;
    lastPage = b.pageNo;
  }
  if (current.length) batches2.push(current);
  return batches2;
}

// test/core.test.ts
var passed = 0;
var failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.error(`  \u2717 ${name}${detail ? " \u2014 " + detail : ""}`);
  }
}
var fakeFile = { path: "test.md", basename: "test", extension: "md", stat: { size: 0, mtime: 0, ctime: 0 } };
console.log("segmenter:");
var sample = `---
title: Test Book
tags: [test]
---

# Chapter 1

[p.1]

This is the first paragraph with inline math $x^2 + y^2 = r^2$ and a [[wikilink]].

$$
E = mc^2
$$

- item one
- item two
  - nested

| Col A | Col B |
| --- | --- |
| cell | cell |

> a quote line
> continued

\`\`\`python
def f(): return 1
\`\`\`

[p.2]

Second page paragraph.
`;
var markerRe = resolvePageMarkerRegex("bracket-p", "");
var doc = segment(fakeFile, sample, markerRe, [...MASK_TARGETS]);
check("frontmatter stripped from body", doc.frontmatter.includes("title: Test Book"));
check("no frontmatter block", !doc.blocks.some((b) => b.type === "frontmatter"));
check("detects page markers", doc.hasPageMarkers);
check("three pages (front + p1 + p2)", doc.pages.length === 3, `got ${doc.pages.length}`);
check("pre-marker heading forms a null page", doc.pages[0].pageNo === null && doc.pages[0].blocks.length === 1);
check("page numbers parsed", doc.pages[1].pageNo === 1 && doc.pages[2].pageNo === 2);
check("heading block typed", doc.blocks.some((b) => b.type === "heading" && b.raw === "# Chapter 1"));
check("math block non-translatable", doc.blocks.filter((b) => b.type === "math").every((b) => !b.translatable));
check("code block non-translatable", doc.blocks.some((b) => b.type === "code" && !b.translatable));
check("list grouped as one block", doc.blocks.some((b) => b.type === "list" && b.raw.includes("item one") && b.raw.includes("nested")));
check("table grouped", doc.blocks.some((b) => b.type === "table" && b.raw.includes("Col A")));
check("quote grouped", doc.blocks.some((b) => b.type === "quote"));
check("page stamped on blocks", doc.blocks.every((b) => b.pageNo === null || b.pageNo === 1 || b.pageNo === 2));
var p2blocks = doc.pages[2].blocks;
check("page 2 holds second-paragraph", p2blocks.some((b) => b.raw.includes("Second page paragraph")));
var noMarker = segment(fakeFile, "Just one paragraph here.", null, [...MASK_TARGETS]);
check("no-marker doc has single page, no markers", !noMarker.hasPageMarkers && noMarker.pages.length === 1);
console.log("masker:");
var { masked, map } = maskText(
  "Given $a_1 + b_2$ the formula $$\\int_0^1 x dx$$ and `code_x` plus [[Note|alias]] and https://example.com end.",
  [...MASK_TARGETS]
);
check("inline math masked", /⟦m\d+⟧/.test(masked));
check("display math masked", /⟦M\d+⟧/.test(masked));
check("inline code masked", /⟦c\d+⟧/.test(masked));
check("wikilink masked", /⟦L\d+⟧/.test(masked));
check("url masked", /⟦U\d+⟧/.test(masked));
check("all placeholders unique", new Set(map.keys()).size === map.size);
var cash = maskText("It costs $5 and $10, total $15.", [...MASK_TARGETS]);
check("currency not masked", !/⟦m\d+⟧/.test(cash.masked), cash.masked);
var llmOut = masked.replace(/⟦m0⟧/g, "\u27E6 m0 \u27E7").replace("\u27E6M0\u27E7", "\u27E6M0\u27E7");
var restored = unmaskText(llmOut, map);
check("unmask tolerates spacing drift", restored.includes("$a_1 + b_2$") || restored.includes("$a_1+b_2$"));
var v1 = validatePlaceholders(masked, map);
check("all placeholders present = valid", v1.missing.length === 0);
var v2 = validatePlaceholders(masked.replace("\u27E6M0\u27E7", "\u516C\u5F0F"), map);
check("dropped placeholder detected", v2.missing.includes("\u27E6M0\u27E7"));
var fence = maskText("- item\n  ```js\n  const x = 1;\n  ```\n- next", [...MASK_TARGETS]);
check("indented fence masked", /⟦C0⟧/.test(fence.masked) && !fence.masked.includes("const x"), fence.masked);
console.log("glossary:");
var glossaryMd = `# Glossary

| Term | Translation or LEAVE |
| --- | --- |
| betweenness centrality | LEAVE |
| Docker | LEAVE |
| graph neural network | \u56FE\u795E\u7ECF\u7F51\u7EDC |
| ignored header row handled | |

- bare term
- arrow term => \u7BAD\u5934\u672F\u8BED
`;
var entries = parseGlossaryText(glossaryMd);
var byTerm = (t) => entries.find((e) => e.term.toLowerCase() === t.toLowerCase());
check("parses LEAVE rows", byTerm("betweenness centrality")?.leave === true);
check("parses translation rows", byTerm("graph neural network")?.translation === "\u56FE\u795E\u7ECF\u7F51\u7EDC");
check("parses bare bullets as LEAVE", byTerm("bare term")?.leave === true);
check("parses arrow mapping", byTerm("arrow term")?.translation === "\u7BAD\u5934\u672F\u8BED");
check("header row not an entry", !byTerm("term"));
var leave = validateLeaveTerms(
  "The betweenness centrality metric",
  "\u4E2D\u4ECB\u4E2D\u5FC3\u6027\u5EA6\u91CF",
  entries
);
check("LEAVE violation detected", leave.includes("betweenness centrality"));
var leaveOk = validateLeaveTerms(
  "The betweenness centrality metric",
  "betweenness centrality \u6307\u6807",
  entries
);
check("LEAVE compliance passes", leaveOk.length === 0);
check("prompt section renders", glossaryPromptSection(entries).includes("DO NOT TRANSLATE"));
console.log("batching:");
function mkBlock(index, pageNo, chars) {
  return { index, pageNo, type: "paragraph", raw: "x".repeat(chars), masked: "x".repeat(chars), hash: "h" + index, translatable: true };
}
var blocks = [
  mkBlock(0, 1, 100),
  mkBlock(1, 1, 100),
  mkBlock(2, 2, 100),
  mkBlock(3, 2, 100),
  mkBlock(4, 3, 100)
];
var batches = packBatches(blocks, 250, 10);
check("batches never cross pages", batches.every((b) => new Set(b.map((x) => x.pageNo)).size === 1));
check("page 1 blocks batched together", batches[0].length === 2 && batches[0][0].pageNo === 1);
var bigBlocks = [mkBlock(0, 1, 100), mkBlock(1, 1, 100), mkBlock(2, 1, 100)];
var bigBatches = packBatches(bigBlocks, 250, 10);
check("char limit splits within page", bigBatches.length === 2 && bigBatches[0].length === 2, `got ${bigBatches.length}`);
var oversize = [mkBlock(0, 1, 100), mkBlock(1, 1, 300), mkBlock(2, 1, 100)];
var overBatches = packBatches(oversize, 250, 10);
check("oversized block goes alone", overBatches.length === 3 && overBatches[1].length === 1, `got ${overBatches.length}`);
console.log("loose json:");
check("plain parse", parseLooseJson('{"a":1}')?.a === 1);
check("fenced parse", parseLooseJson('```json\n{"a":2}\n```')?.a === 2);
check("prose-wrapped parse", parseLooseJson('Here you go: {"a":3} hope it helps')?.a === 3);
check("returns null on garbage", parseLooseJson("no json here { broken") === null);
console.log(`
${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
