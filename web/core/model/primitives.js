import { clamp, safeHttpUrl, uid } from '../utils.js';
import {
  DEFAULT_SETTINGS, IMAGE_DATA_HEADER_RE, LANGUAGE_RE, MAX_EVIDENCE_RUN_IDS,
  OCR_APPLY_MODES, OCR_ENGINES, SAFE_ID_RE
} from './constants.js';

export function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function textValue(value, fallback = '') {
  if (value == null) return fallback;
  return String(value);
}

export function finiteNumber(value, fallback, minimum = -Infinity, maximum = Infinity) {
  if (value == null || typeof value === 'boolean') return fallback;
  if (typeof value === 'string' && !value.trim()) return fallback;
  if (!['number', 'string'].includes(typeof value)) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? clamp(number, minimum, maximum) : fallback;
}

export function booleanValue(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

export function safeId(value, prefix) {
  const candidate = textValue(value).trim();
  return SAFE_ID_RE.test(candidate) ? candidate : uid(prefix);
}

export function uniqueId(value, prefix, seen) {
  let candidate = safeId(value, prefix);
  while (seen.has(candidate)) candidate = uid(prefix);
  seen.add(candidate);
  return candidate;
}

export function cloneValue(value, fallback = null) {
  try { return value == null ? fallback : structuredClone(value); } catch { return fallback; }
}

export function normalizeBbox(value) {
  const bbox = isRecord(value) ? value : {};
  return {
    x: finiteNumber(bbox.x, 0, 0, 10000000),
    y: finiteNumber(bbox.y, 0, 0, 10000000),
    w: finiteNumber(bbox.w, 0, 0, 10000000),
    h: finiteNumber(bbox.h, 0, 0, 10000000)
  };
}

export function normalizeImageDataUrl(value) {
  if (typeof value !== 'string') return '';
  const comma = value.indexOf(',');
  if (comma <= 0 || !IMAGE_DATA_HEADER_RE.test(value.slice(0, comma))) return '';
  const payload = value.slice(comma + 1);
  if (!payload || /[^A-Za-z0-9+/=\r\n]/.test(payload)) return '';
  return value;
}

export function normalizeLanguageList(value, fallback = DEFAULT_SETTINGS.languages) {
  const input = Array.isArray(value) ? value : typeof value === 'string' ? value.split('+') : [];
  const languages = [];
  const seen = new Set();
  for (const entry of input) {
    const language = textValue(entry).trim();
    if (!LANGUAGE_RE.test(language) || seen.has(language)) continue;
    seen.add(language);
    languages.push(language);
    if (languages.length === 8) break;
  }
  return languages.length ? languages : [...fallback];
}

function normalizeOcrEngineList(value, legacy) {
  const source = Array.isArray(value) ? value : [legacy];
  const result = []; const seen = new Set();
  for (const entry of source) {
    const engine = textValue(entry).trim();
    if (!OCR_ENGINES.has(engine) || seen.has(engine)) continue;
    seen.add(engine); result.push(engine); if (result.length >= 4) break;
  }
  return result.length ? result : [...DEFAULT_SETTINGS.ocrEngines];
}

function normalizeOcrCalibration(value) {
  if (!isRecord(value)) return {};
  const result = {};
  for (const [engine, profile] of Object.entries(value)) {
    if (!OCR_ENGINES.has(engine) || !isRecord(profile)) continue;
    result[engine] = {
      scale: finiteNumber(profile.scale, 1, 0.1, 3),
      offset: finiteNumber(profile.offset, 0, -100, 100),
      minimum: finiteNumber(profile.minimum, 0, 0, 100),
      maximum: finiteNumber(profile.maximum, 100, 0, 100)
    };
  }
  return result;
}

export function normalizeSettings(value) {
  const settings = isRecord(value) ? value : {};
  const preprocessing = isRecord(settings.preprocessing) ? settings.preprocessing : {};
  const psm = textValue(settings.pageSegmentationMode, DEFAULT_SETTINGS.pageSegmentationMode);
  const legacyEngine = OCR_ENGINES.has(settings.ocrEngine) ? settings.ocrEngine : DEFAULT_SETTINGS.ocrEngine;
  const ocrEngines = normalizeOcrEngineList(settings.ocrEngines, legacyEngine);
  const normalizedRotation = ((Math.round(finiteNumber(preprocessing.rotation, 0) / 90) * 90) % 360 + 360) % 360;
  return {
    ocrEngine: ocrEngines[0],
    ocrEngines,
    ocrCalibration: normalizeOcrCalibration(settings.ocrCalibration),
    ocrApplyMode: OCR_APPLY_MODES.has(settings.ocrApplyMode) ? settings.ocrApplyMode : DEFAULT_SETTINGS.ocrApplyMode,
    languages: normalizeLanguageList(settings.languages),
    pageSegmentationMode: /^(?:[0-9]|1[0-3])$/.test(psm) ? psm : DEFAULT_SETTINGS.pageSegmentationMode,
    confidenceThreshold: finiteNumber(settings.confidenceThreshold, DEFAULT_SETTINGS.confidenceThreshold, 1, 99),
    preserveLineBreaks: booleanValue(settings.preserveLineBreaks, DEFAULT_SETTINGS.preserveLineBreaks),
    includeProvenance: booleanValue(settings.includeProvenance, DEFAULT_SETTINGS.includeProvenance),
    includePageBreaks: booleanValue(settings.includePageBreaks, DEFAULT_SETTINGS.includePageBreaks),
    includePageLabels: booleanValue(settings.includePageLabels, DEFAULT_SETTINGS.includePageLabels),
    includeRunningText: booleanValue(settings.includeRunningText, DEFAULT_SETTINGS.includeRunningText),
    includeConfidence: booleanValue(settings.includeConfidence, false),
    preprocessing: {
      grayscale: booleanValue(preprocessing.grayscale, DEFAULT_SETTINGS.preprocessing.grayscale),
      contrast: finiteNumber(preprocessing.contrast, DEFAULT_SETTINGS.preprocessing.contrast, 0.25, 2),
      brightness: finiteNumber(preprocessing.brightness, DEFAULT_SETTINGS.preprocessing.brightness, 0.25, 3),
      thresholdEnabled: booleanValue(preprocessing.thresholdEnabled, DEFAULT_SETTINGS.preprocessing.thresholdEnabled),
      threshold: finiteNumber(preprocessing.threshold, DEFAULT_SETTINGS.preprocessing.threshold, 0, 255),
      invert: booleanValue(preprocessing.invert, DEFAULT_SETTINGS.preprocessing.invert),
      rotation: normalizedRotation
    }
  };
}

export function normalizeSource(value) {
  const source = isRecord(value) ? value : {};
  return {
    kind: textValue(source.kind, 'image').trim() || 'image',
    fileName: textValue(source.fileName),
    importIdentity: textValue(source.importIdentity).slice(0, 320),
    originalUrl: safeHttpUrl(source.originalUrl),
    pageNumber: finiteNumber(source.pageNumber, 0, 0, 100000),
    totalPages: finiteNumber(source.totalPages, 0, 0, 100000),
    bhlPageId: /^\d+$/.test(textValue(source.bhlPageId)) ? textValue(source.bhlPageId) : '',
    bhlItemId: /^\d+$/.test(textValue(source.bhlItemId)) ? textValue(source.bhlItemId) : '',
    title: textValue(source.title),
    author: textValue(source.author),
    publicationYear: textValue(source.publicationYear),
    rights: textValue(source.rights),
    copyrightStatus: textValue(source.copyrightStatus),
    holdingInstitution: textValue(source.holdingInstitution)
  };
}

export function normalizeEvidenceRunIds(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  const seen = new Set();
  for (const entry of value) {
    const runId = textValue(entry).trim();
    if (!SAFE_ID_RE.test(runId) || seen.has(runId)) continue;
    seen.add(runId);
    result.push(runId);
    if (result.length >= MAX_EVIDENCE_RUN_IDS) break;
  }
  return result;
}
