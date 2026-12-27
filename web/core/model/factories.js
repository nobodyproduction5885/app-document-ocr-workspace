import { nowIso, uid } from '../utils.js';
import { DEFAULT_SETTINGS, MAX_REGIONS_PER_PAGE, SCHEMA_VERSION } from './constants.js';
import {
  finiteNumber, isRecord, normalizeImageDataUrl, normalizeSource, textValue, uniqueId
} from './primitives.js';
import { createRegion } from './region.js';

export function createProject(title = 'Untitled transcription') {
  const timestamp = nowIso();
  return {
    schemaVersion: SCHEMA_VERSION,
    id: uid('project'),
    title: textValue(title, 'Untitled transcription') || 'Untitled transcription',
    createdAt: timestamp,
    updatedAt: timestamp,
    settings: structuredClone(DEFAULT_SETTINGS),
    pages: [],
    metadata: { description: '', author: '', publicationYear: '', languageNotes: '' }
  };
}

export function createPage({ label, imageDataUrl, width, height, source = {}, regions = [] } = {}) {
  const timestamp = nowIso();
  const regionInputs = Array.isArray(regions) ? regions.slice(0, MAX_REGIONS_PER_PAGE) : [];
  const seenRegionIds = new Set();
  const normalizedRegions = regionInputs.map((region, index) => {
    const normalized = createRegion({ ...(isRecord(region) ? region : {}), order: isRecord(region) ? region.order ?? index + 1 : index + 1 });
    normalized.id = uniqueId(isRecord(region) ? region.id : '', 'region', seenRegionIds);
    return normalized;
  });
  return {
    id: uid('page'),
    label: textValue(label, 'Page') || 'Page',
    createdAt: timestamp,
    updatedAt: timestamp,
    source: normalizeSource(source),
    image: {
      originalDataUrl: normalizeImageDataUrl(imageDataUrl),
      processedDataUrl: '',
      processedWidth: 0,
      processedHeight: 0,
      processedRotation: 0,
      width: finiteNumber(width, 1, 1, 100000),
      height: finiteNumber(height, 1, 1, 100000)
    },
    regions: normalizedRegions,
    canonicalRevisions: [],
    ocrRuns: [],
    rawOcr: null,
    bhlOcrText: '',
    bhlNames: [],
    notes: ''
  };
}

export function pageAverageConfidence(page) {
  const values = page.regions.map((region) => region.confidence).filter(Number.isFinite);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}
