import { nowIso, uid } from '../utils.js';
import { addEvidenceRunId, ensureRegionEvidence } from './run-record.js';
import { finiteConfidence, normalizeComparableText, normalizedBox } from './shared.js';

function canonicalSnapshotAlternative(region) {
  return {
    id: uid('alternative'),
    runId: '',
    candidateId: '',
    text: String(region.text || ''),
    confidence: finiteConfidence(region.confidence),
    source: String(region.source || 'canonical').slice(0, 160),
    type: String(region.type || 'paragraph'),
    bbox: normalizedBox(region.bbox),
    geometryProvenance: region.geometryProvenance || 'unknown',
    similarity: 1,
    matchScore: 1,
    status: 'superseded',
    createdAt: nowIso(),
    resolvedAt: nowIso()
  };
}

export function acceptAlternative(region, alternativeId) {
  ensureRegionEvidence(region);
  const alternative = region.alternatives.find((candidate) => candidate.id === alternativeId && candidate.status === 'open');
  if (!alternative) return false;
  const previousText = normalizeComparableText(region.text);
  if (previousText && previousText !== normalizeComparableText(alternative.text)) region.alternatives.push(canonicalSnapshotAlternative(region));
  alternative.status = 'accepted';
  alternative.resolvedAt = nowIso();
  region.text = alternative.text;
  region.rawText = alternative.text;
  region.confidence = finiteConfidence(alternative.confidence);
  region.source = alternative.source || region.source;
  region.verified = false;
  addEvidenceRunId(region, alternative.runId);
  return true;
}

export function dismissAlternative(region, alternativeId) {
  ensureRegionEvidence(region);
  const alternative = region.alternatives.find((candidate) => candidate.id === alternativeId && candidate.status === 'open');
  if (!alternative) return false;
  alternative.status = 'dismissed';
  alternative.resolvedAt = nowIso();
  return true;
}
