import { MAX_OCR_RUN_REGIONS, OCR_RUN_ORIGINS, SAFE_ID_RE } from './constants.js';
import {
  cloneValue, finiteNumber, isRecord, normalizeLanguageList, normalizeSettings,
  textValue, uniqueId
} from './primitives.js';
import { createRegion } from './region.js';
import { normalizeOcrEngineMetadata } from '../ocr-metadata.js';

export function normalizeRawOcr(value) {
  if (!isRecord(value)) return null;
  return {
    engine: textValue(value.engine).slice(0, 120),
    engineVersion: textValue(value.engineVersion).slice(0, 120),
    languages: textValue(value.languages).slice(0, 160),
    text: textValue(value.text),
    raw: cloneValue(value.raw, null),
    completedAt: textValue(value.completedAt),
    runId: SAFE_ID_RE.test(textValue(value.runId).trim()) ? textValue(value.runId).trim() : ''
  };
}

export function normalizeOcrRun(value, seenRunIds) {
  if (!isRecord(value)) return null;
  const runId = uniqueId(value.id, 'ocr-run', seenRunIds);
  const rawRegions = Array.isArray(value.regions) ? value.regions.slice(0, MAX_OCR_RUN_REGIONS) : [];
  const candidateIds = new Set();
  const regions = rawRegions.map((region, index) => {
    const candidate = createRegion({
      ...(isRecord(region) ? region : {}),
      order: isRecord(region) ? region.order ?? index + 1 : index + 1,
      verified: false,
      ignored: false,
      alternatives: [],
      evidenceRunIds: []
    });
    candidate.id = uniqueId(isRecord(region) ? region.id : '', 'candidate', candidateIds);
    return candidate;
  });
  const confidences = regions.map((region) => region.confidence).filter(Number.isFinite);
  const inferredMeanConfidence = confidences.length
    ? confidences.reduce((sum, confidence) => sum + confidence, 0) / confidences.length
    : null;
  // Evidence may deliberately omit unknown historical preparation parameters.
  // Sanitize only reported fields; importing must not invent a new OCR provenance snapshot.
  const reported = isRecord(value.preprocessing) ? value.preprocessing : {};
  const normalizedPreprocessing = normalizeSettings({ preprocessing: reported }).preprocessing;
  const preprocessing = Object.fromEntries(Object.keys(normalizedPreprocessing)
    .filter((key) => Object.hasOwn(reported, key)).map((key) => [key, normalizedPreprocessing[key]]));
  const engineMetadata = normalizeOcrEngineMetadata(value);
  return {
    id: runId,
    engine: textValue(value.engine, 'unknown-ocr').slice(0, 120) || 'unknown-ocr',
    engineVersion: textValue(value.engineVersion).slice(0, 120),
    ...engineMetadata,
    jobIdentity: SAFE_ID_RE.test(textValue(value.jobIdentity).trim()) ? textValue(value.jobIdentity).trim() : '',
    origin: OCR_RUN_ORIGINS.has(value.origin) ? value.origin : 'imported',
    languages: normalizeLanguageList(value.languages, []),
    pageSegmentationMode: /^(?:[0-9]|1[0-3])$/.test(textValue(value.pageSegmentationMode)) ? textValue(value.pageSegmentationMode) : '',
    completedAt: textValue(value.completedAt),
    bboxSpace: 'source',
    imageWidth: finiteNumber(value.imageWidth, 0, 0, 100000),
    imageHeight: finiteNumber(value.imageHeight, 0, 0, 100000),
    preprocessing,
    text: textValue(value.text),
    textFingerprint: /^[a-f0-9]{8,128}$/i.test(textValue(value.textFingerprint)) ? textValue(value.textFingerprint) : '',
    meanConfidence: finiteNumber(value.meanConfidence, inferredMeanConfidence, 0, 100),
    regions,
    raw: cloneValue(value.raw, null)
  };
}
