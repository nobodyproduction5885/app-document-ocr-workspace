import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOcrConsensus } from '../web/core/ocr-consensus.js';
import { evaluateText } from '../web/core/ocr-evaluation.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/ocr-evaluation.json', import.meta.url), 'utf8'));

function runsFor(fixture) {
  return Object.entries(fixture.hypotheses).map(([engineId, text], index) => ({
    id: `${fixture.id}-run-${index + 1}`, engineId, engine: engineId,
    imageWidth: 1000, imageHeight: 1000, text,
    regions: [{ id: `r-${index + 1}`, order: 1, type: 'paragraph', text, confidence: 90,
      language: '', geometryProvenance: 'ocr', bbox: { x: 10, y: 10, w: 980, h: 60 } }]
  }));
}

test('evaluation corpus covers the authorized printed-document categories', () => {
  assert.equal(corpus.schemaVersion, 1);
  assert.deepEqual(corpus.configuration.metrics, ['CER', 'WER']);
  const categories = new Set(corpus.fixtures.map((fixture) => fixture.category));
  for (const required of ['clean-modern', 'historical-latin', 'mixed-english-latin', 'multi-column', 'caption-page-number', 'degraded-scan']) {
    assert.equal(categories.has(required), true, `missing evaluation category: ${required}`);
  }
});

test('evaluation corpus produces deterministic per-engine and consensus CER/WER without tuning production weights', () => {
  const evaluate = () => corpus.fixtures.map((fixture) => {
    const runs = runsFor(fixture);
    const consensus = buildOcrConsensus(runs);
    const consensusText = consensus.clusters.map((cluster) => cluster.consensusText).join('\n');
    return {
      id: fixture.id,
      engines: Object.fromEntries(runs.map((run) => [run.engineId, evaluateText(run.text, fixture.groundTruth)])),
      consensus: evaluateText(consensusText, fixture.groundTruth)
    };
  });
  const first = evaluate();
  assert.deepEqual(first, evaluate());
  assert.equal(first.find((item) => item.id === 'degraded-diacritics').engines['tesseract-browser'].cer > 0, true);
  assert.equal(first.find((item) => item.id === 'degraded-diacritics').engines['kraken-local'].cer, 0);
  assert.equal(first.every((item) => Number.isFinite(item.consensus.cer) && Number.isFinite(item.consensus.wer)), true);
});
