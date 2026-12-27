import test from 'node:test';
import assert from 'node:assert/strict';

import {
  acceptAlternative,
  applyOcrRun,
  bboxIntersectionOverUnion,
  buildReviewQueue,
  createOcrRun,
  dismissAlternative,
  findEquivalentOcrRun,
  findRecordedOcrRun,
  matchOcrRegions,
  replaceCanonicalWithRun,
  textSimilarity
} from '../web/core/evidence.js';
import { createPage, createProject, createRegion, normalizeProject } from '../web/core/model.js';
import { createWorkspaceStore } from '../web/core/store.js';

function samplePage() {
  const page = createPage({ label: 'Page 1', imageDataUrl: 'data:image/png;base64,AA==', width: 1000, height: 1500 });
  page.regions = [
    createRegion({ id: 'region-title', order: 1, type: 'heading-1', text: 'CHAPTER IV.', bbox: { x: 300, y: 100, w: 400, h: 50 }, confidence: 92, source: 'first-pass' }),
    createRegion({ id: 'region-body', order: 2, type: 'paragraph', text: 'Native ferns occur throughout Texas.', bbox: { x: 100, y: 230, w: 800, h: 45 }, confidence: 84, source: 'first-pass' })
  ];
  return page;
}

test('evidence matching combines text and geometry deterministically', () => {
  assert.ok(textSimilarity('CHAPTER IV.', 'Chapter IV') > 0.9);
  assert.ok(bboxIntersectionOverUnion({ x: 10, y: 10, w: 100, h: 20 }, { x: 12, y: 9, w: 96, h: 22 }) > 0.8);
  const page = samplePage();
  const candidates = [
    createRegion({ text: 'Native ferns occur throughout Texas', bbox: { x: 102, y: 228, w: 798, h: 46 }, type: 'paragraph' }),
    createRegion({ text: 'Chapter IV', bbox: { x: 302, y: 101, w: 398, h: 48 }, type: 'heading-1' })
  ];
  const result = matchOcrRegions(page.regions, candidates, 1000, 1500);
  assert.deepEqual(result.matches.map((pair) => [pair.canonicalIndex, pair.candidateIndex]), [[1, 0], [0, 1]]);
});

test('preserve-and-compare retains canonical corrections and opens disagreements', () => {
  const page = samplePage();
  const run = createOcrRun({
    engine: 'native-tesseract',
    engineVersion: '5.5.0',
    text: 'CHAPTER IV\nNative ferns occur throughout Texaz.',
    regions: [
      createRegion({ order: 1, type: 'heading-1', text: 'CHAPTER IV', bbox: { x: 302, y: 100, w: 395, h: 50 }, confidence: 97, source: 'native-tesseract' }),
      createRegion({ order: 2, type: 'paragraph', text: 'Native ferns occur throughout Texaz.', bbox: { x: 102, y: 230, w: 798, h: 45 }, confidence: 76, source: 'native-tesseract' }),
      createRegion({ order: 3, type: 'page-number', text: '37', bbox: { x: 480, y: 1430, w: 40, h: 20 }, confidence: 99, source: 'native-tesseract' })
    ]
  }, { origin: 'local', languages: ['eng'], pageSegmentationMode: '3', imageWidth: 1000, imageHeight: 1500 });

  const summary = applyOcrRun(page, run, { mode: 'compare' });
  assert.equal(page.regions[0].text, 'CHAPTER IV.');
  assert.equal(page.regions[1].text, 'Native ferns occur throughout Texas.');
  assert.equal(summary.supporting, 1);
  assert.equal(summary.disagreements, 1);
  assert.equal(summary.added, 1);
  assert.equal(page.regions[1].alternatives.length, 1);
  assert.equal(page.regions[1].alternatives[0].status, 'open');
  assert.ok(page.regions[0].evidenceRunIds.includes(run.id));
  assert.equal(page.ocrRuns.length, 1);
  assert.equal(page.rawOcr.runId, run.id);
});

test('retrying an identical OCR result reuses immutable evidence instead of inserting a duplicate run', () => {
  const page = samplePage();
  const input = {
    engine: 'tesseract.js',
    text: 'CHAPTER IV.\nNative ferns occur throughout Texas.',
    regions: [
      createRegion({ order: 1, text: 'CHAPTER IV.', bbox: { x: 300, y: 100, w: 400, h: 50 }, confidence: 92 }),
      createRegion({ order: 2, text: 'Native ferns occur throughout Texas.', bbox: { x: 100, y: 230, w: 800, h: 45 }, confidence: 84 })
    ]
  };
  const context = { origin: 'local', languages: ['eng'], pageSegmentationMode: '3', preprocessing: { grayscale: true }, imageWidth: 1000, imageHeight: 1500 };
  const firstRun = createOcrRun(input, context);
  applyOcrRun(page, firstRun, { mode: 'compare' });
  const retriedRun = createOcrRun(input, context);
  assert.equal(findRecordedOcrRun(page, retriedRun).id, firstRun.id);
  // Compare retains canonical type/source. Replacement must still be allowed
  // to reapply this recorded evidence instead of treating it as a no-op.
  assert.equal(findEquivalentOcrRun(page, retriedRun), null);
  const summary = applyOcrRun(page, retriedRun, { mode: 'compare' });
  assert.equal(page.ocrRuns.length, 1);
  assert.equal(summary.runId, firstRun.id);
  assert.equal(page.rawOcr.runId, firstRun.id);
});

test('candidate acceptance and dismissal preserve audit state', () => {
  const page = samplePage();
  const run = createOcrRun({
    engine: 'browser-ocr',
    regions: [createRegion({ order: 1, type: 'paragraph', text: 'Native ferns occur throughout Texaz.', bbox: { x: 102, y: 230, w: 798, h: 45 }, confidence: 76 })]
  }, { imageWidth: 1000, imageHeight: 1500 });
  applyOcrRun(page, run, { mode: 'compare' });
  const region = page.regions[1];
  const firstAlternative = region.alternatives[0];
  assert.equal(dismissAlternative(region, firstAlternative.id), true);
  assert.equal(firstAlternative.status, 'dismissed');

  const secondRun = createOcrRun({
    engine: 'native-tesseract',
    regions: [createRegion({ order: 1, type: 'paragraph', text: 'Native ferns occur across Texas.', bbox: { x: 102, y: 230, w: 798, h: 45 }, confidence: 91 })]
  }, { imageWidth: 1000, imageHeight: 1500 });
  applyOcrRun(page, secondRun, { mode: 'compare' });
  const secondAlternative = region.alternatives.find((candidate) => candidate.status === 'open');
  assert.equal(acceptAlternative(region, secondAlternative.id), true);
  assert.equal(region.text, 'Native ferns occur across Texas.');
  assert.equal(secondAlternative.status, 'accepted');
  assert.equal(region.verified, false);
  assert.ok(region.alternatives.some((candidate) => candidate.status === 'superseded' && candidate.text.includes('throughout Texas')));
});

test('review queue spans pages and prioritizes disagreements', () => {
  const project = createProject('Queue');
  const first = samplePage();
  const second = createPage({ label: 'Page 2', imageDataUrl: 'data:image/png;base64,AA==', width: 1000, height: 1500 });
  second.regions = [createRegion({ order: 1, text: '', type: 'unknown', confidence: 25, bbox: { x: 100, y: 100, w: 400, h: 30 } })];
  const run = createOcrRun({ engine: 'native-tesseract', regions: [createRegion({ text: 'Native ferns occur across Texas.', bbox: { x: 102, y: 230, w: 798, h: 45 }, confidence: 90 })] }, { imageWidth: 1000, imageHeight: 1500 });
  applyOcrRun(first, run, { mode: 'compare' });
  project.pages.push(first, second);
  const queue = buildReviewQueue(project, 72);
  assert.ok(queue.some((entry) => entry.pageId === first.id && entry.reasons.includes('disagreement')));
  assert.ok(queue.some((entry) => entry.pageId === second.id && entry.reasons.includes('blank') && entry.reasons.includes('structure')));
});

test('legacy projects migrate raw OCR into schema-versioned evidence history', () => {
  const project = normalizeProject({
    schemaVersion: 1,
    title: 'Legacy',
    pages: [{
      label: 'One',
      image: { originalDataUrl: 'data:image/png;base64,AA==', width: 1000, height: 1500 },
      rawOcr: { engine: 'native-tesseract', engineVersion: '5.5.0', languages: 'eng', text: 'Legacy text', raw: { stderr: '' }, completedAt: '2026-01-01T00:00:00.000Z' },
      regions: [{ id: 'legacy-region', order: 1, text: 'User-corrected legacy text', bbox: { x: 10, y: 10, w: 100, h: 20 }, confidence: 88 }]
    }]
  });
  assert.equal(project.schemaVersion, 2);
  assert.equal(project.pages[0].ocrRuns.length, 1);
  assert.equal(project.pages[0].rawOcr.runId, project.pages[0].ocrRuns[0].id);
  assert.deepEqual(project.pages[0].regions[0].evidenceRunIds, []);
  assert.equal(project.pages[0].regions[0].text, 'User-corrected legacy text');
  assert.deepEqual(project.pages[0].ocrRuns[0].regions, []);
  assert.equal(project.pages[0].ocrRuns[0].text, 'Legacy text');
  assert.equal(project.pages[0].ocrRuns[0].engineVersion, '5.5.0');
  assert.deepEqual(project.pages[0].ocrRuns[0].languages, ['eng']);
  assert.equal(project.pages[0].ocrRuns[0].completedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(project.pages[0].ocrRuns[0].raw, { stderr: '' });
});

test('OCR run application and restoration are atomic in undo history', () => {
  const project = createProject('History');
  const page = samplePage();
  project.pages.push(page);
  const store = createWorkspaceStore(project, { persistProject: async () => {}, saveDelay: 60_000 });
  store.state.selectedPageId = page.id;
  const run = createOcrRun({ engine: 'native-tesseract', regions: [createRegion({ text: 'Entirely replaced.', bbox: { x: 10, y: 10, w: 500, h: 40 }, confidence: 80 })] }, { imageWidth: 1000, imageHeight: 1500 });
  store.recordPageHistory(page.id, { includeEvidence: true });
  replaceCanonicalWithRun(page, run);
  store.markDirty();
  assert.equal(page.regions[0].text, 'Entirely replaced.');
  assert.equal(page.ocrRuns.length, 1);
  assert.equal(store.undo(), true);
  assert.equal(page.regions[0].text, 'CHAPTER IV.');
  assert.equal(page.ocrRuns.length, 0);
  assert.equal(store.redo(), true);
  assert.equal(page.regions[0].text, 'Entirely replaced.');
  assert.equal(page.ocrRuns.length, 1);
});
