import { groupWordsIntoLines, inferRegionsFromLines } from './layout.js';
import { loadTesseract } from './runtime.js';
import { unionBbox } from './utils.js';

function boxFrom(value = {}) {
  return {
    x: Number(value.x ?? value.left ?? value.x0) || 0,
    y: Number(value.y ?? value.top ?? value.y0) || 0,
    w: Number(value.w ?? value.width ?? ((value.x1 || 0) - (value.x0 || 0))) || 0,
    h: Number(value.h ?? value.height ?? ((value.y1 || 0) - (value.y0 || 0))) || 0
  };
}

function averageConfidence(items) {
  const values = items.map((item) => Number(item.confidence ?? item.conf)).filter(Number.isFinite);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function lineFromWords(words = []) {
  const useful = words.filter((word) => String(word.text || '').trim());
  return {
    text: useful.map((word) => String(word.text).trim()).join(' '),
    confidence: averageConfidence(useful),
    bbox: unionBbox(useful.map((word) => boxFrom(word.bbox || word)))
  };
}

function extractTesseractLines(data = {}) {
  const lines = [];
  for (const block of data.blocks || []) {
    for (const paragraph of block.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        const fallback = lineFromWords(line.words || []);
        lines.push({
          text: String(line.text || fallback.text || '').trim(),
          confidence: Number.isFinite(Number(line.confidence)) ? Number(line.confidence) : fallback.confidence,
          bbox: boxFrom(line.bbox || fallback.bbox)
        });
      }
    }
  }
  if (lines.length) return lines;
  if (Array.isArray(data.lines) && data.lines.length) return data.lines.map((line) => {
    const fallback = lineFromWords(line.words || []);
    return {
      text: String(line.text || fallback.text || '').trim(),
      confidence: Number.isFinite(Number(line.confidence)) ? Number(line.confidence) : fallback.confidence,
      bbox: boxFrom(line.bbox || fallback.bbox)
    };
  });
  if (Array.isArray(data.words)) return groupWordsIntoLines(data.words);
  return [];
}

export function normalizeTesseractResult(result, pageWidth, pageHeight) {
  const lines = extractTesseractLines(result?.data || {});
  return {
    text: result?.data?.text || lines.map((line) => line.text).join('\n'),
    regions: inferRegionsFromLines(lines, pageWidth, pageHeight, 'tesseract.js'),
    raw: { confidence: result?.data?.confidence ?? null, orientation: result?.data?.orientation ?? null }
  };
}

export async function createBrowserOcrSession({ languages, psm, onProgress, tesseractLoader = loadTesseract }) {
  const Tesseract = await tesseractLoader();
  const languageString = (languages?.length ? languages : ['eng']).join('+');
  let worker = null;
  try {
    worker = await Tesseract.createWorker(languageString, Tesseract.OEM?.LSTM_ONLY ?? 1, {
      logger: (message) => onProgress?.({
        status: message.status || 'working',
        progress: Math.max(0, Math.min(1, Number(message.progress) || 0))
      })
    });
    await worker.setParameters({
      tessedit_pageseg_mode: String(psm || '3'),
      preserve_interword_spaces: '1'
    });
  } catch (error) {
    await worker?.terminate?.().catch(() => {});
    throw error;
  }

  return {
    engine: 'tesseract.js',
    engineVersion: '7.0.0',
    languages: languageString,
    async recognize(imageDataUrl, pageWidth, pageHeight) {
      if (!worker) throw new Error('The browser OCR session has already been terminated.');
      const result = await worker.recognize(imageDataUrl, {}, {
        text: true,
        blocks: true,
        hocr: false,
        tsv: false,
        pdf: false,
        imageColor: false,
        imageGrey: false,
        imageBinary: false,
        debug: false
      });
      return {
        engine: 'tesseract.js',
        engineVersion: '7.0.0',
        languages: languageString,
        ...normalizeTesseractResult(result, pageWidth, pageHeight)
      };
    },
    async terminate() {
      const activeWorker = worker;
      worker = null;
      await activeWorker?.terminate?.();
    }
  };
}

export async function runNativeOcr({ imageDataUrl, languages, psm, pageWidth, pageHeight, onProgress, signal }) {
  onProgress?.({ status: 'sending image to local Tesseract', progress: 0.1 });
  const response = await fetch('/api/ocr/native', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl, languages, psm }),
    signal
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Native OCR failed (${response.status}).`);
  onProgress?.({ status: 'reconstructing layout', progress: 0.88 });
  const lines = groupWordsIntoLines(payload.words || []);
  return {
    engine: 'native-tesseract',
    engineVersion: payload.version || '',
    languages: (languages || ['eng']).join('+'),
    text: payload.text || lines.map((line) => line.text).join('\n'),
    regions: inferRegionsFromLines(lines, pageWidth, pageHeight, 'native-tesseract'),
    raw: { stderr: payload.stderr || '' }
  };
}

export async function runKrakenOcr({ imageDataUrl, pageWidth, pageHeight, onProgress, signal }) {
  onProgress?.({ status: 'sending image to local Kraken', progress: 0.1 });
  const response = await fetch('/api/ocr/kraken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl }),
    signal
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Kraken OCR failed (${response.status}).`);
  onProgress?.({ status: 'reconstructing Kraken layout', progress: 0.88 });
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  return {
    engine: 'kraken',
    engineVersion: payload.version || '',
    models: payload.modelId ? [payload.modelId] : [],
    text: payload.text || lines.map((line) => line.text).join('\n'),
    regions: inferRegionsFromLines(lines, pageWidth, pageHeight, 'kraken'),
    raw: { modelId: payload.modelId || '' }
  };
}
