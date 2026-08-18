/**
 * Core logic tests (run with: npm test). Pure logic — no Obsidian APIs.
 * Covers segmenter, masker, glossary parsing/validation, batching, loose JSON.
 */
import { segment, finalizeDoc } from "../src/core/segmenter";
import { maskText, unmaskText, validatePlaceholders } from "../src/core/masker";
import { parseGlossaryText, glossaryPromptSection, validateLeaveTerms } from "../src/core/glossary";
import { packBatches } from "../src/core/translator";
import { parseLooseJson } from "../src/util";
import { resolvePageMarkerRegex } from "../src/core/presets";
import { MASK_TARGETS } from "../src/core/presets";
import type { Block } from "../src/core/types";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${detail ? " — " + detail : ""}`);
  }
}

const fakeFile = { path: "test.md", basename: "test", extension: "md", stat: { size: 0, mtime: 0, ctime: 0 } } as never;

// ============ Segmenter ============
console.log("segmenter:");
const sample = `---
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

const markerRe = resolvePageMarkerRegex("bracket-p", "");
const doc = segment(fakeFile, sample, markerRe, [...MASK_TARGETS]);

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
const p2blocks = doc.pages[2].blocks;
check("page 2 holds second-paragraph", p2blocks.some((b) => b.raw.includes("Second page paragraph")));

// Markerless doc degrades gracefully.
const noMarker = segment(fakeFile, "Just one paragraph here.", null, [...MASK_TARGETS]);
check("no-marker doc has single page, no markers", !noMarker.hasPageMarkers && noMarker.pages.length === 1);

// ============ Masker ============
console.log("masker:");
const { masked, map } = maskText(
  "Given $a_1 + b_2$ the formula $$\\int_0^1 x dx$$ and `code_x` plus [[Note|alias]] and https://example.com end.",
  [...MASK_TARGETS]
);
check("inline math masked", /⟦m\d+⟧/.test(masked));
check("display math masked", /⟦M\d+⟧/.test(masked));
check("inline code masked", /⟦c\d+⟧/.test(masked));
check("wikilink masked", /⟦L\d+⟧/.test(masked));
check("url masked", /⟦U\d+⟧/.test(masked));
check("all placeholders unique", new Set(map.keys()).size === map.size);

// Currency should NOT be masked.
const cash = maskText("It costs $5 and $10, total $15.", [...MASK_TARGETS]);
check("currency not masked", !/⟦m\d+⟧/.test(cash.masked), cash.masked);

// Round trip with LLM mutations.
const llmOut = masked.replace(/⟦m0⟧/g, "⟦ m0 ⟧").replace("⟦M0⟧", "⟦M0⟧");
const restored = unmaskText(llmOut, map);
check("unmask tolerates spacing drift", restored.includes("$a_1 + b_2$") || restored.includes("$a_1+b_2$"));

const v1 = validatePlaceholders(masked, map);
check("all placeholders present = valid", v1.missing.length === 0);
const v2 = validatePlaceholders(masked.replace("⟦M0⟧", "公式"), map);
check("dropped placeholder detected", v2.missing.includes("⟦M0⟧"));

// Fenced code with indentation (inside list).
const fence = maskText("- item\n  ```js\n  const x = 1;\n  ```\n- next", [...MASK_TARGETS]);
check("indented fence masked", /⟦C0⟧/.test(fence.masked) && !fence.masked.includes("const x"), fence.masked);

// ============ Glossary ============
console.log("glossary:");
const glossaryMd = `# Glossary

| Term | Translation or LEAVE |
| --- | --- |
| betweenness centrality | LEAVE |
| Docker | LEAVE |
| graph neural network | 图神经网络 |
| ignored header row handled | |

- bare term
- arrow term => 箭头术语
`;
const entries = parseGlossaryText(glossaryMd);
const byTerm = (t: string) => entries.find((e) => e.term.toLowerCase() === t.toLowerCase());
check("parses LEAVE rows", byTerm("betweenness centrality")?.leave === true);
check("parses translation rows", byTerm("graph neural network")?.translation === "图神经网络");
check("parses bare bullets as LEAVE", byTerm("bare term")?.leave === true);
check("parses arrow mapping", byTerm("arrow term")?.translation === "箭头术语");
check("header row not an entry", !byTerm("term"));
const leave = validateLeaveTerms(
  "The betweenness centrality metric",
  "中介中心性度量",
  entries
);
check("LEAVE violation detected", leave.includes("betweenness centrality"));
const leaveOk = validateLeaveTerms(
  "The betweenness centrality metric",
  "betweenness centrality 指标",
  entries
);
check("LEAVE compliance passes", leaveOk.length === 0);
check("prompt section renders", glossaryPromptSection(entries).includes("DO NOT TRANSLATE"));

// ============ Batching ============
console.log("batching:");
function mkBlock(index: number, pageNo: number | null, chars: number): Block {
  return { index, pageNo, type: "paragraph", raw: "x".repeat(chars), masked: "x".repeat(chars), hash: "h" + index, translatable: true };
}
const blocks = [
  mkBlock(0, 1, 100),
  mkBlock(1, 1, 100),
  mkBlock(2, 2, 100),
  mkBlock(3, 2, 100),
  mkBlock(4, 3, 100),
];
const batches = packBatches(blocks, 250, 10);
check("batches never cross pages", batches.every((b) => new Set(b.map((x) => x.pageNo)).size === 1));
check("page 1 blocks batched together", batches[0].length === 2 && batches[0][0].pageNo === 1);
const bigBlocks = [mkBlock(0, 1, 100), mkBlock(1, 1, 100), mkBlock(2, 1, 100)];
const bigBatches = packBatches(bigBlocks, 250, 10);
check("char limit splits within page", bigBatches.length === 2 && bigBatches[0].length === 2, `got ${bigBatches.length}`);
const oversize = [mkBlock(0, 1, 100), mkBlock(1, 1, 300), mkBlock(2, 1, 100)];
const overBatches = packBatches(oversize, 250, 10);
check("oversized block goes alone", overBatches.length === 3 && overBatches[1].length === 1, `got ${overBatches.length}`);

// ============ Loose JSON ============
console.log("loose json:");
check("plain parse", parseLooseJson('{"a":1}')?.a === 1);
check("fenced parse", parseLooseJson('```json\n{"a":2}\n```')?.a === 2);
check("prose-wrapped parse", parseLooseJson('Here you go: {"a":3} hope it helps')?.a === 3);
check("returns null on garbage", parseLooseJson("no json here { broken") === null);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
