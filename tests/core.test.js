import test from 'node:test';
import assert from 'node:assert/strict';

import { parseBhlReference, bhlImageUrl, extractBhlResult } from '../web/core/bhl.js';
import { createPage, createProject, createRegion, normalizeProject } from '../web/core/model.js';
import { groupWordsIntoLines, inferRegionsFromLines, mergeRegions, regionsFromPlainText } from '../web/core/layout.js';
import { exportHtml, exportMarkdown, exportPlainText, defaultExportBase } from '../web/core/exporters.js';
import { normalizeTesseractResult } from '../web/core/ocr.js';

function sampleProject() {
  const project = createProject('Flora Test');
  project.metadata.author = 'A. Botanist';
  project.pages.push(createPage({
    label: 'Page 1', imageDataUrl: 'data:image/png;base64,AA==', width: 1000, height: 1400,
    regions: [
      createRegion({ order: 1, type: 'title', text: 'FLORA TEST', bbox: { x: 200, y: 100, w: 600, h: 80 }, confidence: 95 }),
      createRegion({ order: 2, type: 'paragraph', text: 'A multilingual paragraph with œ and ſ.', bbox: { x: 100, y: 250, w: 800, h: 50 }, confidence: 88 }),
      createRegion({ order: 3, type: 'page-number', text: '12', bbox: { x: 480, y: 1320, w: 40, h: 20 }, confidence: 99 })
    ]
  }));
  return project;
}

test('BHL references distinguish page and item URLs', () => {
  assert.deepEqual(parseBhlReference('https://www.biodiversitylibrary.org/page/12345'), { kind: 'page', id: '12345' });
  assert.deepEqual(parseBhlReference('https://www.biodiversitylibrary.org/item/9988'), { kind: 'item', id: '9988' });
  assert.deepEqual(parseBhlReference('pageid=77'), { kind: 'page', id: '77' });
  assert.deepEqual(parseBhlReference('77'), { kind: 'page', id: '77' });
  assert.equal(parseBhlReference('not a BHL reference'), null);
  assert.equal(bhlImageUrl('123'), '/api/bhl/page/123/image');
});

test('BHL API result validation rejects failed responses', () => {
  assert.deepEqual(extractBhlResult({ Status: 'ok', Result: [{ PageID: 1 }] }), { PageID: 1 });
  assert.throws(() => extractBhlResult({ Status: 'error', ErrorMessage: 'Nope' }), /Nope/);
});

test('word records are grouped into ordered lines with union boxes', () => {
  const lines = groupWordsIntoLines([
    { text: 'world', confidence: 80, left: 70, top: 10, width: 45, height: 20, block_num: 1, par_num: 1, line_num: 1 },
    { text: 'Hello', confidence: 100, left: 10, top: 10, width: 50, height: 20, block_num: 1, par_num: 1, line_num: 1 },
    { text: 'Second', confidence: 90, left: 10, top: 50, width: 65, height: 20, block_num: 1, par_num: 1, line_num: 2 }
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'Hello world');
  assert.deepEqual(lines[0].bbox, { x: 10, y: 10, w: 105, h: 20 });
  assert.equal(lines[0].confidence, 90);
});

test('relative line size and position infer document structure', () => {
  const regions = inferRegionsFromLines([
    { text: 'FLORA OF TEXAS', confidence: 99, bbox: { x: 250, y: 120, w: 500, h: 80 } },
    { text: 'Ordinary body text appears here.', confidence: 92, bbox: { x: 100, y: 330, w: 800, h: 30 } },
    { text: '12', confidence: 98, bbox: { x: 480, y: 1350, w: 40, h: 20 } }
  ], 1000, 1400);
  assert.equal(regions[0].type, 'title');
  assert.equal(regions[1].type, 'paragraph');
  assert.equal(regions[2].type, 'page-number');
  assert.deepEqual(regions.map((region) => region.order), [1, 2, 3]);
});

test('plain OCR text becomes editable regions and merge preserves geometry', () => {
  const regions = regionsFromPlainText('HEADING\n\nFirst paragraph.\n\nSecond paragraph.', 1000, 1400);
  assert.equal(regions.length, 3);
  assert.equal(regions[0].type, 'heading-1');
  const merged = mergeRegions(regions[1], regions[2]);
  assert.match(merged.text, /First paragraph\.\nSecond paragraph\./);
  assert.ok(merged.bbox.h > regions[1].bbox.h);
});

test('Tesseract block output remains separate lines', () => {
  const result = normalizeTesseractResult({ data: { text: 'Line one\nLine two', confidence: 91, blocks: [{ paragraphs: [{ lines: [
    { text: 'Line one', confidence: 90, bbox: { x0: 10, y0: 20, x1: 210, y1: 45 }, words: [] },
    { text: 'Line two', confidence: 92, bbox: { x0: 10, y0: 70, x1: 210, y1: 95 }, words: [] }
  ] }] }] } }, 1000, 1400);
  assert.equal(result.regions.length, 2);
  assert.equal(result.regions[0].text, 'Line one');
  assert.equal(result.regions[1].text, 'Line two');
});

test('project normalization preserves processed image metadata and Unicode', () => {
  const source = sampleProject();
  source.pages[0].image.processedDataUrl = 'data:image/png;base64,BB==';
  source.pages[0].image.processedWidth = 900;
  source.pages[0].image.processedHeight = 1300;
  const normalized = normalizeProject(JSON.parse(JSON.stringify(source)));
  assert.equal(normalized.title, 'Flora Test');
  assert.equal(normalized.pages[0].regions[1].text, 'A multilingual paragraph with œ and ſ.');
  assert.equal(normalized.pages[0].image.processedWidth, 900);
});

test('Markdown, text, HTML, and filenames preserve semantics', () => {
  const project = sampleProject();
  const markdown = exportMarkdown(project, { includePageLabels: true, includeRunningText: false });
  assert.match(markdown, /^---/);
  assert.match(markdown, /# FLORA TEST/);
  assert.match(markdown, /A multilingual paragraph with œ and ſ\./);
  assert.doesNotMatch(markdown, /page-number: 12/);
  const plain = exportPlainText(project, { includePageLabels: true, includeRunningText: false });
  assert.match(plain, /\[Page 1\]/);
  assert.doesNotMatch(plain, /\n\n12\n/);
  const html = exportHtml(project);
  assert.match(html, /<h1[^>]*>FLORA TEST<\/h1>/);
  assert.match(html, /A multilingual paragraph with œ and ſ\./);
  assert.equal(defaultExportBase(project), 'flora-test');
});

test('historical title, chapter label, and lower page number receive useful draft semantics', () => {
  const regions = inferRegionsFromLines([
    { text: 'FLORA TEST PAGE', confidence: 96, bbox: { x: 280, y: 100, w: 440, h: 50 } },
    { text: 'CHAPTER I.', confidence: 95, bbox: { x: 390, y: 220, w: 220, h: 40 } },
    { text: 'The traveller observes ferns.', confidence: 94, bbox: { x: 100, y: 360, w: 650, h: 34 } },
    { text: 'Ordinary second body line.', confidence: 94, bbox: { x: 100, y: 420, w: 620, h: 34 } },
    { text: '37', confidence: 99, bbox: { x: 490, y: 830, w: 30, h: 25 } }
  ], 1000, 950);
  assert.equal(regions[0].type, 'title');
  assert.equal(regions[1].type, 'heading-1');
  assert.equal(regions[4].type, 'page-number');
});
