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

export const BILINGUAL_VIEW_TYPE = "parallel-reader-view";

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
    return this.file ? `${this.file.basename} · Parallel Reader` : "Parallel Reader";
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
    this.contentEl.addClass("parallel-reader-view");
    this.toolbarEl = this.contentEl.createDiv({ cls: "parallel-reader-toolbar" });
    this.bodyEl = this.contentEl.createDiv({ cls: "parallel-reader-body" });
    this.originalPane = new PaneState(this.bodyEl.createDiv({ cls: "parallel-reader-pane is-original" }));
    this.translationPane = new PaneState(this.bodyEl.createDiv({ cls: "parallel-reader-pane is-trans" }));
    this.attachScrollSync(this.originalPane, this.translationPane);
    this.attachScrollSync(this.translationPane, this.originalPane);
    this.applyLayout();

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

  private renderEmpty(): void {
    this.originalPane.el.createEl("p", {
      cls: "parallel-reader-block is-untranslated",
      text: "Open a markdown note, then run “Parallel Reader: Open bilingual view”.",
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
      tb.createSpan({ cls: "parallel-reader-progress", text: "No document" });
      return;
    }

    const iconBtn = (icon: string, tooltip: string, onClick: () => void) => {
      const b = tb.createEl("button", { cls: "clickable-icon" });
      setIcon(b, icon);
      b.setAttribute("aria-label", tooltip);
      b.onclick = onClick;
      return b;
    };

    iconBtn(
      this.layout === "horizontal" ? "columns-2" : "rows-2",
      "Toggle side-by-side / stacked",
      () => {
        this.layout = this.layout === "horizontal" ? "vertical" : "horizontal";
        this.applyLayout();
        this.renderToolbar();
      }
    );

    iconBtn("book-open", `Pane: ${this.paneMode}`, () => {
      const order: PaneMode[] = ["both", "original", "translation"];
      this.paneMode = order[(order.indexOf(this.paneMode) + 1) % order.length];
      this.applyPaneMode();
      this.renderToolbar();
    });

    iconBtn("file-text", "Toggle paged mode", () => {
      this.pagedMode = !this.pagedMode;
      this.renderAll();
      this.renderToolbar();
    });

    iconBtn(this.syncLocked ? "link" : "unlink", `Scroll sync: ${this.syncLocked ? "on" : "off"}`, () => {
      this.syncLocked = !this.syncLocked;
      this.renderToolbar();
    });

    if (this.doc.hasPageMarkers) {
      const prev = tb.createEl("button", { text: "◀", cls: "clickable-icon" });
      prev.setAttribute("aria-label", "Previous page");
      prev.onclick = () => this.gotoPageDelta(-1);

      this.pageNavText = tb.createEl("input", { type: "text" });
      this.pageNavText.value = this.currentPageLabel();
      this.pageNavText.placeholder = "page #";
      this.pageNavText.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          const n = parseInt(this.pageNavText!.value, 10);
          if (!Number.isNaN(n)) this.gotoPageNo(n);
        }
      });

      const next = tb.createEl("button", { text: "▶", cls: "clickable-icon" });
      next.setAttribute("aria-label", "Next page");
      next.onclick = () => this.gotoPageDelta(1);
    }

    tb.createDiv({ cls: "parallel-reader-spacer" });

    this.progressEl = tb.createSpan({ cls: "parallel-reader-progress" });
    this.updateProgress();

    const translateBtn = tb.createEl("button", { text: this.pagedMode ? "Translate page" : "Translate", cls: "mod-cta" });
    translateBtn.onclick = () => {
      void this.plugin.translateFileInteractive(this.file!, {
        pageNo: this.pagedMode ? this.currentPageNumber() : undefined,
      });
    };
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
      this.progressEl.setText(total ? `${done}/${total} pages translated` : "");
      return;
    }
    const total = this.doc.blocks.filter((b) => b.translatable).length;
    const done = this.doc.blocks.filter((b) => {
      const s = this.store!.blocks[String(b.index)];
      return b.translatable && s && s.hash === b.hash && (s.status === "ok" || s.status === "warn");
    }).length;
    this.progressEl.setText(total ? `${done}/${total} translated` : "");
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

    this.originalPane.el.createDiv({ cls: "parallel-reader-pane-title", text: "Original" });
    this.translationPane.el.createDiv({ cls: "parallel-reader-pane-title", text: "Translation" });

    const pageLevel = this.store?.mode === "page";
    const pageEntries: [number, (typeof this.doc.pages)[number]][] = this.pagedMode
      ? this.doc.pages[this.currentPage]
        ? [[this.currentPage, this.doc.pages[this.currentPage]]]
        : []
      : this.doc.pages.map((p, i) => [i, p] as [number, (typeof this.doc.pages)[number]]);
    for (const [pageIdx, page] of pageEntries) {
      if (!this.pagedMode) {
        const label = page.pageNo !== null ? `Page ${page.pageNo}` : "Front matter";
        this.originalPane.el.createDiv({ cls: "parallel-reader-page-divider", text: label });
        this.translationPane.el.createDiv({ cls: "parallel-reader-page-divider", text: label });
      }
      for (const block of page.blocks) {
        this.renderBlock(this.originalPane, block, "original");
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
      cls: "parallel-reader-block",
      attr: { "data-index": `page-${pageIdx}` },
    });
    this.translationPane.blocks.push(el);
    const stored = this.store?.blocks[String(pageIdx)];
    const hash = this.pageHashes[pageIdx];
    if (stored && stored.hash === hash && (stored.status === "ok" || stored.status === "warn")) {
      if (stored.status === "warn") el.addClass("is-warn");
      this.scheduleMarkdown(el, stored.translated);
    } else if (stored && stored.status === "failed") {
      el.addClass("is-failed");
      el.createSpan({ text: `⚠ ${stored.error ?? "page translation failed"} — click to retry` });
      el.onclick = () => this.retryPage(pageIdx);
    } else {
      el.addClass("is-untranslated");
      el.createSpan({ text: "Not translated — click to translate this page" });
      el.onclick = () => this.retryPage(pageIdx);
    }
  }

  private retryPage(pageIdx: number): void {
    const pdfPath = this.store?.pdfPath;
    if (!pdfPath || !this.file) {
      new Notice("This page needs a vision re-import: run “Import PDF and translate” again.");
      return;
    }
    void this.plugin.retryPdfPage(pdfPath, pageIdx + 1, this.file);
  }

  private applyPaneMode(): void {
    this.originalPane.el.toggleClass("parallel-reader-hidden", this.paneMode === "translation");
    this.translationPane.el.toggleClass("parallel-reader-hidden", this.paneMode === "original");
  }

  private renderBlock(pane: PaneState, block: Block, side: "original" | "translation"): void {
    const el = pane.el.createDiv({
      cls: "parallel-reader-block",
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
      el.createSpan({ text: `⚠ ${stored.error ?? "translation failed"} — click to retry` });
      el.onclick = () => {
        void this.plugin.translateFileInteractive(this.file!, { blockIndexes: [block.index] });
      };
    } else {
      el.addClass("is-untranslated");
      el.createSpan({ text: "Not translated — click to translate this page" });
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
    const idx = this.topVisibleIndex(source);
    if (idx === null) return;
    const targetEl = target.blocks.find((b) => b.getAttribute("data-index") === String(idx));
    if (!targetEl) return;
    target.programmaticScroll = true;
    targetEl.scrollIntoView({ block: "start", behavior: "auto" });
    // Fallback clear in case no scroll event fires (element already in view).
    setTimeout(() => {
      target.programmaticScroll = false;
    }, 200);
  }, 60);

  private topVisibleIndex(pane: PaneState): number | null {
    const containerTop = pane.el.getBoundingClientRect().top;
    let best: HTMLElement | null = null;
    for (const el of pane.blocks) {
      const r = el.getBoundingClientRect();
      if (r.top - containerTop <= 120) best = el;
      else break;
    }
    const idx = best?.getAttribute("data-index");
    return idx !== null && idx !== undefined ? parseInt(idx, 10) : null;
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
      new Notice(`Page ${pageNo} not found.`);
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

  /** Jump when the source is a PDF opened next to this view (best effort). */
  private notifyPdfViewer(): void {
    const pageNo = this.currentPageNumber();
    if (pageNo === undefined) return;
    this.plugin.syncPdfViewerPage(pageNo);
  }
}
