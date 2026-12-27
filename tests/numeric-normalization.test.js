import test from 'node:test';
import assert from 'node:assert/strict';

import { createOcrRun } from '../web/core/evidence/run-record.js';
import { finiteConfidence } from '../web/core/evidence/shared.js';
import { inferRegionsFromLines, regionsFromPlainText } from '../web/core/layout.js';
import { createRegion, normalizeProject } from '../web/core/model.js';
import { normalizeOcrRun } from '../web/core/model/ocr-run.js';
import { finiteNumber } from '../web/core/model/primitives.js';

test('missing numeric values preserve configured defaults instead of coercing to zero', () => {
  assert.equal(finiteNumber(null, 72, 1, 99), 72);
  assert.equal(finiteNumber('', 72, 1, 99), 72);
  assert.equal(finiteNumber(false, 72, 1, 99), 72);
  assert.equal(finiteNumber('0', 72, 0, 99), 0);

  const project = normalizeProject({
    title: 'Missing numeric defaults',
    settings: {
      confidenceThreshold: null,
      preprocessing: { contrast: null, brightness: '', threshold: false }
    }
  });
  assert.equal(project.settings.confidenceThreshold, 72);
  assert.equal(project.settings.preprocessing.contrast, 1.15);
  assert.equal(project.settings.preprocessing.brightness, 1);
  assert.equal(project.settings.preprocessing.threshold, 165);
});

test('unavailable confidence remains null across canonical, alternative, layout, and run records', () => {
  assert.equal(finiteConfidence(null), null);
  assert.equal(finiteConfidence(''), null);
  assert.equal(finiteConfidence(false), null);
  assert.equal(finiteConfidence('0'), 0);

  const region = createRegion({
    text: 'No confidence supplied',
    confidence: null,
    alternatives: [{ text: 'Alternate reading', confidence: null }]
  });
  assert.equal(region.confidence, null);
  assert.equal(region.alternatives[0].confidence, null);

  const plainRegions = regionsFromPlainText('SOURCE OCR WITHOUT CONFIDENCE', 1000, 1500, 'bhl-ocr');
  assert.equal(plainRegions[0].confidence, null);

  const inferredRegions = inferRegionsFromLines([
    { text: 'Line without confidence', confidence: null, bbox: { x: 100, y: 100, w: 600, h: 30 } }
  ], 1000, 1500, 'fixture');
  assert.equal(inferredRegions[0].confidence, null);

  const run = createOcrRun({
    engine: 'fixture-ocr',
    meanConfidence: null,
    regions: [{ text: 'Candidate without confidence', confidence: null, bbox: { x: 100, y: 100, w: 600, h: 30 } }]
  }, { imageWidth: 1000, imageHeight: 1500 });
  assert.equal(run.regions[0].confidence, null);
  assert.equal(run.meanConfidence, null);

  const normalized = normalizeOcrRun({
    id: 'ocr-run-fixture',
    engine: 'fixture-ocr',
    meanConfidence: null,
    regions: [{ text: 'Imported candidate', confidence: null, bbox: { x: 100, y: 100, w: 600, h: 30 } }]
  }, new Set());
  assert.equal(normalized.regions[0].confidence, null);
  assert.equal(normalized.meanConfidence, null);
});

test('missing run mean confidence is inferred only from actual numeric candidates', () => {
  const run = createOcrRun({
    engine: 'fixture-ocr',
    regions: [
      { text: 'First', confidence: 80, bbox: { x: 0, y: 0, w: 100, h: 20 } },
      { text: 'Second', confidence: null, bbox: { x: 0, y: 30, w: 100, h: 20 } },
      { text: 'Third', confidence: 100, bbox: { x: 0, y: 60, w: 100, h: 20 } }
    ]
  }, { imageWidth: 100, imageHeight: 100 });
  assert.equal(run.meanConfidence, 90);

  const normalized = normalizeOcrRun({
    id: 'ocr-run-imported',
    engine: 'fixture-ocr',
    meanConfidence: '',
    regions: [
      { text: 'First', confidence: 60, bbox: { x: 0, y: 0, w: 100, h: 20 } },
      { text: 'Unknown', confidence: null, bbox: { x: 0, y: 30, w: 100, h: 20 } }
    ]
  }, new Set());
  assert.equal(normalized.meanConfidence, 60);
});
