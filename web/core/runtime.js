const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
const PDF_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.min.mjs';
const PDF_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.2.108/build/pdf.worker.min.mjs';
const loading = new Map();

export function memoizeRetryable(key, factory) {
  if (loading.has(key)) return loading.get(key);
  const promise = Promise.resolve()
    .then(factory)
    .catch((error) => {
      loading.delete(key);
      throw error;
    });
  loading.set(key, promise);
  return promise;
}

function loadScript(url, globalName) {
  if (globalThis[globalName]) return Promise.resolve(globalThis[globalName]);
  return memoizeRetryable(url, () => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      if (globalThis[globalName]) resolve(globalThis[globalName]);
      else {
        script.remove();
        reject(new Error(`${globalName} did not initialize.`));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error(`Unable to load runtime dependency: ${url}`));
    };
    document.head.append(script);
  }));
}

export function loadTesseract() {
  return loadScript(TESSERACT_URL, 'Tesseract');
}

export function loadPdfJs() {
  return memoizeRetryable(PDF_URL, async () => {
    const pdfjs = await import(PDF_URL);
    pdfjs.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
    return pdfjs;
  });
}

export const runtimeVersions = { tesseract: '7.0.0', pdfjs: '6.2.108' };
export const runtimeMetadata = Object.freeze({
  tesseract: Object.freeze({ name: 'tesseract.js', version: '7.0.0', source: TESSERACT_URL, integrity: '' }),
  pdfjs: Object.freeze({ name: 'pdfjs-dist', version: '6.2.108', source: PDF_URL, integrity: '' })
});
