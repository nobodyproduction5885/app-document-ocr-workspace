// Real local acceptance: no network mocks or substitute processor.
// See docs/CAPTURE-ROUTER-BRIDGE.md for the disposable server and environment.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureProject } from './capture-bridge-fixture.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const base = process.env.FOLIO_BASE_URL;
const output = process.env.FOLIO_EVIDENCE_DIR;
const router = process.env.FOLIO_ROUTER_REPO;
assert.ok(base && new URL(base).hostname === '127.0.0.1' && output && router, 'Disposable loopback server, external evidence directory and pinned router are required.');
const relativeOutput = path.relative(repo, path.resolve(output));
assert.ok(relativeOutput.startsWith('..' + path.sep) || path.isAbsolute(relativeOutput), 'Evidence must stay outside the repository.');
await mkdir(output, { recursive: true });
const { chromium } = await import(process.env.FOLIO_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.FOLIO_PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const report = {};
try {
  for (const [name, viewport, backend] of [['desktop', { width: 1440, height: 1000 }, 'filesystem'], ['mobile', { width: 390, height: 844 }, 'indexeddb']]) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: true });
    context.setDefaultTimeout(30000);
    const page = await context.newPage();
    const errors = [], consoleErrors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    const action = (value) => page.locator(`[data-action="${value}"]`).first();
    const saved = () => page.waitForFunction(() => document.querySelector('.project-status')?.textContent.includes('Saved'));
    const idle = () => page.waitForFunction(() => !document.querySelector('.busy-overlay'));
    const persisted = () => page.evaluate(async () => {
      const { createStorageAdapter } = await import('/core/storage-adapter.js');
      return createStorageAdapter(localStorage.getItem('folio.currentBackend') || 'indexeddb').loadProject(localStorage.getItem('folio.currentProjectId'));
    });
    const openBridge = async () => { await action('open-export').click(); await action('open-capture-bridge').click(); await page.locator('.capture-bridge').waitFor(); };
    const download = async (button, suffix) => {
      const pending = page.waitForEvent('download'); await action(button).click();
      const file = path.join(output, `${name}-${suffix}.json`); await (await pending).saveAs(file); await idle(); await saved(); return file;
    };
    const processRequest = async (requestFile, suffix) => {
      const resultFile = path.join(output, `${name}-${suffix}-result.json`);
      execFileSync(process.env.FOLIO_PYTHON || 'python', [path.join(repo, 'tools/capture_router_roundtrip.py'), '--router-repo', router, '--request', requestFile, '--result', resultFile], { encoding: 'utf8' });
      return { file: resultFile, result: JSON.parse(await readFile(resultFile, 'utf8')) };
    };
    const importResult = async (file) => { await page.locator('[data-bridge-result-input]').setInputFiles(file); await idle(); await saved(); await page.locator('.bridge-interpretation').waitFor(); };
    try {
      await page.goto(base); await saved();
      const image = await page.evaluate(() => {
        const canvas = document.createElement('canvas'); canvas.width = 800; canvas.height = 1000;
        const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 800, 1000);
        ctx.fillStyle = 'black'; ctx.font = '32px serif'; ctx.fillText('Could a small rain barrel', 30, 92);
        return canvas.toDataURL('image/png');
      });
      const fixture = fixtureProject(image); fixture.id += `-${name}-${Date.now()}`;
      await action('open-import').click();
      await page.locator('[data-file-input]').setInputFiles({ name: 'synthetic.folio.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
      await page.waitForFunction((id) => localStorage.getItem('folio.currentProjectId') === id, fixture.id); await idle(); await saved();
      if (backend === 'filesystem') {
        await action('open-projects').click(); await page.locator(`[data-action="migrate-project"][data-project-id="${fixture.id}"]`).click();
        await page.waitForFunction(() => localStorage.getItem('folio.currentBackend') === 'filesystem'); await idle(); await saved();
      }
      const original = await persisted(); assert.equal(original.pages.length, 2);
      await action('open-ocr').click();
      await page.locator('[data-field="ocr-engine"][value="browser"]').uncheck();
      await page.locator('[data-field="ocr-engine"][value="native"]').check();
      await page.locator('[data-field="ocr-scope"]').selectOption('current');
      await page.locator('[data-field="ocr-apply-mode"][value="compare"]').check();
      const native = page.waitForResponse((response) => response.url().endsWith('/api/ocr/native') && response.request().method() === 'POST');
      await action('run-ocr').click(); assert.equal((await native).status(), 200); await idle(); await saved();
      const afterOcr = await persisted();
      assert.ok(afterOcr.pages[0].ocrRuns.length > original.pages[0].ocrRuns.length);
      assert.match(afterOcr.pages[0].ocrRuns.at(-1).text, /rain barrel/i);
      assert.deepEqual(afterOcr.pages.map((p) => p.regions.map((r) => r.text)), original.pages.map((p) => p.regions.map((r) => r.text)));
      console.log(`${name}: real native OCR passed`);
      await openBridge();
      await page.locator('[data-field="bridge-select"][data-region-id="region-synthetic-1"]').check();
      await page.locator('[data-field="bridge-page"]').selectOption(fixture.pages[1].id);
      await page.locator('[data-field="bridge-select"][data-region-id="region-synthetic-2"]').check(); await action('bridge-group-all').click();
      await page.locator('[data-field="bridge-logical-note"]').fill('synthetic-garden-note');
      const requestFile = await download('bridge-export', 'request'); const request = JSON.parse(await readFile(requestFile, 'utf8'));
      assert.equal(request.sources.length, 2); assert.equal(request.evidence.length, 2);
      assert.deepEqual(request.options.fragment_groups, [['region-synthetic-1', 'region-synthetic-2']]);
      assert.equal(request.options.logical_note_id, 'synthetic-garden-note');
      const first = await processRequest(requestFile, 'first'); await importResult(first.file);
      assert.equal(first.result.interpretations.length, 1); assert.equal(first.result.interpretations[0].evidence_fragment_ids.length, 2);
      assert.equal(first.result.delivery_authorized, false); assert.equal(await page.locator('[data-action="bridge-region"]').count(), 2);
      await page.locator('[data-review-field="meaning_review"]').selectOption('approved'); await saved();
      assert.equal(await page.locator('[data-review-field="routing_review"]').inputValue(), 'pending');
      const afterImport = await persisted();
      assert.deepEqual(afterImport.pages, afterOcr.pages, 'Bridge export/import/review cannot change any canonical page.');
      assert.equal(afterImport.captureBridge.entries[0].reviews.length, 1);
      await page.reload(); await saved(); await openBridge();
      assert.equal(await page.locator('[data-review-field="meaning_review"]').inputValue(), 'approved');
      assert.equal(await page.locator('[data-review-field="routing_review"]').inputValue(), 'pending');
      const retryFile = await download('bridge-download', 'retry'); assert.deepEqual(JSON.parse(await readFile(retryFile, 'utf8')), request);
      const retry = await processRequest(retryFile, 'retry'); await importResult(retry.file);
      assert.equal(retry.result.result_id, first.result.result_id);
      assert.deepEqual(retry.result.interpretations, first.result.interpretations);
      assert.equal((await persisted()).captureBridge.entries[0].results.length, 1);
      const altered = structuredClone(first.result); altered.evidence[0].text = 'Altered evidence';
      await page.locator('[data-bridge-result-input]').setInputFiles({ name: 'altered.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(altered)) });
      await page.waitForFunction(() => document.querySelector('#toast-root')?.textContent.includes('identity or snapshot'));
      assert.deepEqual((await persisted()).captureBridge, afterImport.captureBridge);
      await page.locator('[data-action="bridge-region"]').first().click();
      const editor = page.locator('[data-field="region-text"][data-region-id="region-synthetic-1"]');
      await editor.fill('Could two small rain barrels'); await saved();
      await openBridge(); await action('bridge-revise').click();
      const revisionFile = await download('bridge-export', 'revision'); const revised = JSON.parse(await readFile(revisionFile, 'utf8'));
      assert.notEqual(revised.request_id, request.request_id); assert.equal(revised.parent_request_id, request.request_id);
      assert.equal(revised.correlation_id, request.correlation_id); assert.notEqual(revised.sources[0].revision, request.sources[0].revision);
      const revisionResult = await processRequest(revisionFile, 'revision'); await importResult(revisionResult.file);
      const final = await persisted(); assert.equal(final.pages.length, 2); assert.equal(final.captureBridge.entries.length, 2);
      assert.deepEqual(final.captureBridge.entries[0], afterImport.captureBridge.entries[0]);
      assert.equal(final.pages[0].regions[0].text, 'Could two small rain barrels');
      await page.reload(); await saved(); await openBridge();
      assert.equal(await page.locator('[data-field="bridge-history"]').inputValue(), revised.request_id);
      await page.locator('[data-field="bridge-history"]').selectOption(request.request_id);
      assert.match(await page.locator('.bridge-content').innerText(), /Could a small rain barrel/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.locator('.bridge-interpretation').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(output, `${name}-review.png`) });
      await page.keyboard.press('Escape'); assert.equal(await page.locator('[role="dialog"]').count(), 0);
      await action('open-import').click(); await page.locator('[data-file-input]').setInputFiles(first.file);
      await page.waitForFunction(() => document.querySelector('#toast-root')?.textContent.includes('Capture Router'));
      assert.deepEqual((await persisted()).pages, final.pages, 'Result must never become a source/page import.');
      await action('close-dialog').click(); await action('open-export').click();
      const zipDownload = page.waitForEvent('download');
      await page.locator('[data-action="export-format"][data-format="zip"]').click();
      const zipFile = path.join(output, `${name}-project.zip`); await (await zipDownload).saveAs(zipFile);
      const unpacked = await context.request.post(`${base}api/project/unpack`, { headers: { 'Content-Type': 'application/zip' }, data: await readFile(zipFile) });
      assert.equal(unpacked.status(), 200);
      assert.deepEqual((await unpacked.json()).project.captureBridge, final.captureBridge, 'Project ZIP must retain the complete bridge journal.');
      assert.deepEqual(errors, []); assert.deepEqual(consoleErrors, []);
      report[name] = { status: 'PASS', viewport, backend, nativeOcr: 'PASS', exportImportReview: 'PASS', persistence: 'PASS', projectZip: 'PASS', retry: 'PASS', revision: 'PASS', unchangedCanonicalPages: 'PASS', resultNotSource: 'PASS', pageErrors: errors, consoleErrors, requestId: request.request_id, resultId: first.result.result_id, revisedRequestId: revised.request_id };
      console.log(`${name}: PASS`);
    } catch (error) {
      report[name] = { status: 'FAIL', message: error.message, pageErrors: errors, consoleErrors };
      await page.screenshot({ path: path.join(output, `${name}-failure.png`), fullPage: true });
      throw error;
    } finally { await context.close(); }
  }
} finally {
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
}
