import { createPage, createProject } from '../web/core/model.js';
import { exportEvidenceRequest } from '../web/core/capture-bridge.js';

export const REQUEST_ID = 'fe0d1234-1234-4234-8234-000000000001';
export const CORRELATION_ID = 'fe0d1234-1234-4234-8234-000000000002';
export const NEXT_ID = 'fe0d1234-1234-4234-8234-000000000003';
export const WHEN = '2026-10-06T12:00:00Z';
export function fixtureProject(image = 'data:image/png;base64,AA==') {
  const project = createProject('Synthetic garden question'); project.id = 'project-bridge-synthetic';
  project.createdAt = project.updatedAt = WHEN;
  project.pages = ['Could a small rain barrel', 'supply the greenhouse during a dry week?'].map((text, index) => {
    const page = createPage({ label: `Synthetic page ${index + 1}`, imageDataUrl: image, width: 800, height: 1000,
      source: { kind: 'image', fileName: 'synthetic.png', importIdentity: `synthetic:${index}` },
      regions: [{ id: `region-synthetic-${index + 1}`, text, rawText: text.replace('barrel', 'barreI'),
        order: 1, verified: true, type: 'paragraph', language: 'eng', confidence: 94 - index * 6,
        bbox: { x: 30, y: 60, w: 700, h: 45 }, geometryProvenance: index ? 'estimated' : 'ocr', evidenceRunIds: [`run-${index + 1}`] }] });
    page.id = `page-synthetic-${index + 1}`; page.createdAt = page.updatedAt = WHEN;
    page.ocrRuns = [{ id: `run-${index + 1}`, engine: 'synthetic', engineVersion: '1', regions: [], text, origin: 'imported', completedAt: WHEN }];
    return page;
  });
  return project;
}
export const selectionOf = (project) => project.pages.flatMap((page) => page.regions.map((region) => ({ pageId: page.id, regionId: region.id })));
export const optionsOf = (project) => ({ requestId: REQUEST_ID, correlationId: CORRELATION_ID, createdAt: WHEN,
  logicalNoteId: 'garden-note', groups: [selectionOf(project).map((item) => item.regionId)] });
export const fixtureRequest = (project = fixtureProject()) => exportEvidenceRequest(project, selectionOf(project), optionsOf(project));
export function fixtureResult(request) {
  return { contract_version: request.contract_version, record_type: 'processing_result', result_id: 'res-synthetic',
    request_id: request.request_id, correlation_id: request.correlation_id, ...(request.parent_request_id ? { parent_request_id: request.parent_request_id } : {}),
    created_at: WHEN, processor: { application: 'capture-router', component: 'semantic_interpretation', version: '1' }, status: 'needs_review',
    sources: structuredClone(request.sources), evidence: structuredClone(request.evidence), delivery_authorized: false, failures: [],
    interpretations: [{ interpretation_id: 'int-synthetic', request_id: request.request_id, correlation_id: request.correlation_id,
      kind: 'question', content: 'Could a small rain barrel supply the greenhouse during a dry week?',
      evidence_fragment_ids: request.evidence.map((fragment) => fragment.fragment_id), confidence: 0.88,
      revision: '1', review_state: { meaning_review: 'pending', routing_review: 'pending' } }] };
}
