#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { buildOcrConsensus } from '../web/core/ocr-consensus.js';
import { evaluateText } from '../web/core/ocr-evaluation.js';

const corpusUrl = new URL('../tests/fixtures/ocr-evaluation.json', import.meta.url);
const corpus = JSON.parse(readFileSync(corpusUrl, 'utf8'));

function fixtureRuns(fixture) {
  return Object.entries(fixture.hypotheses).map(([engineId, text], index) => ({
    id: `${fixture.id}-${index + 1}`,
    engineId,
    engine: engineId,
    imageWidth: 1000,
    imageHeight: 1000,
    text,
    regions: [{
      id: `${fixture.id}-region-${index + 1}`,
      order: 1,
      type: 'paragraph',
      text,
      confidence: 90,
      language: '',
      geometryProvenance: 'ocr',
      bbox: { x: 10, y: 10, w: 980, h: 60 }
    }]
  }));
}

const report = {
  schemaVersion: 1,
  corpusSchemaVersion: corpus.schemaVersion,
  configuration: corpus.configuration,
  fixtures: corpus.fixtures.map((fixture) => {
    const runs = fixtureRuns(fixture);
    const consensus = buildOcrConsensus(runs);
    const consensusText = consensus.clusters.map((cluster) => cluster.consensusText).join('\n');
    return {
      id: fixture.id,
      category: fixture.category,
      engines: Object.fromEntries(runs.map((run) => [run.engineId, evaluateText(run.text, fixture.groundTruth)])),
      consensus: {
        ...evaluateText(consensusText, fixture.groundTruth),
        clusters: consensus.clusters.length,
        disputed: consensus.disputed,
        unanimous: consensus.unanimous
      }
    };
  })
};

process.stdout.write(JSON.stringify(report, null, 2) + '\n');
