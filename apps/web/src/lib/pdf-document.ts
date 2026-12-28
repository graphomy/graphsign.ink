import type { PDFDocumentProxy } from 'pdfjs-dist';

/** Loads PDF.js lazily so document parsing does not enter the initial app bundle. */
export async function loadPdfDocument(urlOrData: string | ArrayBuffer | Uint8Array) {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  if (typeof urlOrData === 'string' && urlOrData.startsWith('blob:')) {
    try {
      const res = await fetch(urlOrData);
      const data = await res.arrayBuffer();
      return await pdfjs.getDocument({ data }).promise;
    } catch {
      return await pdfjs.getDocument({ url: urlOrData }).promise;
    }
  }

  if (typeof urlOrData === 'string') {
    return await pdfjs.getDocument({ url: urlOrData }).promise;
  }

  return await pdfjs.getDocument({ data: urlOrData }).promise;
}

/** Releases PDF document worker/memory resources across PDF.js v5/v6 proxies. */
export function destroyPdfDocument(doc: PDFDocumentProxy | undefined) {
  if (!doc) return;
  const legacyDoc = doc as PDFDocumentProxy & { destroy?: () => Promise<void> };
  if (typeof legacyDoc.destroy === 'function') {
    void legacyDoc.destroy();
    return;
  }
  if (doc.loadingTask && typeof doc.loadingTask.destroy === 'function') {
    void doc.loadingTask.destroy();
    return;
  }
  void doc.cleanup();
}
