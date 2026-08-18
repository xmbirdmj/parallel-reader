declare module "pdfjs-dist/build/pdf.worker.js" {
  export const WorkerMessageHandler: unknown;
}

declare module "pdfjs-dist/build/pdf.js" {
  export const GlobalWorkerOptions: { workerSrc: string };
  export interface PdfJsPage {
    getViewport(opts: { scale: number }): { width: number; height: number };
    getTextContent(): Promise<{ items: unknown[] }>;
    render(opts: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
    cleanup(): void;
  }
  export function getDocument(opts: {
    data: Uint8Array;
    worker?: unknown;
  }): { promise: Promise<{ numPages: number; getPage(n: number): Promise<PdfJsPage> }> };
}
