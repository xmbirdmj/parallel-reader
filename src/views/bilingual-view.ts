import {
  Component,
  ItemView,
  MarkdownRenderer,
  Notice,
  setIcon,
  TFile,
  ViewStateResult,
  WorkspaceLeaf,
} from "obsidian";
import type { ParallelReaderPlugin } from "../main";
import type { Block, SegmentedDoc, TranslationStoreData } from "../core/types";
import { TranslationStore } from "../core/store";
import { finalizeDoc, segment } from "../core/segmenter";
import { resolvePageMarkerRegex } from "../core/presets";
import type { LayoutMode, PaneMode } from "../settings";
import { debounce, sha256 } from "../util";
import { L } from "../i18n";

export const BILINGUAL_VIEW_TYPE = "pagesync-translate-view";

class PaneState {
  readonly blocks: HTMLElement[] = [];
  programmaticScroll = false;
  constructor(readonly el: HTMLElement) {}
}

/**
 * Side-by-side original/translation reading view with block-level sync scroll,
 * page dividers, jump-to-page and an optional paged mode.
 */
export class BilingualView extends ItemView {
  file: TFile | null = null;
  private doc: SegmentedDoc | null = null;
  private store: TranslationStoreData | null = null;
  /** Per-page content hashes for page-mode stores (PDF vision imports). */
  private pageHashes: string[] = [];
  private paneComponents: Component[] = [];

  private toolbarEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private originalPane!: PaneState;
  private translationPane!: PaneState;
  private pageNavText: HTMLInputElement | null = null;
  private progressEl: HTMLElement | null = null;

  private layout: LayoutMode;
  private paneMode: PaneMode;
  private pagedMode: boolean;
  private currentPage = 0; // index into doc.pages

  private syncLocked = true;
  private lazyObserver: IntersectionObserver | null = null;
  /** Page-granular translation store (PDF vision imports) — syncs by page, not block. */
  private pageModeStore = false;
  /** block.index → page index, for page-mode scroll alignment. */
  private blockToPage = new Map<number, number>();

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ParallelReaderPlugin) {
    super(leaf);
    this.layout = plugin.settings.layout;
    this.paneMode = plugin.settings.paneMode;
    this.pagedMode = plugin.settings.pagedMode;
    this.navigation = false;
  }

  getViewType(): string {
    return BILINGUAL_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file ? `${this.file.basename} · PageSync Translate` : "PageSync Translate";
  }

  getIcon(): string {
    return "languages";
  }

  getState(): Record<string, unknown> {
    return { ...super.getState(), file: this.file?.path ?? null, page: this.currentPage };
  }

  async setState(state: Record<string, unknown>, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const file = state.file as string | null;
    if (file) {
      const f = this.app.vault.getFileByPath(file);
      if (f) await this.openFile(f, state.page as number | undefined);
    }
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("pagesync-translate-view");
    this.toolbarEl = this.contentEl.createDiv({ cls: "pagesync-translate-toolbar" });
    this.bodyEl = this.contentEl.createDiv({ cls: "pagesync-translate-body" });
    this.originalPane = new PaneState(this.bodyEl.createDiv({ cls: "pagesync-translate-pane is-original" }));
    this.translationPane = new PaneState(this.bodyEl.createDiv({ cls: "pagesync-translate-pane is-trans" }));
    this.attachScrollSync(this.originalPane, this.translationPane);
    this.attachScrollSync(this.translationPane, this.originalPane);
    this.applyLayout();
    this.applyReaderStyle();
    // Dismiss the Aa popover on outside clicks.
    this.registerDomEvent(document, "mousedown", (evt: MouseEvent) => {
      if (!this.readerSettingsEl) return;
      const t = evt.target as HTMLElement | null;
      if (t?.closest(".pagesync-translate-readersettings")) return;
      if (t?.closest('[data-pr-action="toggle-readersettings"]')) return;
      this.closeReaderSettings();
    });

    if (!this.file) {
      const active = this.app.workspace.getActiveFile();
      if (active && active.extension === "md") {
        await this.openFile(active);
      } else {
        this.renderEmpty();
      }
    } else {
      this.renderAll();
      this.renderToolbar();
    }
  }

  async onClose(): Promise<void> {
    this.lazyObserver?.disconnect();
    this.unloadPaneComponents();
  }

  private unloadPaneComponents(): void {
    for (const c of this.paneComponents) c.unload();
    this.paneComponents = [];
  }

  private applyLayout(): void {
    this.bodyEl.toggleClass("is-vertical", this.layout === "vertical");
  }

  // ============ Reader appearance (WeChat-style) ============

  private readerSettingsEl: HTMLElement | null = null;

  private applyReaderStyle(): void {
    const s = this.plugin.settings;
    this.contentEl.style.setProperty("--pr-font-size", `${s.readerFontSize}px`);
    this.contentEl.style.setProperty("--pr-line-height", String(s.readerLineHeight));
    for (const t of ["paper", "sepia", "green", "night"] as const) {
      this.contentEl.removeClass(`pagesync-translate-theme-${t}`);
    }
    this.contentEl.addClass(`pagesync-translate-theme-${s.readerTheme}`);
  }

  private closeReaderSettings(): void {
    this.readerSettingsEl?.remove();
    this.readerSettingsEl = null;
  }

  private toggleReaderSettings(): void {
    if (this.readerSettingsEl) {
      this.closeReaderSettings();
      return;
    }
    const s = this.plugin.settings;
    const pop = this.toolbarEl.createDiv({ cls: "pagesync-translate-readersettings" });

    // Font size row: A- 16 A+
    const fontRow = pop.createDiv({ cls: "pagesync-translate-rs-row" });
    fontRow.createSpan({ cls: "pagesync-translate-rs-label", text: L("Font size", "字体大小") });
    const smaller = fontRow.createEl("button", { text: "A−", cls: "clickable-icon" });
    const sizeLabel = fontRow.createSpan({ cls: "pagesync-translate-rs-value", text: `${s.readerFontSize}` });
    const larger = fontRow.createEl("button", { text: "A+", cls: "clickable-icon" });
    const setSize = async (delta: number) => {
      s.readerFontSize = Math.min(24, Math.max(12, s.readerFontSize + delta));
      sizeLabel.setText(String(s.readerFontSize));
      this.applyReaderStyle();
      await this.plugin.saveSettings();
    };
    smaller.onclick = () => void setSize(-1);
    larger.onclick = () => void setSize(1);

    // Line height row: compact / normal / loose.
    const lhRow = pop.createDiv({ cls: "pagesync-translate-rs-row" });
    lhRow.createSpan({ cls: "pagesync-translate-rs-label", text: L("Line height", "行距") });
    for (const [value, label] of [
      ["1.5", L("Compact", "紧凑")],
      ["1.7", L("Normal", "标准")],
      ["2.0", L("Loose", "宽松")],
    ] as const) {
      const b = lhRow.createEl("button", {
        text: label,
        cls: s.readerLineHeight === parseFloat(value) ? "pagesync-translate-rs-chip is-active" : "pagesync-translate-rs-chip",
      });
      b.onclick = async () => {
        s.readerLineHeight = parseFloat(value);
        this.applyReaderStyle();
        await this.plugin.saveSettings();
        this.closeReaderSettings();
        this.toggleReaderSettings(); // re-render active chip
      };
    }

    // Theme row: paper / sepia / green / night swatches.
    const themeRow = pop.createDiv({ cls: "pagesync-translate-rs-row" });
    themeRow.createSpan({ cls: "pagesync-translate-rs-label", text: L("Theme", "主题") });
    for (const [value, label, swatch] of [
      ["paper", L("Paper", "纸张"), "var(--background-primary)"],
      ["sepia", L("Sepia", "米黄"), "#f2ead3"],
      ["green", L("Green", "护眼绿"), "#cfe8d0"],
      ["night", L("Night", "夜间"), "#15171c"],
    ] as const) {
      const b = themeRow.createEl("button", {
        cls: s.readerTheme === value ? "pagesync-translate-rs-swatch is-active" : "pagesync-translate-rs-swatch",
        attr: { "aria-label": label, title: label },
      });
      b.style.background = swatch;
      b.onclick = async () => {
        s.readerTheme = value as typeof s.readerTheme;
        this.applyReaderStyle();
        await this.plugin.saveSettings();
        this.closeReaderSettings();
        this.toggleReaderSettings();
      };
    }

    this.readerSettingsEl = pop;
  }

  private renderEmpty(): void {
    this.originalPane.el.createEl("p", {
      cls: "pagesync-translate-block is-untranslated",
      text: L("Open a markdown note, then run “PageSync Translate: Open bilingual view”.", "请先打开一个 Markdown 笔记，再运行「打开双语对照视图」。"),
    });
  }

  /** Open (or switch) the document shown in this view. */
  async openFile(file: TFile, page?: number): Promise<void> {
    this.file = file;
    this.currentPage = page ?? 0;
    await this.reload();
    this.renderAll();
    this.renderToolbar();
  }

  /** Re-segment the source and reload the translation cache. */
  async reload(): Promise<void> {
    if (!this.file) return;
    const content = await this.app.vault.read(this.file);
    const markerRegex = resolvePageMarkerRegex(
      this.plugin.settings.pageMarkerPreset,
      this.plugin.settings.pageMarkerCustomRegex
    );
    this.doc = await finalizeDoc(
      segment(this.file, content, markerRegex, this.plugin.settings.maskTargets)
    );
    if (this.currentPage >= this.doc.pages.length) this.currentPage = 0;
    const storeManager = new TranslationStore(this.app, this.plugin.settings.cacheFolder);
    this.store = await storeManager.load(this.file);
    this.pageModeStore = this.store?.mode === "page";
    this.pageHashes = [];
    if (this.store?.mode === "page") {
      for (const page of this.doc.pages) {
        this.pageHashes.push(await sha256(page.blocks.map((b) => b.raw).join("\n\n")));
      }
    }
  }

  /** Called by the queue after translations for this file changed. */
  async refreshTranslations(): Promise<void> {
    await this.reload();
    this.renderAll();
    this.renderToolbar();
  }

  // ============ Toolbar ============

  private renderToolbar(): void {
    const tb = this.toolbarEl;
    tb.empty();
    this.pageNavText = null;
    this.progressEl = null;

    if (!this.doc || !this.file) {
      tb.createSpan({ cls: "pagesync-translate-progress", text: L("No document", "未打开文档") });
      return;
    }

    const iconBtn = (icon: string, tooltip: string, onClick: () => void, active = false) => {
      const b = tb.createEl("button", { cls: active ? "clickable-icon is-active" : "clickable-icon" });
      setIcon(b, icon);
      b.setAttribute("aria-label", tooltip);
      b.onclick = onClick;
      return b;
    };

    iconBtn(
      this.layout === "horizontal" ? "columns-2" : "rows-2",
      L("Toggle side-by-side / stacked", "切换左右/上下分栏"),
      () => {
        this.layout = this.layout === "horizontal" ? "vertical" : "horizontal";
        new Notice(
          this.layout === "horizontal"
            ? L("Layout: side by side", "分栏：左右")
            : L("Layout: stacked", "分栏：上下")
        );
        this.applyLayout();
        this.renderToolbar();
      },
      this.layout === "vertical"
    );

    const paneLabel = (m: PaneMode) =>
      m === "both" ? L("Both panes", "双语对照") : m === "original" ? L("Original only", "仅原文") : L("Translation only", "仅译文");
    iconBtn(
      "book-open",
      L("Pane", "栏位") + `: ${paneLabel(this.paneMode)}`,
      () => {
        const order: PaneMode[] = ["both", "original", "translation"];
        this.paneMode = order[(order.indexOf(this.paneMode) + 1) % order.length];
        new Notice(`${L("Pane", "栏位")}: ${paneLabel(this.paneMode)}`);
        this.applyPaneMode();
        this.renderToolbar();
      },
      this.paneMode !== "both"
    );

    iconBtn(
      "file-text",
      L("Toggle paged mode", "切换翻页模式"),
      () => {
        this.pagedMode = !this.pagedMode;
        new Notice(
          this.pagedMode
            ? L("Paged mode: on (one page at a time)", "翻页模式：开（一次一页）")
            : L("Paged mode: off (continuous scroll)", "翻页模式：关（连续滚动）")
        );
        this.renderAll();
        this.renderToolbar();
      },
      this.pagedMode
    );

    iconBtn(
      this.syncLocked ? "link" : "unlink",
      L(`Scroll sync: ${this.syncLocked ? "on" : "off"}`, `同步滚动：${this.syncLocked ? "开" : "关"}`),
      () => {
        this.syncLocked = !this.syncLocked;
        new Notice(
          this.syncLocked
            ? L("Scroll sync: on", "同步滚动：开")
            : L("Scroll sync: off", "同步滚动：关")
        );
        this.renderToolbar();
      },
      !this.syncLocked
    );

    iconBtn("file-output", L("Export bilingual document", "导出双语文档"), () => {
      if (this.file) this.plugin.openExportDialog(this.file);
    });

    const aaBtn = tb.createEl("button", { cls: "clickable-icon", attr: { "data-pr-action": "toggle-readersettings" } });
    aaBtn.setText("Aa");
    aaBtn.setAttribute("aria-label", L("Font, spacing and theme", "字体、行距与主题"));
    aaBtn.onclick = () => this.toggleReaderSettings();

    if (this.doc.hasPageMarkers) {
      const prev = tb.createEl("button", { text: "◀", cls: "clickable-icon" });
      prev.setAttribute("aria-label", L("Previous page", "上一页"));
      prev.onclick = () => this.gotoPageDelta(-1);

      this.pageNavText = tb.createEl("input", { type: "text" });
      this.pageNavText.value = this.currentPageLabel();
      this.pageNavText.placeholder = L("page #", "页码");
      this.pageNavText.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && this.pageNavText) {
          const n = parseInt(this.pageNavText.value, 10);
          if (!Number.isNaN(n)) this.gotoPageNo(n);
        }
      });

      const next = tb.createEl("button", { text: "▶", cls: "clickable-icon" });
      next.setAttribute("aria-label", L("Next page", "下一页"));
      next.onclick = () => this.gotoPageDelta(1);
    }

    tb.createDiv({ cls: "pagesync-translate-spacer" });

    this.progressEl = tb.createSpan({ cls: "pagesync-translate-progress" });
    this.updateProgress();

    if (this.store?.mode === "page") {
      const failed = Object.values(this.store.blocks).filter((b) => b.status === "failed").length;
      if (failed > 0) {
        const retryBtn = tb.createEl("button", {
          text: L(`Retry failed pages (${failed})`, `重试失败页（${failed}）`),
          cls: "mod-warning",
        });
        retryBtn.onclick = () => {
          if (this.file) void this.plugin.retryFailedPdfPages(this.file);
        };
      }
    } else {
      // Block-granular document: normal translate button. (Page-mode docs are
      // translated at import time; the button must not start a block run.)
      const translateBtn = tb.createEl("button", {
        text: this.pagedMode ? L("Translate page", "翻译本页") : L("Translate", "翻译"),
        cls: "mod-cta",
      });
      translateBtn.onclick = () => {
        void this.plugin.translateFileInteractive(this.file!, {
          pageNo: this.pagedMode ? this.currentPageNumber() : undefined,
        });
      };
    }
  }

  private currentPageLabel(): string {
    const page = this.doc?.pages[this.currentPage];
    return page && page.pageNo !== null ? String(page.pageNo) : "front";
  }

  private currentPageNumber(): number | undefined {
    const page = this.doc?.pages[this.currentPage];
    return page && page.pageNo !== null ? page.pageNo : undefined;
  }

  private updateProgress(): void {
    if (!this.progressEl || !this.doc || !this.store) return;
    if (this.store.mode === "page") {
      const total = this.doc.pages.length;
      const done = this.doc.pages.filter((_, i) => {
        const s = this.store!.blocks[String(i)];
        return s && s.hash === this.pageHashes[i] && (s.status === "ok" || s.status === "warn");
      }).length;
      this.progressEl.setText(total ? L(`${done}/${total} pages translated`, `已翻译 ${done}/${total} 页`) : "");
      return;
    }
    const total = this.doc.blocks.filter((b) => b.translatable).length;
    const done = this.doc.blocks.filter((b) => {
      const s = this.store!.blocks[String(b.index)];
      return b.translatable && s && s.hash === b.hash && (s.status === "ok" || s.status === "warn");
    }).length;
    this.progressEl.setText(total ? L(`${done}/${total} translated`, `已翻译 ${done}/${total}`) : "");
  }

  // ============ Rendering ============

  private renderAll(): void {
    if (!this.doc) return;
    this.lazyObserver?.disconnect();
    this.unloadPaneComponents();
    for (const pane of [this.originalPane, this.translationPane]) {
      pane.el.empty();
      pane.blocks.length = 0;
    }

    this.originalPane.el.createDiv({ cls: "pagesync-translate-pane-title", text: L("Original", "原文") });
    this.translationPane.el.createDiv({ cls: "pagesync-translate-pane-title", text: L("Translation", "译文") });

    const pageLevel = this.store?.mode === "page";
    this.blockToPage.clear();
    const pageEntries: [number, (typeof this.doc.pages)[number]][] = this.pagedMode
      ? this.doc.pages[this.currentPage]
        ? [[this.currentPage, this.doc.pages[this.currentPage]]]
        : []
      : this.doc.pages.map((p, i) => [i, p] as [number, (typeof this.doc.pages)[number]]);
    for (const [pageIdx, page] of pageEntries) {
      if (!this.pagedMode) {
        const label = page.pageNo !== null ? L(`Page ${page.pageNo}`, `第 ${page.pageNo} 页`) : L("Front matter", "前言");
        this.originalPane.el.createDiv({ cls: "pagesync-translate-page-divider", text: label, attr: { "data-page-idx": String(pageIdx) } });
        this.translationPane.el.createDiv({ cls: "pagesync-translate-page-divider", text: label, attr: { "data-page-idx": String(pageIdx) } });
      }
      for (const block of page.blocks) {
        this.renderBlock(this.originalPane, block, "original");
        this.blockToPage.set(block.index, pageIdx);
      }
      if (pageLevel) {
        this.renderPageTranslation(pageIdx, page);
      } else {
        for (const block of page.blocks) {
          this.renderBlock(this.translationPane, block, "translation");
        }
      }
    }
    this.applyPaneMode();
    this.setupLazyRender();
  }

  /** Page-granular translation rendering for PDF vision imports. */
  private renderPageTranslation(pageIdx: number, page: { blocks: Block[]; pageNo: number | null }): void {
    const el = this.translationPane.el.createDiv({
      cls: "pagesync-translate-block",
      attr: { "data-index": `page-${pageIdx}`, "data-page-idx": String(pageIdx) },
    });
    this.translationPane.blocks.push(el);
    const stored = this.store?.blocks[String(pageIdx)];
    const hash = this.pageHashes[pageIdx];
    if (stored && stored.hash === hash && (stored.status === "ok" || stored.status === "warn")) {
      if (stored.status === "warn") el.addClass("is-warn");
      this.scheduleMarkdown(el, stored.translated);
    } else if (stored && stored.status === "failed") {
      el.addClass("is-failed");
      el.createSpan({ text: `⚠ ${stored.error ?? L("page translation failed", "本页翻译失败")} — ${L("click to retry", "点击重试")}` });
      el.onclick = () => this.retryPage(pageIdx);
    } else {
      el.addClass("is-untranslated");
      el.createSpan({ text: L("Not translated — click to translate this page", "未翻译——点击翻译本页") });
      el.onclick = () => this.retryPage(pageIdx);
    }
  }

  private retryPage(pageIdx: number): void {
    const pdfPath = this.store?.pdfPath;
    if (!pdfPath || !this.file) {
      new Notice(L("This page needs a vision re-import: run “Import PDF and translate” again.", "此页需要重新视觉导入：请再次运行「导入 PDF 并翻译」。"));
      return;
    }
    void this.plugin.retryPdfPage(pdfPath, pageIdx + 1, this.file);
  }

  private applyPaneMode(): void {
    this.originalPane.el.toggleClass("pagesync-translate-hidden", this.paneMode === "translation");
    this.translationPane.el.toggleClass("pagesync-translate-hidden", this.paneMode === "original");
  }

  private renderBlock(pane: PaneState, block: Block, side: "original" | "translation"): void {
    const el = pane.el.createDiv({
      cls: "pagesync-translate-block",
      attr: { "data-index": String(block.index) },
    });
    pane.blocks.push(el);

    if (side === "original" || !block.translatable) {
      this.scheduleMarkdown(el, block.raw);
      return;
    }

    const stored = this.store ? this.store.blocks[String(block.index)] : undefined;
    if (stored && stored.hash === block.hash && (stored.status === "ok" || stored.status === "warn")) {
      if (stored.status === "warn") el.addClass("is-warn");
      this.scheduleMarkdown(el, stored.translated);
    } else if (stored && stored.status === "failed") {
      el.addClass("is-failed");
      el.createSpan({ text: `⚠ ${stored.error ?? L("translation failed", "翻译失败")} — ${L("click to retry", "点击重试")}` });
      el.onclick = () => {
        void this.plugin.translateFileInteractive(this.file!, { blockIndexes: [block.index] });
      };
    } else {
      el.addClass("is-untranslated");
      el.createSpan({ text: L("Not translated — click to translate this page", "未翻译——点击翻译本页") });
      el.onclick = () => {
        void this.plugin.translateFileInteractive(this.file!, { pageNo: block.pageNo ?? undefined });
      };
    }
  }

  /**
   * Render markdown lazily: plain-text preview now, full MarkdownRenderer
   * (MathJax included) when the block nears the viewport. Keeps 1000-block
   * books responsive.
   */
  private scheduleMarkdown(el: HTMLElement, md: string): void {
    el.setAttribute("data-md", md);
    el.setText(md.trim());
  }

  private setupLazyRender(): void {
    this.lazyObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.lazyObserver?.unobserve(el);
          const md = el.getAttribute("data-md");
          if (md !== null) this.renderMarkdownNow(el, md);
        }
      },
      { root: null, rootMargin: "800px 0px" }
    );
    const all = [...this.originalPane.blocks, ...this.translationPane.blocks];
    for (const el of all) {
      if (el.hasAttribute("data-md")) this.lazyObserver.observe(el);
    }
  }

  private renderMarkdownNow(el: HTMLElement, md: string): void {
    const component = new Component();
    component.load();
    this.paneComponents.push(component);
    el.empty();
    void MarkdownRenderer.render(this.app, md, el, this.file?.path ?? "", component);
  }

  // ============ Scroll sync ============

  private attachScrollSync(source: PaneState, target: PaneState): void {
    this.registerDomEvent(source.el, "scroll", () => {
      if (!this.syncLocked || this.paneMode !== "both") return;
      if (source.programmaticScroll) {
        source.programmaticScroll = false;
        return;
      }
      this.syncDebounced(source, target);
    });
  }

  private syncDebounced = debounce((source: PaneState, target: PaneState) => {
    const el = this.topVisibleEl(source);
    if (!el) return;
    let targetEl: HTMLElement | undefined;
    if (this.pageModeStore) {
      // Page-mode stores (PDF vision imports): the translation pane holds one
      // block per page while the original holds paragraphs — align by page.
      const pageIdx = this.pageIdxForEl(el);
      if (pageIdx === null) return;
      targetEl = target.blocks.find((b) => b.getAttribute("data-page-idx") === String(pageIdx))
        ?? target.blocks.find(
            (b) =>
              b.hasAttribute("data-index") &&
              this.blockToPage.get(parseInt(b.getAttribute("data-index") ?? "-1", 10)) === pageIdx
          );
    } else {
      const idx = el.getAttribute("data-index");
      targetEl = target.blocks.find((b) => b.getAttribute("data-index") === idx);
    }
    if (!targetEl) return;
    // Mirror how far the source has scrolled into its current block, scaled
    // by the target block's height, so both panes read the same spot instead
    // of the target snapping flush to the top.
    const srcCut = source.el.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const ratio = el.offsetHeight > 0 ? targetEl.offsetHeight / el.offsetHeight : 1;
    target.programmaticScroll = true;
    targetEl.scrollIntoView({ block: "start", behavior: "auto" });
    if (srcCut > 0) target.el.scrollTop += srcCut * ratio;
    // Fallback clear in case no scroll event fires (element already in view).
    window.setTimeout(() => {
      target.programmaticScroll = false;
    }, 200);
  }, 60);

  /** First block element whose top is within the upper part of the pane. */
  private topVisibleEl(pane: PaneState): HTMLElement | null {
    const containerTop = pane.el.getBoundingClientRect().top;
    let best: HTMLElement | null = null;
    for (const el of pane.blocks) {
      const r = el.getBoundingClientRect();
      if (r.top - containerTop <= 32) best = el;
      else break;
    }
    return best;
  }

  /** Page index for a block element, in either pane of a page-mode document. */
  private pageIdxForEl(el: HTMLElement): number | null {
    const idxAttr = el.getAttribute("data-index");
    if (idxAttr?.startsWith("page-")) return parseInt(idxAttr.slice(5), 10);
    if (idxAttr !== null) {
      const mapped = this.blockToPage.get(parseInt(idxAttr, 10));
      if (mapped !== undefined) return mapped;
    }
    const pageIdxAttr = el.getAttribute("data-page-idx");
    return pageIdxAttr !== null ? parseInt(pageIdxAttr, 10) : null;
  }

  // ============ Page navigation ============

  private gotoPageDelta(delta: number): void {
    if (!this.doc) return;
    const next = Math.min(this.doc.pages.length - 1, Math.max(0, this.currentPage + delta));
    this.currentPage = next;
    this.renderAll();
    this.renderToolbar();
    this.notifyPdfViewer();
  }

  private gotoPageNo(pageNo: number): void {
    if (!this.doc) return;
    const idx = this.doc.pages.findIndex((p) => p.pageNo === pageNo);
    if (idx === -1) {
      new Notice(L(`Page ${pageNo} not found.`, `未找到第 ${pageNo} 页。`));
      return;
    }
    this.currentPage = idx;
    this.renderAll();
    this.renderToolbar();
    this.notifyPdfViewer();
  }

  /** Public: jump to an original page number (used by the page-jump command). */
  jumpToPageNo(pageNo: number): void {
    this.gotoPageNo(pageNo);
  }

  /** Public: re-apply font/spacing/theme (settings changed elsewhere). */
  applyReaderStylePublic(): void {
    this.applyReaderStyle();
  }

  /** Jump when the source is a PDF opened next to this view (best effort). */
  private notifyPdfViewer(): void {
    const pageNo = this.currentPageNumber();
    if (pageNo === undefined) return;
    this.plugin.syncPdfViewerPage(pageNo);
  }
}
