import { App, Notice, setIcon } from "obsidian";
import type { ParallelReaderPlugin } from "../main";
import { appendGlossaryEntry } from "../core/glossary";
import type { LookupResult } from "../engines/types";
import { countWords } from "../util";
import { L } from "../i18n";

/**
 * Selection translation: floating icon on text selection, popup with
 * dictionary/translation results, and one-click glossary actions.
 *
 * Obsidian popout windows each have their own document — listeners and popup
 * elements must attach to the document the selection lives in.
 */
export class SelectionPopupManager {
  private iconEl: HTMLElement | null = null;
  private popupEl: HTMLElement | null = null;
  private lastSelection = "";
  private cleanups: Array<() => void> = [];

  constructor(
    private readonly app: App,
    private readonly plugin: ParallelReaderPlugin
  ) {}

  register(): void {
    this.bindDocument(document);
    this.plugin.registerEvent(
      this.app.workspace.on("window-open", (win) => {
        if (win) this.bindDocument(win.doc);
      })
    );
    this.plugin.registerEvent(
      this.app.workspace.on("window-close", (win) => {
        if (win) this.unbindDocument(win.doc);
      })
    );
    // Final cleanup on plugin unload.
    this.plugin.register(() => {
      for (const fn of this.cleanups) fn();
      this.cleanups = [];
      this.dismiss();
    });
  }

  private bindDocument(doc: Document): void {
    const onMouseUp = () => {
      if (!this.plugin.settings.popupAutoShowIcon) return;
      window.setTimeout(() => this.maybeShowIcon(doc), 10);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") this.dismiss();
    };
    doc.addEventListener("mouseup", onMouseUp);
    doc.addEventListener("keydown", onKeyDown);
    this.cleanups.push(() => {
      doc.removeEventListener("mouseup", onMouseUp);
      doc.removeEventListener("keydown", onKeyDown);
    });
  }

  private unbindDocument(doc: Document): void {
    // Listeners die with the window; just forget elements living in it.
    if (this.iconEl?.ownerDocument === doc) this.iconEl = null;
    if (this.popupEl?.ownerDocument === doc) this.popupEl = null;
  }

  private currentSelectionText(doc: Document): string | null {
    const sel = doc.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().trim();
    if (!text || text.length > 4000) return null;
    const anchor = sel.anchorNode;
    const el = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
    // Markdown content (edit/reading view) and our bilingual view panes.
    if (!el?.closest(".markdown-source-view, .markdown-reading-view, .pagesync-translate-view")) return null;
    return text;
  }

  private maybeShowIcon(doc: Document): void {
    this.removeIcon();
    const text = this.currentSelectionText(doc);
    if (!text) return;
    const sel = doc.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const icon = doc.body.createDiv({ cls: "pagesync-translate-selbtn" });
    setIcon(icon, "languages");
    icon.style.left = `${Math.max(8, rect.left + rect.width / 2 - 14)}px`;
    icon.style.top = `${Math.max(8, rect.bottom + 6)}px`;
    icon.onclick = () => {
      this.lastSelection = text;
      this.showPopup(text, rect, doc);
      this.removeIcon();
    };
    this.iconEl = icon;
  }

  /** Entry point for the command palette / hotkey (focused window). */
  async translateSelectionCommand(): Promise<void> {
    const doc =
      (typeof activeDocument !== "undefined" && activeDocument) || document;
    const text = this.currentSelectionText(doc);
    if (!text) {
      new Notice(L("Select some text first.", "请先选中一段文字。"));
      return;
    }
    const sel = doc.getSelection();
    const rect =
      sel && sel.rangeCount > 0
        ? sel.getRangeAt(0).getBoundingClientRect()
        : doc.body.getBoundingClientRect();
    this.lastSelection = text;
    this.showPopup(text, rect, doc);
  }

  private removeIcon(): void {
    this.iconEl?.remove();
    this.iconEl = null;
  }

  dismiss(): void {
    this.removeIcon();
    this.popupEl?.remove();
    this.popupEl = null;
  }

  private showPopup(text: string, anchorRect: DOMRect, doc: Document): void {
    this.dismiss();
    const popup = doc.body.createDiv({ cls: "pagesync-translate-popup is-loading" });
    popup.setText(L("Translating…", "翻译中…"));
    this.positionPopup(popup, anchorRect, doc);
    this.popupEl = popup;

    // Click outside dismisses (same window).
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".pagesync-translate-popup, .pagesync-translate-selbtn")) {
        this.dismiss();
        doc.removeEventListener("mousedown", onDown, true);
      }
    };
    doc.addEventListener("mousedown", onDown, true);

    void this.plugin
      .getEngine()
      .lookup(text, "Simplified Chinese")
      .then((result) => {
        if (this.popupEl !== popup) return;
        popup.removeClass("is-loading");
        this.renderResult(popup, text, result, anchorRect, doc);
      })
      .catch((e: Error) => {
        if (this.popupEl !== popup) return;
        popup.removeClass("is-loading");
        popup.empty();
        popup.createDiv({ cls: "pagesync-translate-popup-error", text: L("Translation failed:", "翻译失败：") + ` ${e.message}` });
      });
  }

  private positionPopup(popup: HTMLElement, anchorRect: DOMRect, doc: Document): void {
    const win = doc.defaultView ?? window;
    popup.style.visibility = "hidden";
    win.setTimeout(() => {
      const r = popup.getBoundingClientRect();
      let left = Math.min(anchorRect.left, win.innerWidth - r.width - 16);
      left = Math.max(8, left);
      let top = anchorRect.bottom + 8;
      if (top + r.height > win.innerHeight - 8) top = Math.max(8, anchorRect.top - r.height - 8);
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
      popup.style.visibility = "";
    }, 0);
  }

  private renderResult(
    popup: HTMLElement,
    text: string,
    result: LookupResult,
    anchorRect: DOMRect,
    doc: Document
  ): void {
    popup.empty();
    const termLike = countWords(text) <= 3 && !/[.!?。！？]/.test(text);

    if (result.kind === "dict") {
      const head = popup.createDiv();
      head.createSpan({ cls: "pagesync-translate-popup-term", text: result.term || text });
      if (result.phonetic) head.createSpan({ cls: "pagesync-translate-popup-phonetic", text: result.phonetic });
      for (const sense of result.senses.slice(0, 5)) {
        const line = popup.createDiv({
          cls: "pagesync-translate-popup-sense pagesync-translate-popup-sense-pick",
          attr: { title: L("Click to save this as the term's translation", "点击将此义项存为术语译法") },
        });
        if (sense.pos) line.createSpan({ cls: "pos", text: sense.pos });
        line.createSpan({ text: sense.def });
        line.onclick = () => {
          this.renderMappingInput(popup, text, anchorRect, result, sense.def, doc);
        };
      }
      for (const ex of (result.examples ?? []).slice(0, 2)) {
        const box = popup.createDiv({ cls: "pagesync-translate-popup-example" });
        box.createDiv({ text: ex.en });
        box.createDiv({ text: ex.zh });
      }
    } else {
      popup.createDiv({ cls: "pagesync-translate-popup-translation", text: result.text });
    }

    const actions = popup.createDiv({ cls: "pagesync-translate-popup-actions" });
    if (termLike) {
      const leaveBtn = actions.createEl("button", { text: L("Don't translate this term", "此术语不翻译") });
      leaveBtn.onclick = async () => {
        await appendGlossaryEntry(this.app, this.plugin.settings.glossaryPath, text, "");
        new Notice(L(`Added "${text}" to glossary (keep original).`, `已将 "${text}" 加入术语表（保留原文）。`));
        this.dismiss();
      };
      const mapBtn = actions.createEl("button", { text: L("Translate this term as…", "此术语译为…") });
      mapBtn.onclick = () => {
        this.renderMappingInput(popup, text, anchorRect, result, undefined, doc);
      };
    }
    const copyBtn = actions.createEl("button", { text: L("Copy", "复制") });
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(result.kind === "dict" ? result.senses.map((s) => s.def).join("; ") : result.text);
      new Notice(L("Copied.", "已复制。"));
    };
    if (termLike) {
      popup.createDiv({
        cls: "pagesync-translate-popup-hint",
        text: L("Glossary changes take effect on newly translated blocks.", "术语表变更仅对之后翻译的段落生效。"),
      });
    }
  }

  private renderMappingInput(
    popup: HTMLElement,
    term: string,
    anchorRect: DOMRect,
    result: LookupResult,
    prefill: string | undefined,
    doc: Document
  ): void {
    const suggestion = prefill ?? (result.kind === "dict" ? result.senses[0]?.def ?? "" : result.text);
    popup.empty();
    const input = popup.createEl("input", { type: "text", attr: { placeholder: L(`Translation for "${term}"`, `"${term}" 的译文`) } });
    input.value = suggestion.split(/[;；,，]/)[0]?.trim() ?? "";
    const actions = popup.createDiv({ cls: "pagesync-translate-popup-actions" });
    const save = actions.createEl("button", { text: L("Save", "保存"), cls: "mod-cta" });
    save.onclick = async () => {
      const mapping = input.value.trim();
      if (!mapping) return;
      await appendGlossaryEntry(this.app, this.plugin.settings.glossaryPath, term, mapping);
      new Notice(L(`Added "${term}" → "${mapping}" to glossary.`, `已将 "${term}" → "${mapping}" 加入术语表。`));
      this.dismiss();
    };
    const cancel = actions.createEl("button", { text: L("Cancel", "取消") });
    cancel.onclick = () => this.dismiss();
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") save.click();
    });
    this.positionPopup(popup, anchorRect, doc);
    input.focus();
  }
}
