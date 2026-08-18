import type { App } from "obsidian";
import { Notice, normalizePath, PluginSettingTab, Setting } from "obsidian";
import type { ParallelReaderPlugin } from "./main";
import { MASK_TARGETS, PAGE_MARKER_PRESETS, type MaskTarget } from "./core/presets";

export type LayoutMode = "horizontal" | "vertical";
export type PaneMode = "both" | "original" | "translation";
export type PdfImportMode = "text" | "vision" | "ask";
export type EngineId = "openai" | "anthropic" | "gemini";

export interface ParallelReaderSettings {
  /** Engine + connection. */
  engine: EngineId;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  geminiApiKey: string;
  geminiModel: string;
  /** Model used for PDF visual import (must accept images). Empty = same as main model. */
  visionModel: string;
  temperature: number;

  /** Queue behavior. */
  concurrency: number;
  maxRetries: number;
  /** Target characters per translation batch (blocks are packed up to this size). */
  batchCharLimit: number;
  /** Blocks per batch upper bound. */
  batchBlockLimit: number;
  /** How many trailing blocks from the previous batch are sent as context. */
  contextBlocks: number;

  /** Page markers. */
  pageMarkerPreset: string;
  pageMarkerCustomRegex: string;

  /** Glossary. */
  glossaryPath: string;
  /** Which structures are masked with placeholders before translation. */
  maskTargets: MaskTarget[];

  /** Presentation. */
  layout: LayoutMode;
  paneMode: PaneMode;
  pagedMode: boolean;
  /** Selection translate: show the floating icon when text is selected. */
  popupAutoShowIcon: boolean;

  /** Storage. */
  cacheFolder: string;

  /** PDF import. */
  pdfImportMode: PdfImportMode;
  pdfImageScale: number;
}

export const DEFAULT_SETTINGS: ParallelReaderSettings = {
  engine: "openai",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiApiKey: "",
  openaiModel: "gpt-4o-mini",
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-5",
  geminiApiKey: "",
  geminiModel: "gemini-2.5-flash",
  visionModel: "",
  temperature: 0.1,

  concurrency: 2,
  maxRetries: 3,
  batchCharLimit: 2800,
  batchBlockLimit: 12,
  contextBlocks: 2,

  pageMarkerPreset: "bracket-p",
  pageMarkerCustomRegex: "",

  glossaryPath: "Glossary.md",
  maskTargets: [...MASK_TARGETS],

  layout: "horizontal",
  paneMode: "both",
  pagedMode: false,
  popupAutoShowIcon: true,

  cacheFolder: ".bilingual",

  pdfImportMode: "ask",
  pdfImageScale: 2,
};

export class ParallelReaderSettingTab extends PluginSettingTab {
  plugin: ParallelReaderPlugin;

  constructor(app: App, plugin: ParallelReaderPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Parallel Reader" });

    this.renderEngineSection(containerEl);
    this.renderQueueSection(containerEl);
    this.renderMarkerSection(containerEl);
    this.renderGlossarySection(containerEl);
    this.renderPresentationSection(containerEl);
    this.renderPdfSection(containerEl);
    this.renderStorageSection(containerEl);
  }

  private renderEngineSection(el: HTMLElement): void {
    el.createEl("h3", { text: "Translation engine" });
    const s = this.plugin.settings;

    new Setting(el)
      .setName("Provider")
      .setDesc("OpenAI-compatible endpoints work with DeepSeek, Kimi, Zhipu, Ollama and others.")
      .addDropdown((dd) =>
        dd
          .addOptions({ openai: "OpenAI-compatible", anthropic: "Anthropic Claude", gemini: "Google Gemini" })
          .setValue(s.engine)
          .onChange(async (v) => {
            s.engine = v as EngineId;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (s.engine === "openai") {
      new Setting(el).setName("Base URL").addText((t) =>
        t.setValue(s.openaiBaseUrl).onChange(async (v) => {
          s.openaiBaseUrl = v.trim();
          await this.plugin.saveSettings();
        })
      );
      new Setting(el).setName("API key").addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.openaiApiKey).onChange(async (v) => {
          s.openaiApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      new Setting(el).setName("Model").addText((t) =>
        t.setValue(s.openaiModel).onChange(async (v) => {
          s.openaiModel = v.trim();
          await this.plugin.saveSettings();
        })
      );
    } else if (s.engine === "anthropic") {
      new Setting(el).setName("API key").addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.anthropicApiKey).onChange(async (v) => {
          s.anthropicApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      new Setting(el).setName("Model").addText((t) =>
        t.setValue(s.anthropicModel).onChange(async (v) => {
          s.anthropicModel = v.trim();
          await this.plugin.saveSettings();
        })
      );
    } else {
      new Setting(el).setName("API key").addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.geminiApiKey).onChange(async (v) => {
          s.geminiApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      new Setting(el).setName("Model").addText((t) =>
        t.setValue(s.geminiModel).onChange(async (v) => {
          s.geminiModel = v.trim();
          await this.plugin.saveSettings();
        })
      );
    }

    new Setting(el)
      .setName("Vision model")
      .setDesc("Used for PDF visual import. Empty = use the main model (it must accept images).")
      .addText((t) =>
        t.setValue(s.visionModel).onChange(async (v) => {
          s.visionModel = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(el).setName("Temperature").addSlider((sl) =>
      sl
        .setLimits(0, 1, 0.1)
        .setValue(s.temperature)
        .setDynamicTooltip()
        .onChange(async (v) => {
          s.temperature = v;
          await this.plugin.saveSettings();
        })
    );

    new Setting(el)
      .setName("Test model")
      .setDesc("Send one tiny translation request to verify provider, key and model.")
      .addButton((b) =>
        b.setButtonText("Test").onClick(async () => {
          b.setDisabled(true).setButtonText("Testing…");
          try {
            const reply = await this.plugin.testEngineConnection(false);
            new Notice(`Model OK — replied: ${reply.slice(0, 80)}`);
          } catch (e) {
            new Notice(`Model test failed: ${(e as Error).message}`, 10000);
          } finally {
            b.setDisabled(false).setButtonText("Test");
          }
        })
      );

    new Setting(el)
      .setName("Test vision model")
      .setDesc("Verify the vision model used for PDF visual import (sends one blank-image request).")
      .addButton((b) =>
        b.setButtonText("Test").onClick(async () => {
          b.setDisabled(true).setButtonText("Testing…");
          try {
            const reply = await this.plugin.testEngineConnection(true);
            new Notice(reply);
          } catch (e) {
            new Notice(`Vision test failed: ${(e as Error).message}`, 10000);
          } finally {
            b.setDisabled(false).setButtonText("Test");
          }
        })
      );
  }

  private renderQueueSection(el: HTMLElement): void {
    el.createEl("h3", { text: "Background translation" });
    const s = this.plugin.settings;

    new Setting(el)
      .setName("Concurrency")
      .setDesc("Parallel requests sent to the engine (keep low for rate limits).")
      .addSlider((sl) =>
        sl
          .setLimits(1, 8, 1)
          .setValue(s.concurrency)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.concurrency = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(el).setName("Max retries per batch").addSlider((sl) =>
      sl
        .setLimits(1, 6, 1)
        .setValue(s.maxRetries)
        .setDynamicTooltip()
        .onChange(async (v) => {
          s.maxRetries = v;
          await this.plugin.saveSettings();
        })
    );

    new Setting(el)
      .setName("Batch size (characters)")
      .setDesc("Blocks are packed into engine calls up to this many characters.")
      .addText((t) =>
        t.setValue(String(s.batchCharLimit)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!Number.isNaN(n) && n >= 500) {
            s.batchCharLimit = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(el)
      .setName("Context blocks")
      .setDesc("Trailing blocks from the previous batch sent as read-only context for coherence.")
      .addSlider((sl) =>
        sl
          .setLimits(0, 4, 1)
          .setValue(s.contextBlocks)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.contextBlocks = v;
            await this.plugin.saveSettings();
          })
      );
  }

  private renderMarkerSection(el: HTMLElement): void {
    el.createEl("h3", { text: "Page markers" });
    const s = this.plugin.settings;

    const presetNames: Record<string, string> = {};
    for (const p of PAGE_MARKER_PRESETS) presetNames[p.id] = `${p.id} — ${p.sample}`;
    presetNames["custom"] = "Custom regex";
    presetNames["none"] = "None (align by section/paragraph)";

    new Setting(el)
      .setName("Marker preset")
      .setDesc("How original page numbers are written in your markdown sources.")
      .addDropdown((dd) =>
        dd
          .addOptions(presetNames)
          .setValue(s.pageMarkerPreset)
          .onChange(async (v) => {
            s.pageMarkerPreset = v;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (s.pageMarkerPreset === "custom") {
      new Setting(el)
        .setName("Custom regex")
        .setDesc("Must contain a capture group for the page number, e.g. ^\\[pg\\.(\\d+)\\]$")
        .addText((t) =>
          t.setValue(s.pageMarkerCustomRegex).onChange(async (v) => {
            s.pageMarkerCustomRegex = v;
            await this.plugin.saveSettings();
          })
        );
    }
  }

  private renderGlossarySection(el: HTMLElement): void {
    el.createEl("h3", { text: "Glossary" });
    const s = this.plugin.settings;

    new Setting(el)
      .setName("Glossary file")
      .setDesc("Markdown table | Term | Translation or LEAVE |. Per-document overrides live in frontmatter.")
      .addText((t) =>
        t.setValue(s.glossaryPath).onChange(async (v) => {
          s.glossaryPath = normalizePath(v.trim());
          await this.plugin.saveSettings();
        })
      )
      .addExtraButton((b) =>
        b.setIcon("go-to-file").setTooltip("Open glossary").onClick(() => {
          this.plugin.openGlossaryFile();
        })
      );

    const maskDesc: Record<MaskTarget, string> = {
      code: "Fenced code blocks and inline code",
      math: "Display $$…$$ formulas",
      inlineMath: "Inline $…$ math (heuristic, disable if it eats currency amounts)",
      image: "Image embeds",
      wikilink: "[[Wikilinks]]",
      html: "HTML tags",
      url: "Bare URLs",
    };
    for (const target of MASK_TARGETS) {
      new Setting(el)
        .setName(`Mask: ${target}`)
        .setDesc(maskDesc[target])
        .addToggle((tg) =>
          tg.setValue(s.maskTargets.includes(target)).onChange(async (v) => {
            const set = new Set(s.maskTargets);
            if (v) set.add(target);
            else set.delete(target);
            s.maskTargets = [...set];
            await this.plugin.saveSettings();
          })
        );
    }
  }

  private renderPresentationSection(el: HTMLElement): void {
    el.createEl("h3", { text: "Reading view" });
    const s = this.plugin.settings;

    new Setting(el).setName("Default layout").addDropdown((dd) =>
      dd
        .addOptions({ horizontal: "Side by side", vertical: "Stacked" })
        .setValue(s.layout)
        .onChange(async (v) => {
          s.layout = v as LayoutMode;
          await this.plugin.saveSettings();
        })
    );

    new Setting(el).setName("Default pane").addDropdown((dd) =>
      dd
        .addOptions({ both: "Both", original: "Original only", translation: "Translation only" })
        .setValue(s.paneMode)
        .onChange(async (v) => {
          s.paneMode = v as PaneMode;
          await this.plugin.saveSettings();
        })
    );

    new Setting(el)
      .setName("Paged mode")
      .setDesc("Show one original page at a time with page-turn buttons.")
      .addToggle((tg) =>
        tg.setValue(s.pagedMode).onChange(async (v) => {
          s.pagedMode = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(el)
      .setName("Show selection translate icon")
      .setDesc("A small icon appears when text is selected; click it to translate.")
      .addToggle((tg) =>
        tg.setValue(s.popupAutoShowIcon).onChange(async (v) => {
          s.popupAutoShowIcon = v;
          await this.plugin.saveSettings();
        })
      );
  }

  private renderPdfSection(el: HTMLElement): void {
    el.createEl("h3", { text: "PDF import" });
    const s = this.plugin.settings;

    new Setting(el)
      .setName("Import mode")
      .setDesc("Vision mode renders each page as an image and lets a vision model transcribe LaTeX — best for formula-heavy papers.")
      .addDropdown((dd) =>
        dd
          .addOptions({ ask: "Ask each time", text: "Text extraction (fast, cheap)", vision: "Vision LLM (accurate formulas)" })
          .setValue(s.pdfImportMode)
          .onChange(async (v) => {
            s.pdfImportMode = v as PdfImportMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(el)
      .setName("Page image scale")
      .setDesc("Higher = sharper but more tokens (1.5–3 recommended).")
      .addSlider((sl) =>
        sl
          .setLimits(1, 3, 0.5)
          .setValue(s.pdfImageScale)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.pdfImageScale = v;
            await this.plugin.saveSettings();
          })
      );
  }

  private renderStorageSection(el: HTMLElement): void {
    el.createEl("h3", { text: "Storage" });
    const s = this.plugin.settings;

    new Setting(el)
      .setName("Translation cache folder")
      .setDesc("Hidden folder holding per-document translation caches. Delete it to force full re-translation.")
      .addText((t) =>
        t.setValue(s.cacheFolder).onChange(async (v) => {
          s.cacheFolder = normalizePath(v.trim() || ".bilingual");
          await this.plugin.saveSettings();
        })
      );

    new Setting(el).addButton((b) =>
      b
        .setButtonText("Clear all caches")
        .setWarning()
        .onClick(async () => {
          const count = await this.plugin.clearAllCaches();
          new Notice(`Removed ${count} cache file${count === 1 ? "" : "s"}.`);
        })
    );
  }
}
