import type { App } from "obsidian";
import { Notice, normalizePath, PluginSettingTab, Setting } from "obsidian";
import type { ParallelReaderPlugin } from "./main";
import { MASK_TARGETS, PAGE_MARKER_PRESETS, type MaskTarget } from "./core/presets";
import { L, type UiLanguageMode } from "./i18n";

export type LayoutMode = "horizontal" | "vertical";
export type PaneMode = "both" | "original" | "translation";
export type PdfImportMode = "text" | "vision" | "ask";
export type EngineId = "openai" | "anthropic" | "gemini";
export type ReaderTheme = "paper" | "sepia" | "green" | "night";

export interface ParallelReaderSettings {
  /** UI language: en / zh / bilingual / follow Obsidian. */
  uiLanguage: UiLanguageMode;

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
  /** Reader appearance (bilingual view): font size in px, line height, theme. */
  readerFontSize: number;
  readerLineHeight: number;
  readerTheme: ReaderTheme;

  /** Storage. */
  cacheFolder: string;

  /** PDF import. */
  pdfImportMode: PdfImportMode;
  pdfImageScale: number;
}

export const DEFAULT_SETTINGS: ParallelReaderSettings = {
  uiLanguage: "auto",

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
  readerFontSize: 16,
  readerLineHeight: 1.7,
  readerTheme: "paper",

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
    new Setting(containerEl).setName("PageSync Translate").setHeading();

    this.renderLanguageSection(containerEl);
    this.renderEngineSection(containerEl);
    this.renderQueueSection(containerEl);
    this.renderMarkerSection(containerEl);
    this.renderGlossarySection(containerEl);
    this.renderPresentationSection(containerEl);
    this.renderPdfSection(containerEl);
    this.renderStorageSection(containerEl);
  }

  private renderLanguageSection(el: HTMLElement): void {
    new Setting(el).setName(L("Interface language", "界面语言")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Language", "语言"))
      .setDesc(
        L(
          "Affects menus, notices and dialogs. Command names update after reloading the plugin.",
          "影响菜单、通知和对话框。命令名称在重载插件后更新。"
        )
      )
      .addDropdown((dd) =>
        dd
          .addOptions({
            auto: L("Follow Obsidian", "跟随 Obsidian"),
            zh: "中文",
            en: "English",
            bilingual: L("English · 中文 (both)", "English · 中文（双语同显）"),
          })
          .setValue(s.uiLanguage)
          .onChange(async (v) => {
            s.uiLanguage = v as UiLanguageMode;
            this.plugin.applyUiLanguage();
            await this.plugin.saveSettings();
            this.display();
          })
      );
  }

  private renderEngineSection(el: HTMLElement): void {
    new Setting(el).setName(L("Translation engine", "翻译引擎")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Provider", "服务商"))
      .setDesc(
        L(
          "OpenAI-compatible endpoints work with DeepSeek, Kimi, Zhipu, Ollama and others.",
          "OpenAI 兼容端点适用于 DeepSeek、Kimi、智谱、Ollama 等。"
        )
      )
      .addDropdown((dd) =>
        dd
          .addOptions({
            openai: L("OpenAI-compatible", "OpenAI 兼容"),
            anthropic: L("Anthropic Claude", "Anthropic Claude"),
            gemini: L("Google Gemini", "Google Gemini"),
          })
          .setValue(s.engine)
          .onChange(async (v) => {
            s.engine = v as EngineId;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    const modelSetting = (getName: () => string, setValue: (v: string) => Promise<void>, current: string) =>
      new Setting(el)
        .setName(getName())
        .addText((t) =>
          t.setValue(current).onChange((v) => {
            void setValue(v.trim());
          })
        );

    if (s.engine === "openai") {
      new Setting(el)
        .setName(L("Base URL", "接口地址"))
        .addText((t) =>
          t.setValue(s.openaiBaseUrl).onChange(async (v) => {
            s.openaiBaseUrl = v.trim();
            await this.plugin.saveSettings();
          })
        );
      new Setting(el).setName(L("API key", "API 密钥")).addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.openaiApiKey).onChange(async (v) => {
          s.openaiApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      modelSetting(
        () => L("Model", "模型"),
        async (v) => {
          s.openaiModel = v;
          await this.plugin.saveSettings();
        },
        s.openaiModel
      ).addButton((b) => this.wireTestButton(b, false));
    } else if (s.engine === "anthropic") {
      new Setting(el).setName(L("API key", "API 密钥")).addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.anthropicApiKey).onChange(async (v) => {
          s.anthropicApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      modelSetting(
        () => L("Model", "模型"),
        async (v) => {
          s.anthropicModel = v;
          await this.plugin.saveSettings();
        },
        s.anthropicModel
      ).addButton((b) => this.wireTestButton(b, false));
    } else {
      new Setting(el).setName(L("API key", "API 密钥")).addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.geminiApiKey).onChange(async (v) => {
          s.geminiApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });
      modelSetting(
        () => L("Model", "模型"),
        async (v) => {
          s.geminiModel = v;
          await this.plugin.saveSettings();
        },
        s.geminiModel
      ).addButton((b) => this.wireTestButton(b, false));
    }

    new Setting(el)
      .setName(L("Vision model", "视觉模型"))
      .setDesc(
        L(
          "Used for PDF visual import. Empty = use the main model (it must accept images).",
          "用于 PDF 视觉导入。留空 = 使用主模型（需支持图像）。"
        )
      )
      .addText((t) =>
        t.setValue(s.visionModel).onChange(async (v) => {
          s.visionModel = v.trim();
          await this.plugin.saveSettings();
        })
      )
      .addButton((b) => this.wireTestButton(b, true));

    new Setting(el)
      .setName(L("Temperature", "温度"))
      .addSlider((sl) =>
        sl
          .setLimits(0, 1, 0.1)
          .setValue(s.temperature)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.temperature = v;
            await this.plugin.saveSettings();
        })
      );
  }

  /** Small "Test" button wired to the engine connectivity check. */
  private wireTestButton(
    b: import("obsidian").ButtonComponent,
    vision: boolean
  ): import("obsidian").ButtonComponent {
    b.setButtonText(L("Test", "测试")).setTooltip(
      vision
        ? L("Send one blank-image request to the vision model", "向视觉模型发送一张空白图请求")
        : L("Send one tiny translation request", "发送一条迷你翻译请求")
    );
    b.onClick(async () => {
      b.setDisabled(true).setButtonText(L("Testing…", "测试中…"));
      try {
        const reply = await this.plugin.testEngineConnection(vision);
        new Notice(
          vision
            ? reply
            : L("Model OK — replied:", "模型正常 — 回复：") + ` ${reply.slice(0, 80)}`
        );
      } catch (e) {
        new Notice(L("Test failed:", "测试失败：") + ` ${(e as Error).message}`, 10000);
      } finally {
        b.setDisabled(false).setButtonText(L("Test", "测试"));
      }
    });
    return b;
  }

  private renderQueueSection(el: HTMLElement): void {
    new Setting(el).setName(L("Background translation", "后台翻译")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Concurrency", "并发数"))
      .setDesc(L("Parallel requests sent to the engine (keep low for rate limits).", "同时发送的请求数（限速敏感时调低）。"))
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

    new Setting(el)
      .setName(L("Max retries per batch", "每批最大重试"))
      .addSlider((sl) =>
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
      .setName(L("Batch size (characters)", "批次大小（字符）"))
      .setDesc(L("Blocks are packed into engine calls up to this many characters.", "按此字符数上限将段落打包成请求。"))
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
      .setName(L("Context blocks", "上下文段数"))
      .setDesc(
        L("Trailing blocks from the previous batch sent as read-only context for coherence.", "将上一批末尾段落作为只读上下文发送，提高连贯性。")
      )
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
    new Setting(el).setName(L("Page markers", "页码标记")).setHeading();
    const s = this.plugin.settings;

    const presetNames: Record<string, string> = {};
    for (const p of PAGE_MARKER_PRESETS) presetNames[p.id] = `${p.id} — ${p.sample}`;
    presetNames["custom"] = L("Custom regex", "自定义正则");
    presetNames["none"] = L("None (align by section/paragraph)", "无（按章节/段落对齐）");

    new Setting(el)
      .setName(L("Marker preset", "标记预设"))
      .setDesc(L("How original page numbers are written in your markdown sources.", "源文档中原版页码的书写格式。"))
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
        .setName(L("Custom regex", "自定义正则"))
        .setDesc(L("Must contain a capture group for the page number, e.g. ^\\[pg\\.(\\d+)\\]$", "需含页码捕获组，如 ^\\[pg\\.(\\d+)\\]$"))
        .addText((t) =>
          t.setValue(s.pageMarkerCustomRegex).onChange(async (v) => {
            s.pageMarkerCustomRegex = v;
            await this.plugin.saveSettings();
          })
        );
    }
  }

  private renderGlossarySection(el: HTMLElement): void {
    new Setting(el).setName(L("Glossary", "术语表")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Glossary file", "术语表文件"))
      .setDesc(
        L(
          "Markdown table | Term | Translation or LEAVE |. Per-document overrides live in frontmatter.",
          "Markdown 表格 | 术语 | 译文或 LEAVE |。文档级覆盖写在 frontmatter。"
        )
      )
      .addText((t) =>
        t.setValue(s.glossaryPath).onChange(async (v) => {
          s.glossaryPath = normalizePath(v.trim());
          await this.plugin.saveSettings();
        })
      )
      .addExtraButton((b) =>
        b.setIcon("go-to-file").setTooltip(L("Open glossary", "打开术语表")).onClick(() => {
          this.plugin.openGlossaryFile();
        })
      );

    const maskDesc: Record<MaskTarget, [string, string]> = {
      code: ["Fenced code blocks and inline code", "代码块与行内代码"],
      math: ["Display $$…$$ formulas", "展示公式 $$…$$"],
      inlineMath: ["Inline $…$ math (heuristic, disable if it eats currency amounts)", "行内公式 $…$（启发式识别，误伤货币金额时可关闭）"],
      image: ["Image embeds", "图片嵌入"],
      wikilink: ["[[Wikilinks]]", "[[双链]]"],
      html: ["HTML tags", "HTML 标签"],
      url: ["Bare URLs", "裸链接"],
    };
    new Setting(el).setName(L("Protected structures (masked during translation)", "翻译时掩码保护的结构")).setHeading();
    for (const target of MASK_TARGETS) {
      new Setting(el)
        .setName(target)
        .setDesc(L(maskDesc[target][0], maskDesc[target][1]))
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
    new Setting(el).setName(L("Reading view", "阅读视图")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Default layout", "默认布局"))
      .addDropdown((dd) =>
        dd
          .addOptions({
            horizontal: L("Side by side", "左右分栏"),
            vertical: L("Stacked", "上下分栏"),
          })
          .setValue(s.layout)
          .onChange(async (v) => {
            s.layout = v as LayoutMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(el)
      .setName(L("Default pane", "默认栏位"))
      .addDropdown((dd) =>
        dd
          .addOptions({
            both: L("Both", "双语"),
            original: L("Original only", "仅原文"),
            translation: L("Translation only", "仅译文"),
          })
          .setValue(s.paneMode)
          .onChange(async (v) => {
            s.paneMode = v as PaneMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(el)
      .setName(L("Paged mode", "翻页模式"))
      .setDesc(L("Show one original page at a time with page-turn buttons.", "一次显示一页，带翻页按钮。"))
      .addToggle((tg) =>
        tg.setValue(s.pagedMode).onChange(async (v) => {
          s.pagedMode = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(el)
      .setName(L("Show selection translate icon", "显示划词翻译图标"))
      .setDesc(L("A small icon appears when text is selected; click it to translate.", "选中文字时浮现小图标，点击即翻译。"))
      .addToggle((tg) =>
        tg.setValue(s.popupAutoShowIcon).onChange(async (v) => {
          s.popupAutoShowIcon = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(el).setName(L("Reader appearance", "阅读外观")).setHeading();
    new Setting(el)
      .setName(L("Font size", "字体大小"))
      .addSlider((sl) =>
        sl
          .setLimits(12, 24, 1)
          .setValue(s.readerFontSize)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.readerFontSize = v;
            await this.plugin.saveSettings();
            this.plugin.refreshReaderStyles();
          })
      );
    new Setting(el)
      .setName(L("Line height", "行距"))
      .addDropdown((dd) =>
        dd
          .addOptions({
            "1.5": L("Compact", "紧凑"),
            "1.7": L("Normal", "标准"),
            "2.0": L("Loose", "宽松"),
          })
          .setValue(String(s.readerLineHeight))
          .onChange(async (v) => {
            s.readerLineHeight = parseFloat(v);
            await this.plugin.saveSettings();
            this.plugin.refreshReaderStyles();
          })
      );
    new Setting(el)
      .setName(L("Reading theme", "阅读主题"))
      .setDesc(L("Paper follows your Obsidian theme; the others are fixed reading palettes.", "纸张跟随 Obsidian 主题；其余为固定阅读配色。"))
      .addDropdown((dd) =>
        dd
          .addOptions({
            paper: L("Paper", "纸张"),
            sepia: L("Sepia", "米黄"),
            green: L("Eye-care green", "护眼绿"),
            night: L("Night", "夜间"),
          })
          .setValue(s.readerTheme)
          .onChange(async (v) => {
            s.readerTheme = v as ReaderTheme;
            await this.plugin.saveSettings();
            this.plugin.refreshReaderStyles();
          })
      );
  }

  private renderPdfSection(el: HTMLElement): void {
    new Setting(el).setName(L("PDF import", "PDF 导入")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Import mode", "导入模式"))
      .setDesc(
        L(
          "Vision mode renders each page as an image and lets a vision model transcribe LaTeX — best for formula-heavy papers.",
          "视觉模式将每页渲染为图像，由视觉模型转写 LaTeX——最适合公式密集的论文。"
        )
      )
      .addDropdown((dd) =>
        dd
          .addOptions({
            ask: L("Ask each time", "每次询问"),
            text: L("Text extraction (fast, cheap)", "文本提取（快、便宜）"),
            vision: L("Vision LLM (accurate formulas)", "视觉 LLM（公式精准）"),
          })
          .setValue(s.pdfImportMode)
          .onChange(async (v) => {
            s.pdfImportMode = v as PdfImportMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(el)
      .setName(L("Page image scale", "页面图像倍率"))
      .setDesc(L("Higher = sharper but more tokens (1.5–3 recommended).", "越高越清晰但消耗更多 token（建议 1.5–3）。"))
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
    new Setting(el).setName(L("Storage", "存储")).setHeading();
    const s = this.plugin.settings;

    new Setting(el)
      .setName(L("Translation cache folder", "翻译缓存文件夹"))
      .setDesc(
        L(
          "Hidden folder holding per-document translation caches. Delete it to force full re-translation.",
          "存放各文档翻译缓存的隐藏文件夹。删除后强制全部重翻。"
        )
      )
      .addText((t) =>
        t.setValue(s.cacheFolder).onChange(async (v) => {
          s.cacheFolder = normalizePath(v.trim() || ".bilingual");
          await this.plugin.saveSettings();
        })
      );

    new Setting(el).addButton((b) =>
      b
        .setButtonText(L("Clear all caches", "清空全部缓存"))
        .setWarning()
        .onClick(async () => {
          const count = await this.plugin.clearAllCaches();
          new Notice(L(`Removed ${count} cache file(s).`, `已删除 ${count} 个缓存文件。`));
        })
    );
  }
}
