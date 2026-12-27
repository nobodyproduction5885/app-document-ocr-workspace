import test from 'node:test';
import assert from 'node:assert/strict';

import { applyOcrRun, replaceCanonicalWithRun } from '../web/core/evidence/apply.js';
import { createOcrRun, findRecordedOcrRun } from '../web/core/evidence/run-record.js';
import { mergeRegions } from '../web/core/layout.js';
import { createPage, createProject, createRegion, normalizeProject } from '../web/core/model.js';
import { adjustToneChannel } from '../web/core/preprocess.js';

test('explicit canonical replacement retains a durable pre-replacement revision', () => {
  const project = createProject('Revision preservation');
  const page = createPage({ label: 'Page 1', imageDataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 });
  page.regions = [createRegion({
    order: 1,
    text: 'User-corrected reading',
    confidence: 99,
    bbox: { x: 10, y: 10, w: 80, h: 20 },
    alternatives: [{ id: 'alternative-open', text: 'Earlier OCR reading', status: 'open', bbox: { x: 10, y: 10, w: 80, h: 20 } }]
  })];
  project.pages.push(page);

  const run = createOcrRun({
    engine: 'fixture-ocr',
    text: 'Replacement engine reading',
    regions: [{ order: 1, text: 'Replacement engine reading', confidence: 80, bbox: { x: 10, y: 10, w: 80, h: 20 } }]
  }, { imageWidth: 100, imageHeight: 100 });

  replaceCanonicalWithRun(page, run);
  assert.equal(page.regions[0].text, 'Replacement engine reading');
  assert.equal(page.canonicalRevisions.length, 1);
  assert.equal(page.canonicalRevisions[0].regions[0].text, 'User-corrected reading');
  assert.equal(page.canonicalRevisions[0].regions[0].alternatives[0].status, 'open');

  const normalized = normalizeProject(JSON.parse(JSON.stringify(project)));
  assert.equal(normalized.pages[0].canonicalRevisions.length, 1);
  assert.equal(normalized.pages[0].canonicalRevisions[0].regions[0].text, 'User-corrected reading');
  assert.equal(normalized.pages[0].canonicalRevisions[0].regions[0].alternatives[0].status, 'open');
});

test('initial OCR on an empty page does not create a meaningless canonical revision', () => {
  const page = createPage({ label: 'Empty page', imageDataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 });
  const run = createOcrRun({
    engine: 'fixture-ocr',
    text: 'Initial reading',
    regions: [{ order: 1, text: 'Initial reading', confidence: 80, bbox: { x: 10, y: 10, w: 80, h: 20 } }]
  }, { imageWidth: 100, imageHeight: 100 });
  applyOcrRun(page, run, { mode: 'compare' });
  assert.equal(page.regions[0].text, 'Initial reading');
  assert.deepEqual(page.canonicalRevisions, []);
});

test('OCR retry identity preserves geometry and confidence changes as distinct evidence', () => {
  const page = createPage({ label: 'Evidence identity', imageDataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 });
  const original = createOcrRun({
    engine: 'fixture-ocr', engineVersion: '1.0', text: 'Same visible text',
    regions: [{ order: 1, type: 'paragraph', text: 'Same visible text', confidence: 80, bbox: { x: 10, y: 10, w: 80, h: 20 } }]
  }, { origin: 'local', languages: ['eng'], pageSegmentationMode: '3', preprocessing: { grayscale: true }, imageWidth: 100, imageHeight: 100 });
  replaceCanonicalWithRun(page, original);

  const exactRetry = structuredClone(original);
  exactRetry.id = 'ocr-run-exact-retry';
  assert.equal(findRecordedOcrRun(page, exactRetry)?.id, original.id);

  const geometryChanged = structuredClone(exactRetry);
  geometryChanged.id = 'ocr-run-geometry-change';
  geometryChanged.regions[0].bbox.x = 14;
  assert.equal(findRecordedOcrRun(page, geometryChanged), null);

  const confidenceChanged = structuredClone(exactRetry);
  confidenceChanged.id = 'ocr-run-confidence-change';
  confidenceChanged.regions[0].confidence = 91;
  assert.equal(findRecordedOcrRun(page, confidenceChanged), null);

  const dimensionsChanged = structuredClone(exactRetry);
  dimensionsChanged.id = 'ocr-run-dimension-change';
  dimensionsChanged.imageWidth = 101;
  assert.equal(findRecordedOcrRun(page, dimensionsChanged), null);
});

test('region merge invalidates open alternatives whose structural scope is no longer valid', () => {
  const first = createRegion({
    id: 'region-first', order: 1, text: 'First sentence.', evidenceRunIds: ['ocr-run-a'],
    alternatives: [
      { id: 'alternative-first-open', text: 'First alternate.', status: 'open' },
      { id: 'alternative-first-accepted', text: 'Accepted history.', status: 'accepted' }
    ]
  });
  const second = createRegion({
    id: 'region-second', order: 2, text: 'Second sentence.', evidenceRunIds: ['ocr-run-b'],
    alternatives: [{ id: 'alternative-second-open', text: 'Second alternate.', status: 'open' }]
  });

  const merged = mergeRegions(first, second);
  assert.deepEqual(merged.evidenceRunIds, ['ocr-run-a', 'ocr-run-b']);
  assert.equal(merged.alternatives.find((entry) => entry.id === 'alternative-first-open').status, 'invalidated');
  assert.equal(merged.alternatives.find((entry) => entry.id === 'alternative-second-open').status, 'invalidated');
  assert.equal(merged.alternatives.find((entry) => entry.id === 'alternative-first-accepted').status, 'accepted');
  assert.ok(merged.alternatives.filter((entry) => entry.status === 'invalidated').every((entry) => entry.resolvedAt));
});

test('contrast values beyond the supported UI range cannot invert black and white', () => {
  assert.equal(adjustToneChannel(0, 1, 3), 0);
  assert.equal(adjustToneChannel(255, 1, 3), 255);
  assert.equal(adjustToneChannel(128, 1, 3), 128);
});
