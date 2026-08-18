import {
  App,
  Editor,
  FuzzySuggestModal,
  Menu,
  Modal,
  Notice,
  Plugin,
  Setting,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import {
  DEFAULT_SETTINGS,
  ParallelReaderSettingTab,
  type ParallelReaderSettings,
} from "./settings";
import { AnthropicEngine } from "./engines/anthropic";
import { GeminiEngine } from "./engines/gemini";
import { OpenAiCompatEngine } from "./engines/openai-compat";
import type { TranslationEngine } from "./engines/types";
import { DocumentTranslator, notifyDone, type BatchFailure, type TranslationPlan } from "./core/translator";
import { EngineError } from "./engines/types";
import { TranslationStore } from "./core/store";
import { finalizeDoc, segment } from "./core/segmenter";
import { resolvePageMarkerRegex } from "./core/presets";
import { BILINGUAL_VIEW_TYPE, BilingualView } from "./views/bilingual-view";
import { SelectionPopupManager } from "./views/selection-popup";
import { DEFAULT_EXPORT_OPTIONS, exportBilingualDoc } from "./export";
import { importPdf, retryPdfPage, type PdfMode } from "./pdf/importer";
import { syncPdfViewerPage as syncPdfViewerPageImpl } from "./pdf/pdf-sync";

interface TranslateFilter {
  pageNo?: number;
  blockIndexes?: number[];
}

export class ParallelReaderPlugin extends Plugin {
  settings!: ParallelReaderSettings;

  private selectionPopups!: SelectionPopupManager;
  private statusBarItem: HTMLElement | null = null;
  /** Progress text for non-queue work (PDF import). */
  pdfProgressText: string | null = null;
  /** Only one PDF import at a time — a second would double API cost. */
  pdfImportActive = false;
  /** Set by the "stop PDF import" command; checked between pages. */
  pdfImportAbort = false;

  // ---- background queue state (accessed by the queue modal) ----
  queueFiles: TFile[] = [];
  private queueFilter: TranslateFilter | null = null;
  queueRunning = false;
  queuePaused = false;
  private queueStopRequested = false;
  queueFailures: BatchFailure[] = [];
  queueProgress = "";

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new ParallelReaderSettingTab(this.app, this));

    this.registerView(BILINGUAL_VIEW_TYPE, (leaf) => new BilingualView(leaf, this));
    this.selectionPopups = new SelectionPopupManager(this.app, this);
    this.selectionPopups.register();

    this.addRibbonIcon("languages", "Parallel Reader: open bilingual view", () => {
      void this.activateBilingualView();
    });

    this.registerCommands();
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
        const sel = editor.getSelection();
        if (!sel) return;
        menu.addItem((item) =>
          item.setTitle("Translate selection").setIcon("languages").onClick(() => {
            void this.selectionPopups.translateSelectionCommand();
          })
        );
        menu.addItem((item) =>
          item.setTitle("Add selection to glossary (keep original)").onClick(async () => {
            const { appendGlossaryEntry } = await import("./core/glossary");
            await appendGlossaryEntry(this.app, this.settings.glossaryPath, sel.trim(), "");
            new Notice(`Added "${sel.trim()}" to glossary (keep original).`);
          })
        );
      })
    );
  }

  private registerCommands(): void {
    this.addCommand({
      id: "open-bilingual-view",
      name: "Open bilingual view for current note",
      callback: () => void this.activateBilingualView(),
    });

    this.addCommand({
      id: "translate-file",
      name: "Translate current note (background)",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.translateFileInteractive(file);
        return true;
      },
    });

    this.addCommand({
      id: "translate-folder",
      name: "Translate all notes in a folder (background)",
      callback: () => new FolderPickModal(this.app, this).open(),
    });

    this.addCommand({
      id: "translate-selection",
      name: "Translate selection",
      checkCallback: (checking) => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return false;
        if (!checking) void this.selectionPopups.translateSelectionCommand();
        return true;
      },
    });

    this.addCommand({
      id: "goto-page",
      name: "Jump to page in bilingual view",
      checkCallback: (checking) => {
        const view = this.getActiveBilingualView();
        if (!view) return false;
        if (!checking) new PageJumpModal(this.app, view).open();
        return true;
      },
    });

    this.addCommand({
      id: "export-bilingual",
      name: "Export interleaved bilingual document",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.exportForFile(file);
        return true;
      },
    });

    this.addCommand({
      id: "open-glossary",
      name: "Open glossary",
      callback: () => this.openGlossaryFile(),
    });

    this.addCommand({
      id: "add-selection-to-glossary",
      name: "Add selection to glossary (keep original)",
      checkCallback: (checking) => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return false;
        if (!checking) {
          void (async () => {
            const { appendGlossaryEntry } = await import("./core/glossary");
            const term = sel.toString().trim();
            await appendGlossaryEntry(this.app, this.settings.glossaryPath, term, "");
            new Notice(`Added "${term}" to glossary (keep original).`);
          })();
        }
        return true;
      },
    });

    this.addCommand({
      id: "import-pdf",
      name: "Import PDF and translate",
      checkCallback: (checking) => {
        if (!checking) new PdfImportModal(this.app, this).open();
        return true;
      },
    });

    this.addCommand({
      id: "stop-pdf-import",
      name: "Stop PDF import",
      checkCallback: (checking) => {
        if (!this.pdfImportActive) return false;
        if (!checking) {
          this.pdfImportAbort = true;
          new Notice("Stopping PDF import — nothing will be saved.", 6000);
        }
        return true;
      },
    });

    this.addCommand({
      id: "queue-toggle",
      name: "Pause / resume translation queue",
      callback: () => {
        if (!this.queueRunning) {
          new Notice("No translation running.");
          return;
        }
        this.queuePaused = !this.queuePaused;
        new Notice(this.queuePaused ? "Translation paused." : "Translation resumed.");
        this.updateStatusBar();
      },
    });

    this.addCommand({
      id: "queue-show",
      name: "Show translation queue and retry failures",
      callback: () => new QueueModal(this.app, this).open(),
    });
  }

  // ============ settings ============

  async loadSettings(): Promise<void> {
    const stored = await this.loadData();
    this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
    this.settings.maskTargets = stored?.maskTargets ?? [...DEFAULT_SETTINGS.maskTargets];
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  // ============ engine ============

  getEngine(): TranslationEngine {
    const s = this.settings;
    if (s.engine === "anthropic") {
      return new AnthropicEngine({
        apiKey: s.anthropicApiKey,
        model: s.anthropicModel,
        visionModel: s.visionModel,
        temperature: s.temperature,
      });
    }
    if (s.engine === "gemini") {
      return new GeminiEngine({
        apiKey: s.geminiApiKey,
        model: s.geminiModel,
        visionModel: s.visionModel,
        temperature: s.temperature,
      });
    }
    return new OpenAiCompatEngine({
      baseUrl: s.openaiBaseUrl,
      apiKey: s.openaiApiKey,
      model: s.openaiModel,
      visionModel: s.visionModel,
      temperature: s.temperature,
    });
  }

  assertEngineConfigured(): boolean {
    const s = this.settings;
    const ok =
      s.engine === "openai"
        ? Boolean(s.openaiApiKey && s.openaiBaseUrl && s.openaiModel)
        : s.engine === "anthropic"
          ? Boolean(s.anthropicApiKey && s.anthropicModel)
          : Boolean(s.geminiApiKey && s.geminiModel);
    if (!ok) {
      new Notice("Configure a translation engine (API key, model) in Parallel Reader settings first.", 8000);
    }
    return ok;
  }

  private getTranslator(): DocumentTranslator {
    return new DocumentTranslator(this.app, this.settings, this.getEngine(), this.getStoreManager());
  }

  /**
   * Send one tiny request to verify the configured engine. Returns a sample
   * reply (or "reachable" for vision tests where a blank image yields no
   * usable JSON). Throws with the provider's error on failure.
   */
  async testEngineConnection(vision: boolean): Promise<string> {
    const engine = this.getEngine();
    if (vision) {
      const { preflightVision } = await import("./pdf/importer");
      await preflightVision(engine);
      return `Vision model reachable (${engine.id}, ${this.settings.visionModel || "main model"}).`;
    }
    const res = await engine.translate({
      items: [{ index: 1, text: "The quick brown fox jumps over the lazy dog." }],
      targetLang: "Simplified Chinese",
    });
    const reply = res.translations[1];
    if (!reply) throw new EngineError("The engine accepted the request but returned no translation.", undefined, false);
    return reply;
  }

  getStoreManager(): TranslationStore {
    return new TranslationStore(this.app, this.settings.cacheFolder);
  }

  // ============ view management ============

  private getActiveBilingualView(): BilingualView | null {
    const view = this.app.workspace.getActiveViewOfType(BilingualView);
    return view ?? null;
  }

  async activateBilingualView(file?: TFile): Promise<void> {
    const target = file ?? this.app.workspace.getActiveFile();
    if (target && target.extension === "pdf") {
      // Reading a PDF: jump straight into the import-and-translate flow.
      new PdfImportModal(this.app, this, target).open();
      return;
    }
    if (!target || target.extension !== "md") {
      new Notice("Open a markdown note first.");
      return;
    }
    const existing = this.app.workspace.getLeavesOfType(BILINGUAL_VIEW_TYPE);
    const leaf = existing[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: BILINGUAL_VIEW_TYPE, active: true });
    const view = leaf.view;
    if (view instanceof BilingualView) {
      await view.openFile(target);
    }
    this.app.workspace.revealLeaf(leaf);
  }

  private lastViewRefresh = new Map<string, number>();

  private refreshViewsFor(path: string): void {
    const now = Date.now();
    const last = this.lastViewRefresh.get(path) ?? 0;
    if (now - last < 2000) return;
    this.lastViewRefresh.set(path, now);
    for (const leaf of this.app.workspace.getLeavesOfType(BILINGUAL_VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof BilingualView && view.file?.path === path) {
        void view.refreshTranslations();
      }
    }
  }

  // ============ translation entry points ============

  /** Prepare + confirm + enqueue one file (optionally filtered to a page / blocks). */
  async translateFileInteractive(file: TFile, filter: TranslateFilter = {}): Promise<void> {
    if (!this.assertEngineConfigured()) return;
    if (this.queueRunning) {
      new Notice("A translation is already running. It has been queued.");
      this.queueFiles.push(file);
      this.queueFilter = filter;
      return;
    }
    let plan;
    try {
      plan = await this.getTranslator().prepare(file);
    } catch (e) {
      new Notice(`Failed to read ${file.path}: ${(e as Error).message}`);
      return;
    }
    if (plan.store.mode === "page") {
      new Notice("This document came from a PDF vision import — retry pages from the bilingual view.");
      return;
    }
    if (plan.pending.length === 0) {
      new Notice("Everything is already translated (cache up to date).");
      this.refreshViewsFor(file.path);
      return;
    }
    const start = () => {
      this.queueFiles = [file];
      this.queueFilter = Object.keys(filter).length ? filter : null;
      void this.runQueue();
    };
    if (plan.pending.length > 30) {
      new EstimateModal(this.app, plan, start).open();
    } else {
      start();
    }
  }

  /** Enqueue without confirmation (folder batch already confirmed as a whole). */
  enqueueWithoutConfirm(files: TFile[]): void {
    if (!this.assertEngineConfigured()) return;
    this.queueFiles.push(...files);
    this.queueFilter = null;
    if (!this.queueRunning) void this.runQueue();
  }

  private async runQueue(): Promise<void> {
    this.queueRunning = true;
    this.queueStopRequested = false;
    this.queueFailures = [];
    this.updateStatusBar();

    while (this.queueFiles.length > 0 && !this.queueStopRequested) {
      while (this.queuePaused && !this.queueStopRequested) {
        await new Promise((r) => setTimeout(r, 400));
      }
      if (this.queueStopRequested) break;

      const file = this.queueFiles.shift()!;
      const filter = this.queueFilter;
      this.queueFilter = null;
      let plan;
      try {
        plan = await this.getTranslator().prepare(file);
      } catch (e) {
        this.queueFailures.push({ file, indexes: [], error: `prepare failed: ${(e as Error).message}` });
        continue;
      }
      if (plan.store.mode === "page") {
        // PDF vision imports are page-granular; retry pages from the bilingual view.
        continue;
      }
      if (plan.pending.length === 0) {
        this.refreshViewsFor(file.path);
        continue;
      }
      const blockFilter = filter?.blockIndexes
        ? (b: { index: number }) => filter.blockIndexes!.includes(b.index)
        : filter?.pageNo !== undefined
          ? (b: { pageNo: number | null }) => b.pageNo === filter.pageNo
          : undefined;

      let failures: BatchFailure[];
      try {
        failures = await this.getTranslator().run(plan, {
          blockFilter,
          shouldStop: () => this.queueStopRequested,
          onProgress: (info) => {
            this.queueProgress = `${file.basename}: ${info.doneBlocks}/${info.totalBlocks}`;
            this.updateStatusBar();
            this.refreshViewsFor(file.path);
          },
        });
      } catch (e) {
        // Fatal engine error (key/balance/quota): stop the queue, notify once.
        this.queueFiles = [];
        new Notice(`Translation stopped: ${(e as Error).message}`, 10000);
        this.queueFailures.push({ file, indexes: plan.pending.map((b) => b.index), error: (e as Error).message });
        continue;
      }
      this.queueFailures.push(...failures);
      this.refreshViewsFor(file.path);
    }

    this.queueRunning = false;
    this.queueProgress = "";
    this.updateStatusBar();
    if (!this.queueStopRequested) notifyDone(this.queueFailures);
  }

  requestQueueStop(): void {
    this.queueStopRequested = true;
    this.queuePaused = false;
  }

  // ============ export / glossary / misc ============

  async exportForFile(file: TFile): Promise<void> {
    const content = await this.app.vault.read(file);
    const markerRegex = resolvePageMarkerRegex(
      this.settings.pageMarkerPreset,
      this.settings.pageMarkerCustomRegex
    );
    const doc = await finalizeDoc(segment(file, content, markerRegex, this.settings.maskTargets));
    const store = await this.getStoreManager().load(file);
    if (!store) {
      new Notice("No translation cache for this note. Translate it first.");
      return;
    }
    await exportBilingualDoc(this.app, doc, store, DEFAULT_EXPORT_OPTIONS);
  }

  openGlossaryFile(): void {
    const path = normalizePath(this.settings.glossaryPath);
    const existing = this.app.vault.getFileByPath(path);
    if (existing) {
      void this.app.workspace.getLeaf().openFile(existing);
      return;
    }
    const template =
      "# Glossary\n\n| Term | Translation or LEAVE |\n| --- | --- |\n| betweenness centrality | LEAVE |\n| Docker | LEAVE |\n";
    void this.app.vault.create(path, template).then((f) => this.app.workspace.getLeaf().openFile(f));
  }

  async clearAllCaches(): Promise<number> {
    const folder = this.settings.cacheFolder;
    let count = 0;
    if (await this.app.vault.adapter.exists(folder)) {
      const listing = await this.app.vault.adapter.list(folder);
      for (const f of listing.files) {
        await this.app.vault.adapter.remove(f);
        count++;
      }
    }
    return count;
  }

  syncPdfViewerPage(pageNo: number): void {
    syncPdfViewerPageImpl(this.app, pageNo);
  }

  /** Re-run vision transcription for one page of a page-mode PDF import. */
  async retryPdfPage(pdfPath: string, pageNo: number, mdFile: TFile): Promise<void> {
    const pdfFile = this.app.vault.getFileByPath(normalizePath(pdfPath));
    if (!pdfFile) {
      new Notice("Original PDF not found in the vault.");
      return;
    }
    if (!this.assertEngineConfigured()) return;
    new Notice(`Re-transcribing page ${pageNo}…`);
    try {
      const ok = await retryPdfPage(this.app, this, pdfFile, mdFile, pageNo);
      if (ok) {
        new Notice(`Page ${pageNo} re-translated.`);
        this.refreshViewsFor(mdFile.path);
      }
    } catch (e) {
      new Notice(`Page retry failed: ${(e as Error).message}`, 8000);
    }
  }

  /** Public wrapper so modals (PDF import) can render progress in the status bar. */
  updateStatusBarPublic(): void {
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    if (!this.statusBarItem) {
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass("parallel-reader-statusbar");
      this.statusBarItem.onclick = () => new QueueModal(this.app, this).open();
    }
    if (this.queueRunning) {
      const state = this.queuePaused ? "⏸ " : "";
      this.statusBarItem.setText(`${state}Parallel Reader: ${this.queueProgress || "starting…"}`);
      this.statusBarItem.show();
    } else if (this.pdfProgressText) {
      this.statusBarItem.setText(`Parallel Reader: ${this.pdfProgressText}`);
      this.statusBarItem.show();
    } else {
      this.statusBarItem.hide();
    }
  }
}

// ============ modals ============

class EstimateModal extends Modal {
  constructor(
    app: App,
    private readonly plan: TranslationPlan,
    private readonly onConfirm: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Translate — cost estimate");
    const t = this.contentEl.createEl("table", { cls: "parallel-reader-estimate-table" });
    const row = (k: string, v: string) => {
      const tr = t.createEl("tr");
      tr.createEl("td", { text: k });
      tr.createEl("td", { text: v });
    };
    const inTok = Math.round(this.plan.estimate.inChars / 3.6);
    const outTok = Math.round(this.plan.estimate.outChars / 3.6);
    row("File", this.plan.file.basename);
    row("Blocks to translate", String(this.plan.estimate.blocks));
    row(
      "Pages",
      this.plan.doc.hasPageMarkers ? String(this.plan.doc.pages.length) : "no page markers"
    );
    row("Estimated tokens", `${inTok.toLocaleString()} in + ${outTok.toLocaleString()} out`);
    this.contentEl.createEl("p", {
      cls: "parallel-reader-progress",
      text: "Estimates use chars/3.6. Already-translated blocks are skipped (incremental cache).",
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText("Start translating").setCta().onClick(() => {
          this.close();
          this.onConfirm();
        })
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }
}

class PageJumpModal extends Modal {
  constructor(
    app: App,
    private readonly view: BilingualView
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Jump to page");
    const input = this.contentEl.createEl("input", { type: "number", attr: { min: "1" } });
    input.addClass("parallel-reader-page-input");
    input.placeholder = "Page number";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const n = parseInt(input.value, 10);
        if (!Number.isNaN(n)) {
          this.view.jumpToPageNo(n);
          this.close();
        }
      }
    });
    setTimeout(() => input.focus(), 50);
  }
}

class FolderPickModal extends FuzzySuggestModal<TFolder> {
  constructor(
    app: Plugin["app"],
    private readonly plugin: ParallelReaderPlugin
  ) {
    super(app);
    this.setPlaceholder("Pick a folder to translate (all .md inside, recursively)");
  }

  getItems(): TFolder[] {
    return this.app.vault.getAllLoadedFiles().filter((f): f is TFolder => f instanceof TFolder);
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  async onChooseItem(folder: TFolder): Promise<void> {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.path.startsWith(folder.path === "/" ? "/" : folder.path + "/"));
    if (files.length === 0) {
      new Notice("No markdown files in that folder.");
      return;
    }
    const totalChars = files.reduce((n, f) => n + f.stat.size, 0);
    const ok = await new Promise<boolean>((resolve) => {
      const modal = new Modal(this.app);
      modal.titleEl.setText("Translate folder");
      modal.contentEl.createEl("p", {
        text: `${files.length} note(s), ~${Math.round(totalChars / 3.6).toLocaleString()} tokens estimated. Continue?`,
      });
      new Setting(modal.contentEl)
        .addButton((b) =>
          b.setButtonText("Start").setCta().onClick(() => {
            modal.close();
            resolve(true);
          })
        )
        .addButton((b) =>
          b.setButtonText("Cancel").onClick(() => {
            modal.close();
            resolve(false);
          })
        );
      modal.open();
    });
    if (ok) this.plugin.enqueueWithoutConfirm(files);
  }
}

class QueueModal extends Modal {
  constructor(
    app: Plugin["app"],
    private readonly plugin: ParallelReaderPlugin
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Translation queue");
    const { contentEl } = this;
    if (this.plugin.queueRunning) {
      contentEl.createEl("p", { text: `Running: ${this.plugin.queueProgress}` });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText(this.plugin.queuePaused ? "Resume" : "Pause").onClick(async () => {
          this.plugin.queuePaused = !this.plugin.queuePaused;
          this.close();
        })
      );
    } else {
      contentEl.createEl("p", { text: "Nothing running." });
    }

    const failures = this.plugin.queueFailures;
    if (failures.length === 0) return;
    contentEl.createEl("h3", { text: `Failed blocks (${failures.reduce((n, f) => n + f.indexes.length, 0)})` });
    const list = contentEl.createDiv({ cls: "parallel-reader-modal-list" });
    for (const f of failures.slice(0, 30)) {
      const item = list.createDiv({ cls: "parallel-reader-failed-item" });
      item.createDiv({ text: `${f.file.path} — block(s) ${f.indexes.slice(0, 8).join(", ")}${f.indexes.length > 8 ? "…" : ""}` });
      item.createDiv({ cls: "err", text: f.error });
    }
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Retry failed")
        .setCta()
        .onClick(() => {
          const files = [...new Set(this.plugin.queueFailures.map((f) => f.file))];
          this.plugin.queueFailures = [];
          this.close();
          this.plugin.enqueueWithoutConfirm(files);
        })
    );
  }
}

class PdfImportModal extends Modal {
  private mode: PdfMode | "ask" = "ask";
  private pdfPath: string;

  constructor(
    app: App,
    private readonly plugin: ParallelReaderPlugin,
    prefillFile?: TFile
  ) {
    super(app);
    this.pdfPath = prefillFile?.path ?? "";
  }

  onOpen(): void {
    this.titleEl.setText("Import PDF and translate");
    const { contentEl } = this;

    let pathInput: HTMLInputElement | null = null;
    new Setting(contentEl)
      .setName("PDF file")
      .addText((t) => {
        t.setPlaceholder("path/to/book.pdf");
        if (this.pdfPath) t.setValue(this.pdfPath);
        pathInput = t.inputEl;
        t.onChange((v) => (this.pdfPath = v.trim()));
      })
      .addExtraButton((b) =>
        b.setIcon("file-search").setTooltip("Browse").onClick(() => {
          new PdfPickModal(this.app, (f) => {
            this.pdfPath = f.path;
            if (pathInput) pathInput.value = f.path;
          }).open();
        })
      );

    new Setting(contentEl)
      .setName("Mode")
      .setDesc("Text: fast, cheap; formulas may suffer. Vision: per-page image → LaTeX transcription + translation (accurate, pricier).")
      .addDropdown((dd) =>
        dd
          .addOptions({
            ask: "Use default from settings",
            text: "Text extraction",
            vision: "Vision LLM",
          })
          .setValue("ask")
          .onChange((v) => (this.mode = v as PdfMode | "ask"))
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Import")
        .setCta()
        .onClick(async () => {
          const file = this.app.vault.getFileByPath(normalizePath(this.pdfPath));
          if (!file || file.extension !== "pdf") {
            new Notice("Pick a PDF inside the vault first.");
            return;
          }
          if (!this.plugin.assertEngineConfigured()) return;
          const mode: PdfMode =
            this.mode === "ask"
              ? this.plugin.settings.pdfImportMode === "ask"
                ? "text"
                : (this.plugin.settings.pdfImportMode as PdfMode)
              : this.mode;
          if (mode === "vision") {
            // Pre-flight: fail once here instead of once per page mid-import.
            try {
              await this.plugin.testEngineConnection(true);
            } catch (e) {
              new Notice(`导入前检查未通过：${(e as Error).message}`, 10000);
              return;
            }
          }
          if (this.plugin.pdfImportActive) {
            new Notice("A PDF import is already running (one at a time — a second would double the cost). Use “Stop PDF import” to cancel it first.", 8000);
            return;
          }
          this.close();
          this.plugin.pdfImportActive = true;
          this.plugin.pdfImportAbort = false;
          new Notice(`Importing ${file.name} (${mode} mode)…`);
          this.plugin.pdfProgressText = `${file.basename}: starting…`;
          this.plugin.updateStatusBarPublic();
          try {
            const result = await importPdf(
              this.app,
              this.plugin,
              file,
              mode,
              (page, total) => {
                this.plugin.pdfProgressText = `${file.basename}: page ${page}/${total}`;
                this.plugin.updateStatusBarPublic();
              },
              async (pages, m) => {
                if (m !== "vision") return true; // text mode spends nothing at import time
                return await new Promise<boolean>((resolve) => {
                  const est = new PdfEstimateModal(this.app, file.basename, pages, () => resolve(true), () => resolve(false));
                  est.onClose = () => resolve(false);
                  est.open();
                });
              }
            );
            new Notice(`Imported to ${result.mdFile.path}.`);
            await this.plugin.activateBilingualView(result.mdFile);
            if (mode === "text") {
              // Text mode produced only the markdown; start the normal translation pipeline.
              await this.plugin.translateFileInteractive(result.mdFile);
            }
          } catch (e) {
            new Notice(`PDF import failed: ${(e as Error).message}`, 8000);
          } finally {
            this.plugin.pdfProgressText = null;
            this.plugin.pdfImportActive = false;
            this.plugin.updateStatusBarPublic();
          }
        })
    );
  }
}

/** Cost confirmation shown before a vision-mode PDF import spends anything. */
class PdfEstimateModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    bookName: string,
    private readonly pages: number,
    private readonly onStart: () => void,
    private readonly onCancel: () => void
  ) {
    super(app);
    this.bookName = bookName;
  }

  private bookName: string;

  onOpen(): void {
    this.titleEl.setText("Vision import — cost estimate");
    const t = this.contentEl.createEl("table", { cls: "parallel-reader-estimate-table" });
    const row = (k: string, v: string) => {
      const tr = t.createEl("tr");
      tr.createEl("td", { text: k });
      tr.createEl("td", { text: v });
    };
    // Per page at scale 2: image ≈ 2k tokens, transcription + translation ≈ 2.5k output tokens.
    const perPage = 4500;
    const totalTokens = perPage * this.pages;
    row("File", this.bookName);
    row("Pages", String(this.pages));
    row("Estimate per page", `≈ ${perPage.toLocaleString()} tokens (image + transcription + translation)`);
    row("Estimated total", `≈ ${(totalTokens / 10000).toFixed(1)} 万 tokens`);
    this.contentEl.createEl("p", {
      cls: "parallel-reader-progress",
      text: "Cost = tokens × your model's price (check the provider's pricing page). Cancel here and nothing is spent.",
    });
    this.contentEl.createEl("p", {
      cls: "parallel-reader-progress",
      text: "The import runs in the background — keep using Obsidian as usual. Progress appears in the bottom-right status bar (“Parallel Reader: … page N/total”); you can stop anytime with the “Stop PDF import” command (a stopped import saves nothing).",
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText("Start import").setCta().onClick(() => {
          if (this.decided) return;
          this.decided = true;
          this.close();
          this.onStart();
        })
      )
      .addButton((b) =>
        b.setButtonText("Cancel").onClick(() => {
          if (this.decided) return;
          this.decided = true;
          this.close();
          this.onCancel();
        })
      );
  }

  onClose(): void {
    super.onClose();
    if (!this.decided) this.onCancel();
  }
}

class PdfPickModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: Plugin["app"],
    private readonly onPick: (f: TFile) => void
  ) {
    super(app);
    this.setPlaceholder("Pick a PDF");
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles().filter((f) => f.extension === "pdf");
  }

  getItemText(f: TFile): string {
    return f.path;
  }

  onChooseItem(f: TFile): void {
    this.onPick(f);
  }
}

export default ParallelReaderPlugin;
