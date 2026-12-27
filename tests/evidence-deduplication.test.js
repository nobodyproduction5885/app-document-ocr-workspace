import test from 'node:test';
import assert from 'node:assert/strict';

import { applyOcrRun, replaceCanonicalWithRun } from '../web/core/evidence/apply.js';
import {
  createOcrRun, findEquivalentOcrRun, findRecordedOcrRun
} from '../web/core/evidence/run-record.js';
import { createPage } from '../web/core/model.js';

test('OCR retry identity requires exact provenance and normalized text, not only a fingerprint', () => {
  const page = createPage({
    label: 'Deduplication',
    imageDataUrl: 'data:image/png;base64,AA==',
    width: 100,
    height: 100
  });
  const original = createOcrRun({
    engine: 'fixture-ocr',
    engineVersion: '1.0',
    text: 'Original normalized text',
    regions: [{
      order: 1,
      type: 'paragraph',
      text: 'Original normalized text',
      confidence: 90,
      bbox: { x: 10, y: 10, w: 80, h: 20 }
    }]
  }, {
    origin: 'local',
    languages: ['eng'],
    pageSegmentationMode: '3',
    preprocessing: { grayscale: true },
    imageWidth: 100,
    imageHeight: 100
  });
  replaceCanonicalWithRun(page, original);

  const exactRetry = structuredClone(original);
  exactRetry.id = 'ocr-run-exact-retry';
  assert.equal(findRecordedOcrRun(page, exactRetry)?.id, original.id);
  assert.equal(findEquivalentOcrRun(page, exactRetry)?.id, original.id);

  const simulatedFingerprintCollision = structuredClone(exactRetry);
  simulatedFingerprintCollision.text = 'Different text with a copied fingerprint';
  assert.equal(simulatedFingerprintCollision.textFingerprint, original.textFingerprint);
  assert.equal(findRecordedOcrRun(page, simulatedFingerprintCollision), null);

  const differentVersion = structuredClone(exactRetry);
  differentVersion.engineVersion = '2.0';
  assert.equal(findRecordedOcrRun(page, differentVersion), null);

  const differentOrigin = structuredClone(exactRetry);
  differentOrigin.origin = 'imported';
  assert.equal(findRecordedOcrRun(page, differentOrigin), null);
});

test('a recorded run can be reapplied after canonical edits without duplicating evidence', () => {
  const page = createPage({
    label: 'Explicit replacement',
    imageDataUrl: 'data:image/png;base64,AA==',
    width: 100,
    height: 100
  });
  const original = createOcrRun({
    engine: 'fixture-ocr',
    engineVersion: '1.0',
    text: 'Engine reading',
    regions: [{
      order: 1,
      type: 'paragraph',
      text: 'Engine reading',
      confidence: 88,
      bbox: { x: 10, y: 10, w: 80, h: 20 }
    }]
  }, {
    origin: 'local',
    languages: ['eng'],
    pageSegmentationMode: '3',
    preprocessing: { grayscale: true },
    imageWidth: 100,
    imageHeight: 100
  });
  replaceCanonicalWithRun(page, original);
  page.regions[0].text = 'User-corrected reading';

  const retry = structuredClone(original);
  retry.id = 'ocr-run-retry';
  assert.equal(findRecordedOcrRun(page, retry)?.id, original.id);
  assert.equal(findEquivalentOcrRun(page, retry), null);

  applyOcrRun(page, retry, { mode: 'replace' });
  assert.equal(page.regions[0].text, 'Engine reading');
  assert.equal(page.ocrRuns.length, 1);
  assert.equal(page.rawOcr.runId, original.id);
});
