import { nowIso, uid } from '../utils.js';
import { MAX_EVIDENCE_RUN_IDS, MAX_OCR_RUNS_PER_PAGE, OCR_RUN_ORIGINS, SAFE_ID_RE } from '../model/constants.js';
import { createRegion } from '../model/region.js';
import { cloneValue, finiteNumber, normalizeLanguageList, textValue, uniqueId } from '../model/primitives.js';
import { normalizeOcrEngineMetadata } from '../ocr-metadata.js';
import {
  finiteConfidence, normalizedBox, normalizedLanguages, textFingerprint
} from './shared.js';

export function ensureRegionEvidence(region) {
  if (!region || typeof region !== 'object') throw new Error('A canonical region is required.');
  if (!Array.isArray(region.evidenceRunIds)) region.evidenceRunIds = [];
  if (!Array.isArray(region.alternatives)) region.alternatives = [];
  return region;
}

export function addEvidenceRunId(region, runId) {
  ensureRegionEvidence(region);
  const id = textValue(runId).trim();
  if (id && !region.evidenceRunIds.includes(id) && region.evidenceRunIds.length < MAX_EVIDENCE_RUN_IDS) region.evidenceRunIds.push(id);
  return region;
}

export function createOcrRun(input = {}, context = {}) {
  const seenCandidateIds = new Set();
  const regions = (Array.isArray(input?.regions) ? input.regions : []).map((candidate, index) => {
    const region = createRegion({ ...(candidate || {}), order: candidate?.order ?? index + 1, verified: false, ignored: false, alternatives: [], evidenceRunIds: [] });
    region.id = uniqueId(candidate?.id, 'candidate', seenCandidateIds);
    return region;
  });
  const text = textValue(input?.text, regions.map((region) => region.text).join('\n'));
  const confidences = regions.map((region) => region.confidence).filter(Number.isFinite);
  const inferredMeanConfidence = confidences.length
    ? confidences.reduce((sum, confidence) => sum + confidence, 0) / confidences.length
    : null;
  const explicitMeanConfidence = finiteConfidence(context?.meanConfidence ?? input?.meanConfidence);
  const languageInput = context?.languages ?? input?.languages;
  const psm = textValue(context?.pageSegmentationMode ?? input?.pageSegmentationMode ?? context?.psm ?? input?.psm);
  const engineMetadata = normalizeOcrEngineMetadata(input, context);
  const jobIdentityValue = textValue(context?.jobIdentity ?? input?.jobIdentity).trim();
  const jobIdentity = SAFE_ID_RE.test(jobIdentityValue) ? jobIdentityValue : '';
  return {
    id: uid('ocr-run'),
    engine: textValue(context?.engine ?? input?.engine, 'unknown-ocr').slice(0, 120) || 'unknown-ocr',
    engineVersion: textValue(context?.engineVersion ?? input?.engineVersion).slice(0, 120),
    ...engineMetadata,
    jobIdentity,
    origin: OCR_RUN_ORIGINS.has(context?.origin ?? input?.origin) ? (context?.origin ?? input?.origin) : 'local',
    languages: normalizeLanguageList(languageInput, normalizedLanguages(languageInput)),
    pageSegmentationMode: /^(?:[0-9]|1[0-3])$/.test(psm) ? psm : '',
    completedAt: textValue(context?.completedAt ?? input?.completedAt, nowIso()) || nowIso(),
    bboxSpace: 'source',
    imageWidth: finiteNumber(context?.imageWidth ?? input?.imageWidth, 0, 0, 100000),
    imageHeight: finiteNumber(context?.imageHeight ?? input?.imageHeight, 0, 0, 100000),
    preprocessing: cloneValue(context?.preprocessing ?? input?.preprocessing, {}),
    text,
    textFingerprint: textFingerprint(text),
    meanConfidence: explicitMeanConfidence ?? inferredMeanConfidence,
    regions,
    raw: cloneValue(context?.raw ?? input?.raw, null)
  };
}

export function latestRawOcrSummary(run) {
  return {
    engine: textValue(run?.engine).slice(0, 120),
    engineVersion: textValue(run?.engineVersion).slice(0, 120),
    languages: Array.isArray(run?.languages) ? run.languages.join('+') : textValue(run?.languages).slice(0, 160),
    text: textValue(run?.text),
    raw: cloneValue(run?.raw, null),
    completedAt: textValue(run?.completedAt),
    runId: textValue(run?.id)
  };
}

function candidateEvidenceSignature(region) {
  return {
    order: Number(region?.order) || 0,
    type: textValue(region?.type),
    text: textValue(region?.text),
    rawText: textValue(region?.rawText),
    confidence: finiteConfidence(region?.confidence),
    language: textValue(region?.language),
    source: textValue(region?.source),
    bbox: normalizedBox(region?.bbox),
    geometryProvenance: region?.geometryProvenance || 'unknown',
    style: cloneValue(region?.style, {})
  };
}

function runEvidenceSignature(run) {
  return JSON.stringify((Array.isArray(run?.regions) ? run.regions : []).map(candidateEvidenceSignature));
}

function sameRunIdentity(entry, run) {
  return entry?.engine === run?.engine
    && entry?.engineVersion === run?.engineVersion
    && entry?.engineId === run?.engineId
    && entry?.engineFamily === run?.engineFamily
    && entry?.execution === run?.execution
    && JSON.stringify(entry?.models || []) === JSON.stringify(run?.models || [])
    && JSON.stringify(entry?.runtime || {}) === JSON.stringify(run?.runtime || {})
    && JSON.stringify(entry?.capabilities || {}) === JSON.stringify(run?.capabilities || {})
    && entry?.jobIdentity === run?.jobIdentity
    && entry?.origin === run?.origin
    && entry?.textFingerprint === run?.textFingerprint
    && textValue(entry?.text) === textValue(run?.text)
    && entry?.pageSegmentationMode === run?.pageSegmentationMode
    && Number(entry?.imageWidth || 0) === Number(run?.imageWidth || 0)
    && Number(entry?.imageHeight || 0) === Number(run?.imageHeight || 0)
    && JSON.stringify(entry?.languages || []) === JSON.stringify(run?.languages || [])
    && JSON.stringify(entry?.preprocessing || {}) === JSON.stringify(run?.preprocessing || {})
    && runEvidenceSignature(entry) === runEvidenceSignature(run);
}

export function findRecordedOcrRun(page, run) {
  if (!page || !run || !Array.isArray(page.ocrRuns)) return null;
  return page.ocrRuns.find((entry) => sameRunIdentity(entry, run)) || null;
}

function sameCanonicalRegion(actual, expected) {
  return actual?.order === expected?.order
    && actual?.type === expected?.type
    && actual?.text === expected?.text
    && actual?.rawText === expected?.rawText
    && actual?.confidence === expected?.confidence
    && actual?.language === expected?.language
    && actual?.verified === expected?.verified
    && actual?.ignored === expected?.ignored
    && actual?.source === expected?.source
    && actual?.geometryProvenance === expected?.geometryProvenance
    && JSON.stringify(actual?.bbox || {}) === JSON.stringify(expected?.bbox || {})
    && JSON.stringify(actual?.style || {}) === JSON.stringify(expected?.style || {})
    && JSON.stringify(actual?.evidenceRunIds || []) === JSON.stringify(expected?.evidenceRunIds || [])
    && JSON.stringify(actual?.alternatives || []) === JSON.stringify(expected?.alternatives || []);
}

function canonicalAlreadyMatchesRun(page, run) {
  const canonical = Array.isArray(page?.regions) ? page.regions.toSorted((a, b) => a.order - b.order) : [];
  const expected = (run?.regions || [])
    .map((candidate) => candidateToCanonical(candidate, run))
    .toSorted((a, b) => a.order - b.order);
  return canonical.length === expected.length
    && canonical.every((region, index) => sameCanonicalRegion(region, expected[index]));
}

export function addRun(page, run) {
  if (!page || typeof page !== 'object') throw new Error('A page is required to record OCR evidence.');
  if (!run || typeof run !== 'object' || !textValue(run.id)) throw new Error('A complete OCR run is required.');
  if (!Array.isArray(page.ocrRuns)) page.ocrRuns = [];
  const existing = page.ocrRuns.find((entry) => entry?.id === run.id);
  if (existing) return existing;
  const recorded = findRecordedOcrRun(page, run);
  if (recorded) return recorded;
  if (page.ocrRuns.length >= MAX_OCR_RUNS_PER_PAGE) throw new Error(`A page cannot retain more than ${MAX_OCR_RUNS_PER_PAGE} OCR evidence runs.`);
  const snapshot = structuredClone(run);
  page.ocrRuns.push(snapshot);
  return snapshot;
}

export function findEquivalentOcrRun(page, run) {
  const recorded = findRecordedOcrRun(page, run);
  return recorded && canonicalAlreadyMatchesRun(page, recorded) ? recorded : null;
}

export function candidateToCanonical(candidate, run) {
  return createRegion({
    ...(candidate || {}),
    id: uid('region'),
    rawText: textValue(candidate?.text),
    source: textValue(candidate?.source, run?.engine || 'ocr-evidence'),
    verified: false,
    ignored: false,
    alternatives: [],
    evidenceRunIds: [textValue(run?.id)]
  });
}

export function addAlternative(region, candidate, run, pair = {}) {
  ensureRegionEvidence(region);
  const runId = textValue(run?.id);
  const candidateId = textValue(candidate?.id);
  const duplicate = region.alternatives.some((entry) => entry?.runId === runId && entry?.candidateId === candidateId);
  if (duplicate || region.alternatives.length >= 100) return false;
  region.alternatives.push({
    id: uid('alternative'),
    runId,
    candidateId,
    text: textValue(candidate?.text),
    confidence: finiteConfidence(candidate?.confidence),
    source: textValue(candidate?.source, run?.engine || 'ocr-evidence').slice(0, 160),
    type: textValue(candidate?.type, region.type || 'paragraph'),
    bbox: normalizedBox(candidate?.bbox),
    geometryProvenance: candidate?.geometryProvenance || 'unknown',
    similarity: finiteNumber(pair.similarity, 0, 0, 1),
    matchScore: finiteNumber(pair.score, 0, 0, 1),
    status: 'open',
    createdAt: nowIso(),
    resolvedAt: ''
  });
  return true;
}
