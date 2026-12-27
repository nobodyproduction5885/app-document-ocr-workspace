import test from 'node:test';
import assert from 'node:assert/strict';
import { exportEvidenceRequest, saveBridgeRequest, importBridgeResult, reviewInterpretation, interpretationReview, validateBridgeHistory } from '../web/core/capture-bridge.js';
import { parseWire, validateRequest, validateResult } from '../web/core/capture-contract.js';
import { normalizeProject } from '../web/core/model.js';
import { renderCaptureBridge } from '../web/ui/capture-bridge.js';
import { FilesystemSession } from '../web/core/filesystem-session.js';
import { fixtureProject, fixtureRequest, fixtureResult, selectionOf, optionsOf, NEXT_ID, WHEN } from './capture-bridge-fixture.js';

test('export retains exact canonical identities/text/geometry and source-byte fingerprints without mutation', async () => {
  const project = fixtureProject(), before = structuredClone(project), request = await fixtureRequest(project);
  assert.deepEqual(project, before); assert.equal(request.evidence.length, 2);
  for (const [index, page] of project.pages.entries()) {
    const region = page.regions[0], source = request.sources[index], evidence = request.evidence[index];
    assert.equal(source.source_id, page.id); assert.equal(source.coordinate_basis.page_id, page.id);
    assert.deepEqual(source.coordinate_basis, { units: 'source_pixel', width: 800, height: 1000, page_id: page.id, page_ordinal: index + 1 });
    assert.equal(source.content_hash.digest, '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
    assert.equal(evidence.fragment_id, region.id); assert.equal(evidence.source_id, page.id);
    assert.equal(evidence.text, region.text); assert.equal(evidence.raw_text, region.rawText);
    assert.deepEqual(evidence.spatial_locator.bbox, region.bbox);
    assert.equal(evidence.spatial_locator.geometry_provenance, region.geometryProvenance);
    assert.equal(evidence.order, region.order); assert.equal(evidence.region_type, region.type);
    assert.equal(evidence.confidence, region.confidence / 100);
    assert.deepEqual(evidence.review_state, { text_review: 'verified' });
    assert.deepEqual(evidence.provenance.evidence_run_ids, region.evidenceRunIds);
    assert.equal(evidence.revision, source.revision); assert.match(source.revision, /^folio-checkpoint-[a-f0-9]{64}$/);
  }
  assert.equal(request.delivery_authorized, false); validateRequest(request);
});

test('transport never includes image bytes, source paths, project metadata or provider runtime paths', async () => {
  const project = fixtureProject();
  project.pages[0].source.fileName = 'C:\\private\\scan.png'; project.metadata.description = 'private unrelated project context';
  project.pages[0].ocrRuns[0].runtimePath = 'C:\\private\\models\\engine';
  const text = JSON.stringify(await fixtureRequest(project));
  for (const forbidden of ['base64', 'originalDataUrl', 'runtimePath', 'C:', 'unrelated project context', 'fileName']) assert.ok(!text.includes(forbidden));
});

test('only deliberately selected verified non-ignored regions export; unknown and duplicate IDs fail', async () => {
  for (const mutation of [p => { p.pages[0].regions[0].verified = false; }, p => { p.pages[0].regions[0].ignored = true; },
    p => { p.pages[0].regions[0].bbox.w = 0; }, p => { p.pages[0].image.width = 2; },
    p => { p.pages[0].regions[0].confidence = '94'; }]) {
    const project = fixtureProject(); mutation(project); await assert.rejects(fixtureRequest(project));
  }
  const project = fixtureProject(), options = optionsOf(project);
  await assert.rejects(exportEvidenceRequest(project, [], options));
  await assert.rejects(exportEvidenceRequest(project, [{ pageId: project.pages[0].id, regionId: 'missing' }], options));
  await assert.rejects(exportEvidenceRequest(project, [selectionOf(project)[0], selectionOf(project)[0]], options));
});

test('unknown confidence is omitted, low confidence and unknown geometry are retained', async () => {
  const project = fixtureProject(); project.pages[0].regions[0].confidence = null;
  project.pages[1].regions[0].confidence = 3; project.pages[1].regions[0].geometryProvenance = 'unknown';
  const request = await fixtureRequest(project);
  assert.ok(!Object.hasOwn(request.evidence[0], 'confidence')); assert.equal(request.evidence[1].confidence, .03);
  assert.equal(request.evidence[1].spatial_locator.geometry_provenance, 'unknown');
});

test('explicit ordered groups retain chosen sequence and multi-page grouping requires logical note', async () => {
  const project = fixtureProject(), options = optionsOf(project), selection = selectionOf(project);
  options.groups[0].reverse(); const request = await exportEvidenceRequest(project, selection, options);
  assert.deepEqual(request.options.fragment_groups[0], ['region-synthetic-2', 'region-synthetic-1']);
  await assert.rejects(exportEvidenceRequest(project, selection, { ...options, logicalNoteId: '' }));
  for (const groups of [[['region-synthetic-1']], [['region-synthetic-1', 'missing']],
    [['region-synthetic-1', 'region-synthetic-1']], [options.groups[0], options.groups[0]]]) {
    await assert.rejects(exportEvidenceRequest(project, selection, { ...options, groups }));
  }
  const ungrouped = await exportEvidenceRequest(project, selection, { ...options, groups: [], logicalNoteId: '' });
  assert.ok(!Object.hasOwn(ungrouped, 'options'));
});

test('request checkpoints change with canonical corrections but not autosave timestamps', async () => {
  const project = fixtureProject(), first = await fixtureRequest(project);
  project.updatedAt = '2026-10-06T15:00:00Z'; project.pages[0].updatedAt = project.updatedAt;
  assert.deepEqual(await fixtureRequest(project), first);
  project.pages[0].regions[0].text = 'Could a large rain barrel';
  const corrected = await fixtureRequest(project); assert.notEqual(corrected.sources[0].revision, first.sources[0].revision);
  assert.equal(corrected.sources[0].source_id, first.sources[0].source_id);
  assert.equal(corrected.evidence[0].fragment_id, first.evidence[0].fragment_id);
});

test('result binds every envelope and nested identity plus exact sources/evidence to saved original', async () => {
  const request = await fixtureRequest(), valid = fixtureResult(request);
  for (const mutate of [r => { r.request_id = NEXT_ID; }, r => { r.correlation_id = NEXT_ID; },
    r => { r.parent_request_id = NEXT_ID; }, r => { r.sources[0].revision += '-changed'; },
    r => { r.evidence[0].text = 'tampered'; }, r => { r.evidence[0].raw_text = 'tampered'; },
    r => { r.evidence[0].spatial_locator.bbox.x += 1; }, r => { r.evidence[0].provenance.evidence_run_ids = []; },
    r => { r.interpretations[0].request_id = NEXT_ID; }, r => { r.interpretations[0].evidence_fragment_ids = ['missing']; },
    r => { r.interpretations[0].review_state = { approved: true }; }, r => { r.delivery_authorized = true; },
    r => { r.status = 'completed'; }, r => { r.interpretations.push(r.interpretations[0]); },
    r => { r.capture_id = 'new-capture'; }, r => { r.interpretations = []; }]) {
    const invalid = structuredClone(valid); mutate(invalid); assert.throws(() => validateResult(invalid, request));
  }
  assert.throws(() => importBridgeResult(undefined, valid, request.request_id));
  assert.throws(() => importBridgeResult(saveBridgeRequest(undefined, request), valid, NEXT_ID));
});

test('retry import deduplicates stable output despite timestamp changes and rejects conflicting identity reuse', async () => {
  const request = await fixtureRequest(), result = fixtureResult(request), original = saveBridgeRequest(undefined, request);
  let history = importBridgeResult(original, result, request.request_id);
  const retry = structuredClone(result); retry.created_at = '2026-10-06T15:00:00Z';
  assert.deepEqual(importBridgeResult(history, retry, request.request_id), history);
  retry.interpretations[0].content = 'Conflicting result';
  assert.throws(() => importBridgeResult(history, retry, request.request_id));
  const altered = structuredClone(request); altered.evidence[0].text = 'Reused request identity';
  assert.throws(() => saveBridgeRequest(history, altered));
  assert.equal(original.entries[0].results.length, 0);
  result.evidence[0].text = 'external mutation'; assert.notEqual(history.entries[0].results[0].evidence[0].text, result.evidence[0].text);
});

test('revisions allocate new requests, retain correlation and parent, preserve old snapshots/results', async () => {
  const project = fixtureProject(), request = await fixtureRequest(project), result = fixtureResult(request);
  project.captureBridge = importBridgeResult(saveBridgeRequest(undefined, request), result, request.request_id);
  const before = structuredClone(project.captureBridge);
  await assert.rejects(exportEvidenceRequest(project, selectionOf(project), { ...optionsOf(project), requestId: NEXT_ID, parentRequestId: request.request_id }));
  project.pages[0].regions[0].text = 'Could a larger rain barrel';
  const revised = await exportEvidenceRequest(project, selectionOf(project), { ...optionsOf(project), requestId: NEXT_ID, parentRequestId: request.request_id });
  assert.equal(revised.parent_request_id, request.request_id); assert.equal(revised.correlation_id, request.correlation_id); assert.notEqual(revised.request_id, request.request_id);
  const history = saveBridgeRequest(project.captureBridge, revised); assert.deepEqual(history.entries[0], before.entries[0]); assert.equal(history.entries.length, 2);
  assert.throws(() => validateResult(result, revised)); assert.throws(() => saveBridgeRequest(undefined, revised));
});

test('text verification, meaning and routing review remain independent; local reviews never mutate results or pages', async () => {
  const project = fixtureProject(), pages = structuredClone(project.pages), request = await fixtureRequest(project), result = fixtureResult(request);
  const original = importBridgeResult(saveBridgeRequest(undefined, request), result, request.request_id);
  const history = reviewInterpretation(original, request.request_id, result.result_id, result.interpretations[0].interpretation_id, 'meaning_review', 'approved', WHEN);
  assert.deepEqual(interpretationReview(history.entries[0], result, result.interpretations[0]), { meaning_review: 'approved', routing_review: 'pending' });
  assert.deepEqual(history.entries[0].results[0], result); assert.deepEqual(project.pages, pages);
  assert.equal(history.entries[0].request.evidence[0].review_state.text_review, 'verified'); assert.equal(result.delivery_authorized, false);
  assert.throws(() => reviewInterpretation(history, request.request_id, result.result_id, result.interpretations[0].interpretation_id, 'delivery_authorized', 'approved'));
});

test('project normalization preserves bridge history and blocks envelopes as new project imports', async () => {
  const project = fixtureProject(), request = await fixtureRequest(project), result = fixtureResult(request);
  project.captureBridge = importBridgeResult(saveBridgeRequest(undefined, request), result, request.request_id);
  assert.deepEqual(normalizeProject(JSON.parse(JSON.stringify(project))).captureBridge, project.captureBridge);
  assert.throws(() => normalizeProject(result)); assert.throws(() => normalizeProject(request));
  project.captureBridge.entries[0].results[0].evidence[0].text = 'tampered'; assert.throws(() => normalizeProject(project));
});

test('closed validators reject malformed JSON, duplicate keys, wrong versions, extra fields and invalid types', async () => {
  for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"a":{"b":1,"b":2}}', '{"x":NaN}', '[1,]', '{"x":1e999}', ' '.repeat(2 * 1024 * 1024 + 1), '[ '.repeat(30)]) assert.throws(() => parseWire(text));
  const request = await fixtureRequest(); assert.deepEqual(parseWire(JSON.stringify(request)), request);
  for (const mutation of [r => { r.contract_version = 'capture-evidence-v1'; }, r => { r.capability = 'ocr'; },
    r => { r.evidence[0].confidence = true; }, r => { r.evidence[0].order = 1.5; },
    r => { r.evidence[0].provenance.secret = 'private marker'; }, r => { r.options = null; },
    r => { r.created_at = '2026-02-30T12:00:00Z'; }, r => { r.sources[0].coordinate_basis.width = 801; }]) {
    const invalid = structuredClone(request); mutation(invalid); assert.throws(() => validateRequest(invalid));
  }
  assert.throws(() => validateBridgeHistory({ version: 2, entries: [] }));
});

test('rendered results escape untrusted text and link only supporting Folio IDs', async () => {
  const project = fixtureProject(), request = await fixtureRequest(project), result = fixtureResult(request);
  result.interpretations[0].content = '<img src=x onerror=alert(1)>';
  project.captureBridge = importBridgeResult(saveBridgeRequest(undefined, request), result, request.request_id);
  const html = renderCaptureBridge(project, { activeRequestId: request.request_id, page: project.pages[0], selection: [], assignments: {}, logicalNoteId: '' });
  assert.ok(html.includes('&lt;img')); assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('data-page-id="page-synthetic-2" data-region-id="region-synthetic-2"'));
  assert.ok(html.includes('Routing review (no delivery)'));
});

test('filesystem session persists the complete bridge journal as metadata without rewriting canonical pages', async () => {
  const project = fixtureProject(), request = await fixtureRequest(project), result = fixtureResult(request);
  const { pages, ...metadata } = project;
  let manifest = { ...metadata, storage: { revision: 1 }, pageRefs: pages.map((page) => ({ id: page.id, label: page.label })) };
  let pageWrites = 0, loseResponse = false, corruptResponse = false;
  const adapter = {
    async loadManifest() { return structuredClone(manifest); },
    async commitPage() { pageWrites += 1; throw new Error('Unexpected canonical write'); },
    async commitMetadata(_id, update) {
      manifest = { ...manifest, ...structuredClone(update), storage: { revision: manifest.storage.revision + 1 } };
      if (corruptResponse) manifest.captureBridge = { version: 1, entries: [] };
      if (loseResponse) throw new Error('Lost response');
      return structuredClone(manifest);
    }
  };
  const session = await FilesystemSession.open(adapter, project.id);
  session.project.captureBridge = importBridgeResult(saveBridgeRequest(undefined, request), result, request.request_id);
  await session.persist(structuredClone(session.project));
  assert.deepEqual((await FilesystemSession.open(adapter, project.id)).project.captureBridge, session.project.captureBridge);
  loseResponse = true;
  session.project.captureBridge = reviewInterpretation(session.project.captureBridge, request.request_id, result.result_id, result.interpretations[0].interpretation_id, 'meaning_review', 'approved', WHEN);
  await session.persist(structuredClone(session.project));
  corruptResponse = true;
  session.project.captureBridge = reviewInterpretation(session.project.captureBridge, request.request_id, result.result_id, result.interpretations[0].interpretation_id, 'routing_review', 'rejected', WHEN);
  await assert.rejects(session.persist(structuredClone(session.project)), /Lost response/);
  assert.equal(pageWrites, 0);
});
