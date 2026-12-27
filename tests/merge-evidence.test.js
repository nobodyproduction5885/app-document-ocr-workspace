import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeRegions } from '../web/core/layout.js';
import { createRegion } from '../web/core/model.js';

test('merging canonical regions preserves evidence links from both inputs', () => {
  const first = createRegion({
    id: 'region-first',
    order: 1,
    text: 'First line',
    rawText: 'First raw',
    bbox: { x: 10, y: 10, w: 200, h: 30 },
    confidence: 80,
    evidenceRunIds: ['ocr-run-first', 'ocr-run-shared'],
    alternatives: [{ id: 'alternative-first', text: 'First alternative', status: 'dismissed' }]
  });
  const second = createRegion({
    id: 'region-second',
    order: 2,
    text: 'Second line',
    rawText: 'Second raw',
    bbox: { x: 10, y: 50, w: 220, h: 30 },
    confidence: 100,
    evidenceRunIds: ['ocr-run-shared', 'ocr-run-second'],
    alternatives: [{ id: 'alternative-second', text: 'Second alternative', status: 'open' }]
  });

  const merged = mergeRegions(first, second);

  assert.equal(merged.id, first.id);
  assert.equal(merged.text, 'First line\nSecond line');
  assert.equal(merged.confidence, 90);
  assert.deepEqual(merged.evidenceRunIds, ['ocr-run-first', 'ocr-run-shared', 'ocr-run-second']);
  assert.deepEqual(merged.alternatives.map((entry) => entry.id), ['alternative-first', 'alternative-second']);
});
