import { normalizeQuarterTurn } from '../preprocess.js';
import { uid } from '../utils.js';
import {
  MAX_CANONICAL_REVISIONS_PER_PAGE, MAX_OCR_RUNS_PER_PAGE, MAX_PAGES, MAX_REGIONS_PER_PAGE, SCHEMA_VERSION
} from './constants.js';
import { createPage, createProject } from './factories.js';
import { normalizeOcrRun, normalizeRawOcr } from './ocr-run.js';
import {
  finiteNumber, isRecord, normalizeImageDataUrl, normalizeSettings, safeId, textValue,
  uniqueId
} from './primitives.js';
import { createRegion } from './region.js';
import { validateBridgeHistory } from '../capture-bridge.js';

function migrateLegacyRawOcr(page) {
  if (!page.rawOcr || page.ocrRuns.length) return;
  const runIds = new Set();
  const run = normalizeOcrRun({
    id: page.rawOcr.runId || uid('ocr-run'),
    engine: page.rawOcr.engine,
    engineVersion: page.rawOcr.engineVersion,
    origin: 'imported',
    languages: page.rawOcr.languages,
    completedAt: page.rawOcr.completedAt,
    imageWidth: page.image.processedWidth || page.image.width,
    imageHeight: page.image.processedHeight || page.image.height,
    text: page.rawOcr.text,
    // Legacy files retained raw text, not original candidate readings/geometry.
    regions: [],
    raw: page.rawOcr.raw
  }, runIds);
  if (!run) return;
  page.ocrRuns.push(run);
  page.rawOcr.runId = run.id;
}

function normalizeCanonicalRevision(value, seenRevisionIds) {
  if (!isRecord(value)) return null;
  const regions = Array.isArray(value.regions) ? value.regions.slice(0, MAX_REGIONS_PER_PAGE) : [];
  const seenRegionIds = new Set();
  return {
    id: uniqueId(value.id, 'revision', seenRevisionIds),
    createdAt: textValue(value.createdAt),
    reason: textValue(value.reason, 'canonical-replacement').slice(0, 120) || 'canonical-replacement',
    runId: textValue(value.runId).slice(0, 160),
    regions: regions.map((region, index) => {
      const source = isRecord(region) ? region : {};
      const normalized = createRegion({ ...source, order: source.order ?? index + 1 });
      normalized.id = uniqueId(source.id, 'region', seenRegionIds);
      return normalized;
    })
  };
}

export function normalizeProject(candidate) {
  if (!isRecord(candidate)) throw new Error('The project file is not valid JSON project data.');
  if (Object.hasOwn(candidate, 'record_type') || Object.hasOwn(candidate, 'contract_version')) {
    throw new Error('Capture Router records belong in Capture Router review, not source/project import.');
  }
  if (Array.isArray(candidate.pages) && candidate.pages.length > MAX_PAGES) {
    throw new Error(`A Folio project cannot contain more than ${MAX_PAGES.toLocaleString()} pages.`);
  }

  const normalized = createProject(textValue(candidate.title, 'Imported transcription') || 'Imported transcription');
  normalized.id = safeId(candidate.id, 'project');
  normalized.createdAt = textValue(candidate.createdAt, normalized.createdAt);
  normalized.updatedAt = textValue(candidate.updatedAt, normalized.updatedAt);
  const metadata = isRecord(candidate.metadata) ? candidate.metadata : {};
  normalized.metadata = {
    description: textValue(metadata.description),
    author: textValue(metadata.author),
    publicationYear: textValue(metadata.publicationYear),
    languageNotes: textValue(metadata.languageNotes)
  };
  normalized.settings = normalizeSettings(candidate.settings);
  if (Object.hasOwn(candidate, 'captureBridge')) normalized.captureBridge = validateBridgeHistory(candidate.captureBridge);

  const pageIds = new Set();
  normalized.pages = Array.isArray(candidate.pages)
    ? candidate.pages.map((rawPage, index) => {
        const sourcePage = isRecord(rawPage) ? rawPage : {};
        if (Array.isArray(sourcePage.regions) && sourcePage.regions.length > MAX_REGIONS_PER_PAGE) {
          throw new Error(`Page ${index + 1} contains more than ${MAX_REGIONS_PER_PAGE.toLocaleString()} regions.`);
        }
        if (Array.isArray(sourcePage.ocrRuns) && sourcePage.ocrRuns.length > MAX_OCR_RUNS_PER_PAGE) {
          throw new Error(`Page ${index + 1} contains more than ${MAX_OCR_RUNS_PER_PAGE} OCR evidence runs.`);
        }
        if (Array.isArray(sourcePage.canonicalRevisions) && sourcePage.canonicalRevisions.length > MAX_CANONICAL_REVISIONS_PER_PAGE) {
          throw new Error(`Page ${index + 1} contains more than ${MAX_CANONICAL_REVISIONS_PER_PAGE} canonical revisions.`);
        }
        const image = isRecord(sourcePage.image) ? sourcePage.image : {};
        const lastRun = Array.isArray(sourcePage.ocrRuns) ? sourcePage.ocrRuns.at(-1) : null;
        const page = createPage({
          label: textValue(sourcePage.label, `Page ${index + 1}`) || `Page ${index + 1}`,
          imageDataUrl: image.originalDataUrl || sourcePage.imageDataUrl || '',
          width: image.width || 1,
          height: image.height || 1,
          source: sourcePage.source,
          regions: Array.isArray(sourcePage.regions) ? sourcePage.regions : []
        });
        page.id = uniqueId(sourcePage.id, 'page', pageIds);
        page.createdAt = textValue(sourcePage.createdAt, page.createdAt);
        page.updatedAt = textValue(sourcePage.updatedAt, page.updatedAt);
        page.image.processedDataUrl = normalizeImageDataUrl(image.processedDataUrl);
        page.image.processedWidth = page.image.processedDataUrl ? finiteNumber(image.processedWidth, 0, 0, 100000) : 0;
        page.image.processedHeight = page.image.processedDataUrl ? finiteNumber(image.processedHeight, 0, 0, 100000) : 0;
        page.image.processedRotation = page.image.processedDataUrl
          ? normalizeQuarterTurn(image.processedRotation ?? lastRun?.preprocessing?.rotation ?? normalized.settings.preprocessing.rotation)
          : 0;
        page.rawOcr = normalizeRawOcr(sourcePage.rawOcr);
        const seenRunIds = new Set();
        page.ocrRuns = Array.isArray(sourcePage.ocrRuns)
          ? sourcePage.ocrRuns.slice(0, MAX_OCR_RUNS_PER_PAGE).map((run) => normalizeOcrRun(run, seenRunIds)).filter(Boolean)
          : [];
        const seenRevisionIds = new Set();
        page.canonicalRevisions = Array.isArray(sourcePage.canonicalRevisions)
          ? sourcePage.canonicalRevisions.slice(-MAX_CANONICAL_REVISIONS_PER_PAGE)
            .map((revision) => normalizeCanonicalRevision(revision, seenRevisionIds)).filter(Boolean)
          : [];
        migrateLegacyRawOcr(page);
        page.bhlOcrText = textValue(sourcePage.bhlOcrText);
        page.bhlNames = Array.isArray(sourcePage.bhlNames)
          ? sourcePage.bhlNames.slice(0, 10000).map((entry) => textValue(entry)).filter(Boolean)
          : [];
        page.notes = textValue(sourcePage.notes);
        return page;
      })
    : [];
  normalized.schemaVersion = SCHEMA_VERSION;
  return normalized;
}
