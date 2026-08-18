import { App } from "obsidian";

/**
 * Best-effort page sync between the bilingual view and Obsidian's built-in
 * PDF viewer opened in another leaf. Uses the DOM because the PDF viewer has
 * no public plugin API. Guarded so any Obsidian update that changes the DOM
 * simply disables the feature instead of throwing.
 */
export function syncPdfViewerPage(app: App, pageNo: number): void {
  try {
    const leaves = app.workspace.getLeavesOfType("pdf");
    if (leaves.length === 0) return;
    for (const leaf of leaves) {
      const container = leaf.view.containerEl.querySelector(".pdf-viewer");
      const viewer = (container as { pdfViewer?: { scrollPageIntoView?: (p: { pageNumber: number }) => void } } | null)
        ?.pdfViewer;
      viewer?.scrollPageIntoView?.({ pageNumber: pageNo });
    }
  } catch {
    // DOM internals changed — silently skip; not a plugin error.
  }
}
