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
import { importPdf, retryPdfPage, cleanupPdfWorkerGlobal, type PdfMode } from "./pdf/importer";
import { syncPdfViewerPage as syncPdfViewerPageImpl } from "./pdf/pdf-sync";
import { L, configureUiLanguage } from "./i18n";
import { sleep } from "./util";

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
    this.applyUiLanguage();
    this.addSettingTab(new ParallelReaderSettingTab(this.app, this));

    this.registerView(BILINGUAL_VIEW_TYPE, (leaf) => new BilingualView(leaf, this));
    this.selectionPopups = new SelectionPopupManager(this.app, this);
    this.selectionPopups.register();

    this.addRibbonIcon(
      "languages",
      L("PageSync Translate: open bilingual view", "PageSync Translate：打开双语对照视图"),
      () => {
        void this.activateBilingualView();
      }
    );

    this.registerCommands();
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
        const sel = editor.getSelection();
        if (!sel) return;
        menu.addItem((item) =>
          item
            .setTitle(L("Translate selection", "划词翻译"))
            .setIcon("languages")
            .onClick(() => {
              void this.selectionPopups.translateSelectionCommand();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle(L("Add selection to glossary (keep original)", "将选中词加入术语表（保留原文）"))
            .onClick(async () => {
              const { appendGlossaryEntry } = await import("./core/glossary");
              await appendGlossaryEntry(this.app, this.settings.glossaryPath, sel.trim(), "");
              new Notice(
                L(`Added "${sel.trim()}" to glossary (keep original).`, `已将 "${sel.trim()}" 加入术语表（保留原文）。`)
              );
            })
        );
      })
    );
  }

  /** Apply the UI-language setting to the L() helper. */
  applyUiLanguage(): void {
    const momentRef = (window as unknown as { moment?: { locale(): string } }).moment;
    configureUiLanguage(this.settings.uiLanguage, momentRef?.locale());
  }

  onunload(): void {
    // Belt and braces: never leave our pdf.js handler on the global, where
    // Obsidian's own PDF viewer would pick it up and break.
    cleanupPdfWorkerGlobal();
    this.selectionPopups?.dismiss();
  }

  private registerCommands(): void {
    this.addCommand({
      id: "open-bilingual-view",
      name: L("Open bilingual view for current note", "为当前笔记打开双语对照视图"),
      callback: () => void this.activateBilingualView(),
    });

    this.addCommand({
      id: "translate-file",
      name: L("Translate current note (background)", "翻译当前笔记（后台）"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.translateFileInteractive(file);
        return true;
      },
    });

    this.addCommand({
      id: "translate-folder",
      name: L("Translate all notes in a folder (background)", "翻译整个文件夹的全部笔记（后台）"),
      callback: () => new FolderPickModal(this.app, this).open(),
    });

    this.addCommand({
      id: "translate-selection",
      name: L("Translate selection", "划词翻译"),
      checkCallback: (checking) => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return false;
        if (!checking) void this.selectionPopups.translateSelectionCommand();
        return true;
      },
    });

    this.addCommand({
      id: "goto-page",
      name: L("Jump to page in bilingual view", "在对照视图中跳转到指定页"),
      checkCallback: (checking) => {
        const view = this.getActiveBilingualView();
        if (!view) return false;
        if (!checking) new PageJumpModal(this.app, view).open();
        return true;
      },
    });

    this.addCommand({
      id: "export-bilingual",
      name: L("Export interleaved bilingual document", "导出交错双语文档"),
      checkCallback: (checking) => {
        // Prefer the bilingual view's document when it is focused.
        const view = this.getActiveBilingualView();
        const file = view?.file ?? this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) this.openExportDialog(file);
        return true;
      },
    });

    this.addCommand({
      id: "open-glossary",
      name: L("Open glossary", "打开术语表"),
      callback: () => this.openGlossaryFile(),
    });

    this.addCommand({
      id: "add-selection-to-glossary",
      name: L("Add selection to glossary (keep original)", "将选中词加入术语表（保留原文）"),
      checkCallback: (checking) => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) return false;
        if (!checking) {
          void (async () => {
            const { appendGlossaryEntry } = await import("./core/glossary");
            const term = sel.toString().trim();
            await appendGlossaryEntry(this.app, this.settings.glossaryPath, term, "");
            new Notice(L(`Added "${term}" to glossary (keep original).`, `已将 "${term}" 加入术语表（保留原文）。`));
          })();
        }
        return true;
      },
    });

    this.addCommand({
      id: "import-pdf",
      name: L("Import PDF and translate", "导入 PDF 并翻译"),
      checkCallback: (checking) => {
        if (!checking) new PdfImportModal(this.app, this).open();
        return true;
      },
    });

    this.addCommand({
      id: "stop-pdf-import",
      name: L("Stop PDF import", "停止 PDF 导入"),
      checkCallback: (checking) => {
        if (!this.pdfImportActive) return false;
        if (!checking) {
          this.pdfImportAbort = true;
          new Notice(L("Stopping PDF import — nothing will be saved.", "正在停止 PDF 导入——不会保存任何内容。"), 6000);
        }
        return true;
      },
    });

    this.addCommand({
      id: "queue-toggle",
      name: L("Pause / resume translation queue", "暂停 / 继续翻译队列"),
      callback: () => {
        if (!this.queueRunning) {
          new Notice(L("No translation running.", "当前没有正在进行的翻译。"));
          return;
        }
        this.queuePaused = !this.queuePaused;
        new Notice(this.queuePaused ? L("Translation paused.", "翻译已暂停。") : L("Translation resumed.", "翻译已继续。"));
        this.updateStatusBar();
      },
    });

    this.addCommand({
      id: "queue-stop",
      name: L("Stop translation queue", "停止翻译队列"),
      checkCallback: (checking) => {
        if (!this.queueRunning) return false;
        if (!checking) {
          this.requestQueueStop();
          new Notice(L("Stopping after in-flight batches…", "将在处理中的批次完成后停止…"));
        }
        return true;
      },
    });

    this.addCommand({
      id: "queue-show",
      name: L("Show translation queue and retry failures", "显示翻译队列并重试失败段落"),
      callback: () => new QueueModal(this.app, this).open(),
    });
  }

  // ============ settings ============

  async loadSettings(): Promise<void> {
    const stored = await this.loadData();
    this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
    this.settings.maskTargets = stored?.maskTargets ?? [...DEFAULT_SETTINGS.maskTargets];
    this.settings.uiLanguage = this.settings.uiLanguage ?? "auto";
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
      new Notice(
        L(
          "Configure a translation engine (API key, model) in PageSync Translate settings first.",
          "请先在 PageSync Translate 设置中配置翻译引擎（API 密钥、模型）。"
        ),
        8000
      );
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
      return L(
        `Vision model reachable (${engine.id}, ${this.settings.visionModel || "main model"}).`,
        `视觉模型连接正常（${engine.id}，${this.settings.visionModel || "主模型"}）。`
      );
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
      new Notice(L("Open a markdown note first.", "请先打开一个 Markdown 笔记。"));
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
      new Notice(L("A translation is already running. It has been queued.", "已有翻译任务在运行，已加入队列。"));
      this.queueFiles.push(file);
      this.queueFilter = filter;
      return;
    }
    let plan;
    try {
      plan = await this.getTranslator().prepare(file);
    } catch (e) {
      new Notice(L(`Failed to read ${file.path}:`, `读取 ${file.path} 失败：`) + ` ${(e as Error).message}`);
      return;
    }
    if (plan.store.mode === "page") {
      new Notice(
        L(
          "This document came from a PDF vision import — retry pages from the bilingual view.",
          "此文档来自 PDF 视觉导入——请在双语对照视图中重试单页。"
        )
      );
      return;
    }
    if (plan.pending.length === 0) {
      new Notice(L("Everything is already translated (cache up to date).", "全部内容已翻译（缓存最新）。"));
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
        new Notice(L("Translation stopped:", "翻译已停止：") + ` ${(e as Error).message}`, 10000);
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

  async exportForFile(file: TFile, mode: "interleaved" | "translation-only" = "interleaved"): Promise<void> {
    const content = await this.app.vault.read(file);
    const markerRegex = resolvePageMarkerRegex(
      this.settings.pageMarkerPreset,
      this.settings.pageMarkerCustomRegex
    );
    const doc = await finalizeDoc(segment(file, content, markerRegex, this.settings.maskTargets));
    const store = await this.getStoreManager().load(file);
    if (!store) {
      new Notice(L("No translation cache for this note. Translate it first.", "此笔记没有翻译缓存，请先翻译。"));
      return;
    }
    await exportBilingualDoc(this.app, doc, store, { ...DEFAULT_EXPORT_OPTIONS, mode });
  }

  /** Ask which export format to produce, then export. */
  openExportDialog(file: TFile): void {
    new ExportPickModal(this.app, this, file).open();
  }

  /** Re-apply reader appearance to any open bilingual views (settings changed). */
  refreshReaderStyles(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BILINGUAL_VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof BilingualView) view.applyReaderStylePublic();
    }
  }

  openGlossaryFile(): void {
    const path = normalizePath(this.settings.glossaryPath);
    const existing = this.app.vault.getFileByPath(path);
    if (existing) {
      void this.app.workspace.getLeaf().openFile(existing);
      return;
    }
    const template =
      "# Glossary 术语表\n\n| Term 术语 | Translation or LEAVE 译文或保留 |\n| --- | --- |\n| betweenness centrality | LEAVE |\n| Docker | LEAVE |\n";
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
      new Notice(L("Original PDF not found in the vault.", "库中找不到原始 PDF。"));
      return;
    }
    if (!this.assertEngineConfigured()) return;
    new Notice(L(`Re-transcribing page ${pageNo}…`, `正在重新转录第 ${pageNo} 页…`));
    try {
      const ok = await retryPdfPage(this.app, this, pdfFile, mdFile, pageNo);
      if (ok) {
        new Notice(L(`Page ${pageNo} re-translated.`, `第 ${pageNo} 页已重新翻译。`));
        this.refreshViewsFor(mdFile.path);
      }
    } catch (e) {
      new Notice(L("Page retry failed:", "单页重试失败：") + ` ${(e as Error).message}`, 8000);
    }
  }

  /** Retry every failed page of a page-mode (PDF vision) import, sequentially. */
  async retryFailedPdfPages(mdFile: TFile): Promise<void> {
    const store = await this.getStoreManager().load(mdFile);
    if (!store || store.mode !== "page" || !store.pdfPath) {
      new Notice(L("No failed pages to retry for this document.", "此文档没有可重试的失败页。"));
      return;
    }
    const failedPages = Object.entries(store.blocks)
      .filter(([, b]) => b.status === "failed")
      .map(([k]) => parseInt(k, 10) + 1);
    if (failedPages.length === 0) {
      new Notice(L("No failed pages.", "没有失败页。"));
      return;
    }
    if (this.pdfImportActive) {
      new Notice(L("Another PDF task is running.", "已有 PDF 任务在运行。"));
      return;
    }
    const pdfFile = this.app.vault.getFileByPath(normalizePath(store.pdfPath));
    if (!pdfFile) {
      new Notice(L("Original PDF not found in the vault.", "库中找不到原始 PDF。"));
      return;
    }
    if (!this.assertEngineConfigured()) return;

    this.pdfImportActive = true;
    let done = 0;
    let stillFailed = 0;
    const errorReasons = new Map<string, number>();
    try {
      for (const pageNo of failedPages) {
        if (this.pdfImportAbort) break;
        this.pdfProgressText = L(
          `retry failed pages: ${done}/${failedPages.length} (page ${pageNo})`,
          `重试失败页 ${done}/${failedPages.length}（第 ${pageNo} 页）`
        );
        this.updateStatusBarPublic();
        let ok = false;
        let lastErr = "";
        for (let attempt = 1; attempt <= Math.max(2, this.settings.maxRetries); attempt++) {
          if (this.pdfImportAbort) break;
          if (attempt > 1) await sleep(Math.min(20000, 2000 * 2 ** (attempt - 1)));
          try {
            ok = await retryPdfPage(this.app, this, pdfFile, mdFile, pageNo);
            if (ok) break;
          } catch (e) {
            lastErr = (e as Error).message ?? String(e);
          }
        }
        if (ok) {
          this.refreshViewsFor(mdFile.path);
        } else {
          stillFailed++;
          const reason = lastErr || L("page-level failure (see the view)", "单页失败（详见视图标注）");
          errorReasons.set(reason, (errorReasons.get(reason) ?? 0) + 1);
        }
        done++;
        // Ease rate limits: a short pause between pages.
        await sleep(2000);
      }
    } finally {
      this.pdfImportActive = false;
      this.pdfImportAbort = false;
      this.pdfProgressText = null;
      this.updateStatusBarPublic();
      this.refreshViewsFor(mdFile.path);
    }
    if (stillFailed === 0) {
      new Notice(L(`All ${failedPages.length} failed page(s) re-translated.`, `${failedPages.length} 个失败页已全部重翻。`), 8000);
    } else {
      const top = [...errorReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([msg, n]) => `${n}× ${msg.slice(0, 80)}`).join(" | ");
      new Notice(
        L(
          `Retried ${failedPages.length} page(s); ${stillFailed} still failing. Reasons: ${top}`,
          `已重试 ${failedPages.length} 页，${stillFailed} 页仍失败。原因：${top}`
        ),
        15000
      );
    }
  }

  /** Public wrapper so modals (PDF import) can render progress in the status bar. */
  updateStatusBarPublic(): void {
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    if (!this.statusBarItem) {
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass("pagesync-translate-statusbar");
      this.statusBarItem.onclick = () => new QueueModal(this.app, this).open();
    }
    if (this.queueRunning) {
      const state = this.queuePaused ? "⏸ " : "";
      this.statusBarItem.setText(`${state}PageSync Translate: ${this.queueProgress || L("starting…", "启动中…")}`);
      this.statusBarItem.show();
    } else if (this.pdfProgressText) {
      this.statusBarItem.setText(`PageSync Translate: ${this.pdfProgressText}`);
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
    this.titleEl.setText(L("Translate — cost estimate", "翻译 — 成本预估"));
    const t = this.contentEl.createEl("table", { cls: "pagesync-translate-estimate-table" });
    const row = (k: string, v: string) => {
      const tr = t.createEl("tr");
      tr.createEl("td", { text: k });
      tr.createEl("td", { text: v });
    };
    const inTok = Math.round(this.plan.estimate.inChars / 3.6);
    const outTok = Math.round(this.plan.estimate.outChars / 3.6);
    row(L("File", "文件"), this.plan.file.basename);
    row(L("Blocks to translate", "待翻译段落数"), String(this.plan.estimate.blocks));
    row(
      L("Pages", "页数"),
      this.plan.doc.hasPageMarkers ? String(this.plan.doc.pages.length) : L("no page markers", "无页码标记")
    );
    row(L("Estimated tokens", "预计 token"), `${inTok.toLocaleString()} in + ${outTok.toLocaleString()} out`);
    this.contentEl.createEl("p", {
      cls: "pagesync-translate-progress",
      text: L(
        "Estimates use chars/3.6. Already-translated blocks are skipped (incremental cache).",
        "按字符数/3.6 估算。已翻译的段落自动跳过（增量缓存）。"
      ),
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText(L("Start translating", "开始翻译")).setCta().onClick(() => {
          this.close();
          this.onConfirm();
        })
      )
      .addButton((b) => b.setButtonText(L("Cancel", "取消")).onClick(() => this.close()));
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
    this.titleEl.setText(L("Jump to page", "跳转到页码"));
    const input = this.contentEl.createEl("input", { type: "number", attr: { min: "1" } });
    input.addClass("pagesync-translate-page-input");
    input.placeholder = L("Page number", "页码");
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
    app: App,
    private readonly plugin: ParallelReaderPlugin
  ) {
    super(app);
    this.setPlaceholder(L("Pick a folder to translate (all .md inside, recursively)", "选择要翻译的文件夹（递归包含所有 .md）"));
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
      new Notice(L("No markdown files in that folder.", "该文件夹内没有 Markdown 笔记。"));
      return;
    }
    const totalChars = files.reduce((n, f) => n + f.stat.size, 0);
    const ok = await new Promise<boolean>((resolve) => {
      const modal = new Modal(this.app);
      modal.titleEl.setText(L("Translate folder", "翻译文件夹"));
      modal.contentEl.createEl("p", {
        text: L(
          `${files.length} note(s), ~${Math.round(totalChars / 3.6).toLocaleString()} tokens estimated. Continue?`,
          `${files.length} 篇笔记，预计约 ${Math.round(totalChars / 3.6).toLocaleString()} tokens。继续吗？`
        ),
      });
      new Setting(modal.contentEl)
        .addButton((b) =>
          b.setButtonText(L("Start", "开始")).setCta().onClick(() => {
            modal.close();
            resolve(true);
          })
        )
        .addButton((b) =>
          b.setButtonText(L("Cancel", "取消")).onClick(() => {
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
    app: App,
    private readonly plugin: ParallelReaderPlugin
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(L("Translation queue", "翻译队列"));
    const { contentEl } = this;
    if (this.plugin.queueRunning) {
      contentEl.createEl("p", { text: `${L("Running:", "运行中：")} ${this.plugin.queueProgress}` });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText(this.plugin.queuePaused ? L("Resume", "继续") : L("Pause", "暂停")).onClick(async () => {
          this.plugin.queuePaused = !this.plugin.queuePaused;
          this.close();
        })
      );
    } else {
      contentEl.createEl("p", { text: L("Nothing running.", "当前没有任务。") });
    }

    const failures = this.plugin.queueFailures;
    if (failures.length === 0) return;
    new Setting(contentEl).setName(
      L(
        `Failed blocks (${failures.reduce((n, f) => n + f.indexes.length, 0)})`,
        `失败段落（${failures.reduce((n, f) => n + f.indexes.length, 0)}）`
      )
    ).setHeading();
    const list = contentEl.createDiv({ cls: "pagesync-translate-modal-list" });
    for (const f of failures.slice(0, 30)) {
      const item = list.createDiv({ cls: "pagesync-translate-failed-item" });
      item.createDiv({
        text: `${f.file.path} — ${L("block(s)", "段落")} ${f.indexes.slice(0, 8).join(", ")}${f.indexes.length > 8 ? "…" : ""}`,
      });
      item.createDiv({ cls: "err", text: f.error });
    }
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(L("Retry failed", "重试失败项"))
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
    this.titleEl.setText(L("Import PDF and translate", "导入 PDF 并翻译"));
    const { contentEl } = this;

    let pathInput: HTMLInputElement | null = null;
    new Setting(contentEl)
      .setName(L("PDF file", "PDF 文件"))
      .addText((t) => {
        t.setPlaceholder("path/to/book.pdf");
        if (this.pdfPath) t.setValue(this.pdfPath);
        pathInput = t.inputEl;
        t.onChange((v) => (this.pdfPath = v.trim()));
      })
      .addExtraButton((b) =>
        b.setIcon("file-search").setTooltip(L("Browse", "浏览")).onClick(() => {
          new PdfPickModal(this.app, (f) => {
            this.pdfPath = f.path;
            if (pathInput) pathInput.value = f.path;
          }).open();
        })
      );

    new Setting(contentEl)
      .setName(L("Mode", "模式"))
      .setDesc(
        L(
          "Text: fast, cheap; formulas may suffer. Vision: per-page image → LaTeX transcription + translation (accurate, pricier).",
          "文本：快、便宜，公式可能受损。视觉：逐页图像 → LaTeX 转录 + 翻译（精准、较贵）。"
        )
      )
      .addDropdown((dd) =>
        dd
          .addOptions({
            ask: L("Use default from settings", "使用设置中的默认值"),
            text: L("Text extraction", "文本提取"),
            vision: L("Vision LLM", "视觉 LLM"),
          })
          .setValue("ask")
          .onChange((v) => (this.mode = v as PdfMode | "ask"))
      );

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(L("Import", "导入"))
        .setCta()
        .onClick(async () => {
          const file = this.app.vault.getFileByPath(normalizePath(this.pdfPath));
          if (!file || file.extension !== "pdf") {
            new Notice(L("Pick a PDF inside the vault first.", "请先选择库内的一个 PDF 文件。"));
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
              new Notice(L("Pre-import check failed:", "导入前检查未通过：") + ` ${(e as Error).message}`, 10000);
              return;
            }
          }
          if (this.plugin.pdfImportActive) {
            new Notice(
              L(
                "A PDF import is already running (one at a time — a second would double the cost). Use “Stop PDF import” to cancel it first.",
                "已有 PDF 导入在运行（同时只能一个，否则双倍花费）。请先用「停止 PDF 导入」取消。"
              ),
              8000
            );
            return;
          }
          this.close();
          this.plugin.pdfImportActive = true;
          this.plugin.pdfImportAbort = false;
          new Notice(L(`Importing ${file.name} (${mode} mode)…`, `正在导入 ${file.name}（${mode} 模式）…`));
          this.plugin.pdfProgressText = `${file.basename}: ${L("starting…", "启动中…")}`;
          this.plugin.updateStatusBarPublic();
          try {
            const result = await importPdf(
              this.app,
              this.plugin,
              file,
              mode,
              (page, total) => {
                this.plugin.pdfProgressText = `${file.basename}: ${L("page", "页")} ${page}/${total}`;
                this.plugin.updateStatusBarPublic();
              },
              async (pages, m) => {
                if (m !== "vision") return true; // text mode spends nothing at import time
                // The modal's own onClose handles Escape (undecided → cancel);
                // overriding it here made even "Start" resolve to false.
                return await new Promise<boolean>((resolve) => {
                  new PdfEstimateModal(
                    this.app,
                    file.basename,
                    pages,
                    () => resolve(true),
                    () => resolve(false)
                  ).open();
                });
              }
            );
            new Notice(L(`Imported to ${result.mdFile.path}.`, `已导入到 ${result.mdFile.path}。`));
            await this.plugin.activateBilingualView(result.mdFile);
            if (mode === "text") {
              // Text mode produced only the markdown; start the normal translation pipeline.
              await this.plugin.translateFileInteractive(result.mdFile);
            }
          } catch (e) {
            new Notice(L("PDF import failed:", "PDF 导入失败：") + ` ${(e as Error).message}`, 8000);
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
    this.titleEl.setText(L("Vision import — cost estimate", "视觉导入 — 成本预估"));
    const t = this.contentEl.createEl("table", { cls: "pagesync-translate-estimate-table" });
    const row = (k: string, v: string) => {
      const tr = t.createEl("tr");
      tr.createEl("td", { text: k });
      tr.createEl("td", { text: v });
    };
    // Per page at scale 2: image ≈ 2k tokens, transcription + translation ≈ 2.5k output tokens.
    const perPage = 4500;
    const totalTokens = perPage * this.pages;
    row(L("File", "文件"), this.bookName);
    row(L("Pages", "页数"), String(this.pages));
    row(
      L("Estimate per page", "每页预计"),
      L(`≈ ${perPage.toLocaleString()} tokens (image + transcription + translation)`, `≈ ${perPage.toLocaleString()} tokens（图像 + 转录 + 翻译）`)
    );
    row(L("Estimated total", "预计总量"), `≈ ${(totalTokens / 10000).toFixed(1)} ${L("万 tokens", "万 tokens")}`);
    this.contentEl.createEl("p", {
      cls: "pagesync-translate-progress",
      text: L(
        "Cost = tokens × your model's price (check the provider's pricing page). Cancel here and nothing is spent.",
        "费用 = tokens × 你的模型单价（见服务商定价页）。在此取消则不产生任何花费。"
      ),
    });
    this.contentEl.createEl("p", {
      cls: "pagesync-translate-progress",
      text: L(
        "The import runs in the background — keep using Obsidian as usual. Progress appears in the bottom-right status bar (“PageSync Translate: … page N/total”); you can stop anytime with the “Stop PDF import” command (a stopped import saves nothing).",
        "导入在后台运行——可照常使用 Obsidian。进度显示在右下角状态栏（“PageSync Translate: … 页 N/总数”）；随时可用「停止 PDF 导入」命令取消（取消则不保存）。"
      ),
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText(L("Start import", "开始导入")).setCta().onClick(() => {
          if (this.decided) return;
          this.decided = true;
          this.onStart();
          this.close();
        })
      )
      .addButton((b) =>
        b.setButtonText(L("Cancel", "取消")).onClick(() => {
          if (this.decided) return;
          this.decided = true;
          this.onCancel();
          this.close();
        })
      );
  }

  onClose(): void {
    super.onClose();
    if (!this.decided) this.onCancel();
  }
}

/** Choose between interleaved and translation-only export. */
class ExportPickModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: ParallelReaderPlugin,
    private readonly file: TFile
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(L("Export bilingual document", "导出双语文档"));
    new Setting(this.contentEl)
      .setName(L("Original + translation (interleaved)", "原文 + 译文（交错双语）"))
      .setDesc(L("Each original paragraph quoted above its translation.", "每段原文以引用样式置于译文上方。"))
      .addButton((b) =>
        b.setButtonText(L("Export", "导出")).setCta().onClick(() => {
          this.close();
          void this.plugin.exportForFile(this.file, "interleaved");
        })
      );
    new Setting(this.contentEl)
      .setName(L("Translation only", "仅译文"))
      .setDesc(L("A clean translated copy; formulas and code kept as-is.", "纯译文副本；公式与代码原样保留。"))
      .addButton((b) =>
        b.setButtonText(L("Export", "导出")).onClick(() => {
          this.close();
          void this.plugin.exportForFile(this.file, "translation-only");
        })
      );
  }
}

class PdfPickModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private readonly onPick: (f: TFile) => void
  ) {
    super(app);
    this.setPlaceholder(L("Pick a PDF", "选择一个 PDF"));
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
