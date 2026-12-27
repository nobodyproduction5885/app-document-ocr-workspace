import { CONTRACT_VERSION, equal, identifier, record, requireBridge, snapshot, stableJson, timestamp, validateRequest, validateResult } from './capture-contract.js';

export const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
export const emptyBridgeHistory = () => ({ version: 1, entries: [] });

export function validateBridgeHistory(input = emptyBridgeHistory()) {
  const history = snapshot(input, MAX_HISTORY_BYTES);
  record(history, 'version entries'); requireBridge(history.version === 1 && Array.isArray(history.entries) && history.entries.length <= 32, 'saved history');
  const requests = new Map(), results = new Set();
  for (const entry of history.entries) {
    record(entry, 'request results reviews'); const request = validateRequest(entry.request);
    requireBridge(!requests.has(request.request_id), 'saved request identity');
    if (request.parent_request_id) {
      const parent = requests.get(request.parent_request_id);
      requireBridge(parent && parent.correlation_id === request.correlation_id, 'saved parent lineage');
    }
    requests.set(request.request_id, request);
    requireBridge(Array.isArray(entry.results) && entry.results.length <= 4 && Array.isArray(entry.reviews) && entry.reviews.length <= 8192, 'saved result/review limit');
    for (const result of entry.results) {
      validateResult(result, request); requireBridge(!results.has(result.result_id), 'saved result identity'); results.add(result.result_id);
    }
    for (const review of entry.reviews) {
      record(review, 'result_id interpretation_id field state created_at'); timestamp(review.created_at);
      requireBridge(['meaning_review', 'routing_review'].includes(review.field) && ['pending', 'approved', 'rejected'].includes(review.state), 'local review');
      requireBridge(entry.results.some((result) => result.result_id === review.result_id && result.interpretations.some((item) => item.interpretation_id === review.interpretation_id)), 'local review reference');
    }
  }
  return history;
}

async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function sourceHash(page) {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|bmp|tiff?|svg\+xml));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(page.image?.originalDataUrl || '');
  requireBridge(match, 'original image');
  let bytes;
  try { bytes = Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0)); }
  catch { throw new Error('Invalid capture-evidence-v0 source image encoding.'); }
  return { mediaType: match[1].toLowerCase(), digest: await sha256(bytes) };
}

export async function exportEvidenceRequest(project, selection, {
  groups = [], logicalNoteId = '', parentRequestId = null,
  requestId = crypto.randomUUID(), correlationId = crypto.randomUUID(), createdAt = new Date().toISOString(),
  loadPage = async (id) => project.pages.find((page) => page.id === id)
} = {}) {
  requireBridge(Array.isArray(selection) && selection.length > 0 && selection.length <= 1024, 'selected regions');
  const history = validateBridgeHistory(project.captureBridge);
  const parent = parentRequestId ? history.entries.find((entry) => entry.request.request_id === parentRequestId)?.request : null;
  requireBridge(!parentRequestId || parent, 'saved parent');
  const selected = new Map(), ids = new Set();
  for (const item of selection) {
    record(item, 'pageId regionId'); identifier(item.pageId); identifier(item.regionId);
    requireBridge(!ids.has(item.regionId), 'selected fragment identity'); ids.add(item.regionId);
    if (!selected.has(item.pageId)) selected.set(item.pageId, []);
    selected.get(item.pageId).push(item.regionId);
  }
  requireBridge(selected.size <= 64, 'selected page limit');
  const sources = [], evidence = [];
  // Read/hash one full page at a time. Only neutral records survive each iteration.
  for (const [pageId, regionIds] of selected) {
    const ordinal = project.pages.findIndex((page) => page.id === pageId) + 1;
    requireBridge(ordinal > 0, 'selected page');
    const page = await loadPage(pageId);
    requireBridge(page && page.id === pageId && !page._unloaded, 'loaded page identity');
    const original = await sourceHash(page);
    const byId = new Map(page.regions.map((region) => [region.id, region]));
    requireBridge(byId.size === page.regions.length, 'canonical region identity');
    // Folio v2 has no current revision ID for ordinary text edits. This Folio-owned
    // checkpoint identifies the exact current canonical snapshot, not a historical replacement.
    const revision = 'folio-checkpoint-' + await sha256(new TextEncoder().encode(stableJson({
      page_id: page.id, source_sha256: original.digest, width: page.image.width, height: page.image.height,
      regions: page.regions, canonical_revision_ids: (page.canonicalRevisions || []).map((item) => item.id)
    })));
    sources.push({ source_id: page.id, authority: 'folio-ocr-workspace', media_type: original.mediaType,
      coordinate_basis: { units: 'source_pixel', width: page.image.width, height: page.image.height, page_id: page.id, page_ordinal: ordinal },
      revision, content_hash: { algorithm: 'sha256', digest: original.digest } });
    for (const regionId of regionIds) {
      const region = byId.get(regionId);
      requireBridge(region && region.verified === true && region.ignored === false, 'selected reviewed region');
      const fragment = { fragment_id: region.id, source_id: page.id, authority: 'folio-ocr-workspace', kind: 'text_region',
        review_state: { text_review: region.verified ? 'verified' : 'unverified' }, revision,
        provenance: { evidence_run_ids: structuredClone(region.evidenceRunIds) }, text: region.text, raw_text: region.rawText,
        region_type: region.type, order: region.order,
        spatial_locator: { page_id: page.id, bbox: structuredClone(region.bbox), width: page.image.width, height: page.image.height,
          units: 'source_pixel', geometry_provenance: region.geometryProvenance } };
      if (region.language) fragment.language = region.language;
      if (region.confidence !== null) { requireBridge(typeof region.confidence === 'number', 'canonical confidence'); fragment.confidence = region.confidence / 100; }
      evidence.push(fragment);
    }
  }
  // Retain the owner's chosen sequence, even if page selection was interleaved.
  const positions = new Map(selection.map((item, index) => [item.regionId, index]));
  evidence.sort((a, b) => positions.get(a.fragment_id) - positions.get(b.fragment_id));
  const request = { contract_version: CONTRACT_VERSION, record_type: 'processing_request', request_id: requestId,
    correlation_id: parent?.correlation_id || correlationId, origin: 'folio-ocr-workspace', capability: 'semantic_interpretation',
    created_at: createdAt, delivery_authorized: false, sources, evidence };
  if (parent) request.parent_request_id = parent.request_id;
  if (groups.length || logicalNoteId) request.options = { ...(groups.length ? { fragment_groups: structuredClone(groups) } : {}), ...(logicalNoteId ? { logical_note_id: logicalNoteId } : {}) };
  const validated = validateRequest(request);
  if (parent) requireBridge(!equal([parent.sources, parent.evidence, parent.options], [validated.sources, validated.evidence, validated.options]), 'unchanged revision; download the saved request to retry');
  return validated;
}

export function saveBridgeRequest(historyInput, input) {
  const history = validateBridgeHistory(historyInput), request = validateRequest(input);
  const existing = history.entries.find((entry) => entry.request.request_id === request.request_id);
  if (existing) { requireBridge(equal(existing.request, request), 'request identity reuse'); return history; }
  history.entries.push({ request, results: [], reviews: [] });
  return validateBridgeHistory(history);
}
export function importBridgeResult(historyInput, input, requestId) {
  const history = validateBridgeHistory(historyInput);
  const entry = history.entries.find((candidate) => candidate.request.request_id === requestId);
  requireBridge(entry, 'saved original request');
  const result = validateResult(input, entry.request);
  const existing = entry.results.find((candidate) => candidate.result_id === result.result_id);
  if (existing) {
    const { created_at: oldTime, ...oldStable } = existing;
    const { created_at: newTime, ...newStable } = result;
    requireBridge(equal(oldStable, newStable), 'conflicting retry result');
    return history;
  }
  entry.results.push(result); return validateBridgeHistory(history);
}
export function reviewInterpretation(historyInput, requestId, resultId, interpretationId, field, state, createdAt = new Date().toISOString()) {
  const history = validateBridgeHistory(historyInput), entry = history.entries.find((candidate) => candidate.request.request_id === requestId);
  requireBridge(entry, 'saved request');
  entry.reviews.push({ result_id: resultId, interpretation_id: interpretationId, field, state, created_at: createdAt });
  return validateBridgeHistory(history);
}
export function interpretationReview(entry, result, item) {
  const review = { ...item.review_state };
  for (const event of entry.reviews) if (event.result_id === result.result_id && event.interpretation_id === item.interpretation_id) review[event.field] = event.state;
  return review;
}
