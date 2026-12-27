import {
  ALIGNMENTS, ALTERNATIVE_STATUSES, GEOMETRY_PROVENANCE, LANGUAGE_RE, MAX_ALTERNATIVES_PER_REGION,
  REGION_TYPE_VALUES, SAFE_ID_RE
} from './constants.js';
import {
  finiteNumber, isRecord, normalizeBbox, normalizeEvidenceRunIds, safeId, textValue
} from './primitives.js';

function normalizeAlternative(value) {
  const source = typeof value === 'string' ? { text: value } : isRecord(value) ? value : null;
  if (!source) return null;
  const type = REGION_TYPE_VALUES.has(source.type) ? source.type : 'paragraph';
  return {
    id: safeId(source.id, 'alternative'),
    runId: SAFE_ID_RE.test(textValue(source.runId).trim()) ? textValue(source.runId).trim() : '',
    ...(Object.hasOwn(source, 'derivedFromId') ? { derivedFromId: SAFE_ID_RE.test(textValue(source.derivedFromId)) ? source.derivedFromId : '' } : {}),
    candidateId: SAFE_ID_RE.test(textValue(source.candidateId).trim()) ? textValue(source.candidateId).trim() : '',
    text: textValue(source.text),
    confidence: finiteNumber(source.confidence, null, 0, 100),
    source: textValue(source.source).slice(0, 160),
    type,
    bbox: normalizeBbox(source.bbox),
    geometryProvenance: GEOMETRY_PROVENANCE.has(source.geometryProvenance) ? source.geometryProvenance : 'unknown',
    similarity: finiteNumber(source.similarity, 0, 0, 1),
    matchScore: finiteNumber(source.matchScore, 0, 0, 1),
    status: ALTERNATIVE_STATUSES.has(source.status) ? source.status : 'open',
    createdAt: textValue(source.createdAt),
    resolvedAt: textValue(source.resolvedAt)
  };
}

export function createRegion(input = {}) {
  const source = isRecord(input) ? input : {};
  const style = isRecord(source.style) ? source.style : {};
  return {
    id: safeId(source.id, 'region'),
    order: Math.max(1, Math.trunc(finiteNumber(source.order, 1, 1, 1000000))),
    type: REGION_TYPE_VALUES.has(source.type) ? source.type : 'paragraph',
    text: textValue(source.text),
    rawText: textValue(source.rawText, textValue(source.text)),
    bbox: normalizeBbox(source.bbox),
    geometryProvenance: GEOMETRY_PROVENANCE.has(source.geometryProvenance) ? source.geometryProvenance : 'unknown',
    confidence: finiteNumber(source.confidence, null, 0, 100),
    language: LANGUAGE_RE.test(textValue(source.language)) ? textValue(source.language) : textValue(source.language).slice(0, 80),
    verified: Boolean(source.verified),
    ignored: Boolean(source.ignored),
    source: textValue(source.source, 'local-ocr').slice(0, 160) || 'local-ocr',
    style: {
      relativeScale: finiteNumber(style.relativeScale, 1, 0.1, 20),
      alignment: ALIGNMENTS.has(style.alignment) ? style.alignment : 'left',
      allCaps: Boolean(style.allCaps),
      italic: Boolean(style.italic),
      bold: Boolean(style.bold)
    },
    evidenceRunIds: normalizeEvidenceRunIds(source.evidenceRunIds),
    alternatives: Array.isArray(source.alternatives)
      ? source.alternatives.slice(0, MAX_ALTERNATIVES_PER_REGION).map(normalizeAlternative).filter((entry) => entry != null)
      : []
  };
}
