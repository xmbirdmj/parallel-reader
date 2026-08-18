declare module "pdfjs-dist/build/pdf.worker.js" {
  const workerSource: string;
  export default workerSource;
}

declare module "pdfjs-dist/build/pdf.js" {
  export const GlobalWorkerOptions: { workerSrc: string };
  export function getDocument(opts: { data: Uint8Array }): { promise: Promise<PdfDocument> };
  interface PdfDocument {
    numPages: number;
    getPage(n: number): Promise<PdfPage>;
  }
  interface PdfPage {
    getViewport(opts: { scale: number }): { width: number; height: number };
    getTextContent(): Promise<{ items: TextItem[] }>;
    render(opts: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
    cleanup(): void;
  }
  interface TextItem {
    str: string;
    transform: number[];
    height: number;
    hasEOL: boolean;
  }
  export type PDFPageProxy = PdfPage;
}
