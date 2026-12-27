import { clamp } from './utils.js';
import { runDurableBatch } from './batch.js';
import { loadPdfJs } from './runtime.js';

function createCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export async function renderPdfPages(file, {
  scale = 2,
  pageNumbers: requestedPages,
  retainPages = true,
  maxPages = 50,
  onProgress,
  onPage,
  signal,
  pdfLoader = loadPdfJs,
  canvasFactory = createCanvas
} = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('A readable PDF file is required.');
  const safeScale = clamp(Number(scale) || 2, 0.5, 4);
  const safeMaxPages = Math.trunc(clamp(Number(maxPages) || 50, 1, 50));
  const pdfjs = await pdfLoader();
  const bytes = new Uint8Array(await file.arrayBuffer());
  let loadingTask = null;
  let pdfDocument = null;

  try {
    loadingTask = pdfjs.getDocument({ data: bytes });
    pdfDocument = await loadingTask.promise;
    const count = Math.min(pdfDocument.numPages, safeMaxPages);
    const pages = [];

    const pageNumbers = requestedPages || Array.from({ length: count }, (_entry, index) => index + 1);
    if (!Array.isArray(pageNumbers) || pageNumbers.length > 50 || pageNumbers.some((number) => !Number.isInteger(number) || number < 1 || number > pdfDocument.numPages)) throw new Error('Invalid PDF page range.');
    const summary = await runDurableBatch(pageNumbers, async (pageNumber) => {
      const page = await pdfDocument.getPage(pageNumber);
      let canvas = null;
      try {
        const viewport = page.getViewport({ scale: safeScale });
        canvas = canvasFactory(Math.ceil(viewport.width), Math.ceil(viewport.height));
        if (!canvas) throw new Error('Unable to allocate a canvas for the PDF page.');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext?.('2d', { alpha: false });
        if (!context) throw new Error('Unable to create a 2D canvas context for the PDF page.');
        await page.render({ canvasContext: context, viewport }).promise;
        return {
          label: `${file.name} — page ${pageNumber}`,
          dataUrl: canvas.toDataURL('image/jpeg', 0.94),
          width: canvas.width,
          height: canvas.height,
          pageNumber,
          totalPages: pdfDocument.numPages
        };
      } finally {
        page.cleanup?.();
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    }, {
      signal,
      retainResults: retainPages,
      onSuccess: async (renderedPage) => {
        await onPage?.(renderedPage);
        if (retainPages) pages.push(renderedPage);
      },
      onProgress: (progress, batchSummary) => onProgress?.({
        current: progress.index + 1,
        total: count,
        completed: progress.completed,
        failed: progress.failed,
        remaining: progress.remaining,
        canceled: progress.canceled,
        summary: batchSummary
      })
    });

    return {
      pages,
      totalPages: pdfDocument.numPages,
      truncated: pdfDocument.numPages > count,
      summary
    };
  } finally {
    if (typeof pdfDocument?.destroy === 'function') await pdfDocument.destroy();
    else await loadingTask?.destroy?.();
  }
}
