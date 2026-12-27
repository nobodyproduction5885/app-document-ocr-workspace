// Explicit application-level 1,000-page acceptance, never part of routine unit discovery.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
const { chromium } = await import(pathToFileURL(process.env.FOLIO_PLAYWRIGHT_MODULE).href);
const base = process.env.FOLIO_BASE_URL;
if (new URL(base).hostname !== '127.0.0.1') throw new Error('Volume acceptance requires a disposable loopback server.');
const output = process.env.FOLIO_EVIDENCE_DIR;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
const errors = [], samples = [], oversizedRequests = [];
let deliberateInterruption = false, committed = 0, maxFullPages = 0;
page.on('pageerror', (error) => { if (!deliberateInterruption) errors.push(error.message); });
page.on('request', (request) => {
  if (request.url().includes('/api/projects/fs/') && request.postDataBuffer()?.length > 2 * 1024 * 1024) oversizedRequests.push(request.url());
});
const action = (name) => page.locator(`[data-action="${name}"]`).first();
const saved = () => page.waitForFunction(() => document.querySelector('.project-status')?.textContent.includes('Saved'));
const diagnostics = () => page.evaluate(async () => (await import(document.querySelector('script[type=module]').src)).workspaceDiagnostics());
async function sample(label) {
  await cdp.send('HeapProfiler.collectGarbage');
  const heap = await cdp.send('Runtime.getHeapUsage');
  const cache = await diagnostics(); maxFullPages = Math.max(maxFullPages, cache.fullPages);
  const result = { label, jsHeapUsedMiB: Number((heap.usedSize / 1048576).toFixed(2)), ...cache };
  samples.push(result); console.log(JSON.stringify(result)); return result;
}
const started = Date.now();
let sampling = Promise.resolve();
page.on('response', (response) => {
  if (/\/page\/[^/]+$/.test(response.url()) && response.request().method() === 'POST' && response.status() === 200) {
    committed++;
    if (committed % 200 === 0) sampling = sampling.then(() => sample(`ingested-${committed}`));
  }
});
async function waitCommits(count) {
  const deadline = Date.now() + 120000;
  while (committed < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(committed >= count, `Expected ${count} committed pages; got ${committed}`);
}
let projectId;
const manifest = async () => (await (await context.request.get(`${base}api/projects/fs/project/${projectId}/manifest`)).json()).manifest;
const resume = async () => { await action('open-jobs').click(); await action('resume-job').click(); };
try {
  await page.goto(base); await saved();
  await action('open-projects').click(); await page.locator('[data-field=new-backend]').selectOption('filesystem');
  await action('new-project').click();
  await page.waitForFunction(() => localStorage.getItem('folio.currentBackend') === 'filesystem'); await saved();
  projectId = await page.evaluate(() => localStorage.getItem('folio.currentProjectId'));
  await page.locator('[data-field=project-title]').fill('1,000-page synthetic acceptance'); await saved();
  await sample('empty');
  // Seed only lightweight source descriptors. Production job execution creates each page separately.
  await page.evaluate(async (id) => {
    const { createStorageAdapter } = await import('/core/storage-adapter.js');
    const { createIngestionJob } = await import('/core/ingestion.js');
    const adapter = createStorageAdapter('filesystem');
    const canvas = document.createElement('canvas'); canvas.width = 100; canvas.height = 140;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 100, 140);
    ctx.fillStyle = 'black'; ctx.font = '12px serif'; ctx.fillText('Volume fixture', 8, 30);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const asset = await adapter.stageSource(id, blob);
    const sources = Array.from({ length: 1000 }, (_, index) => ({ ...asset, kind: 'image', fileName: `Page ${index + 1}.png`,
      identity: `synthetic:${asset.sha256}:${index + 1}` }));
    await adapter.saveJob(id, createIngestionJob('images', sources, { syntheticAcceptance: true, requestedRange: [1, 1000] }));
  }, projectId);
  await resume(); await waitCommits(5); await action('pause-ingestion').click();
  await page.waitForFunction(() => !document.querySelector('.busy-overlay')); await saved();
  await sample('paused');
  const pauseCount = (await manifest()).pageRefs.length;
  assert.ok(pauseCount >= 5 && pauseCount < 1000);
  await resume(); await waitCommits(Math.min(999, pauseCount + 10));
  deliberateInterruption = true;
  await page.reload(); await saved();
  deliberateInterruption = false;
  await sample('after-interruption-reload');
  await resume();
  await page.waitForFunction(() => !document.querySelector('.busy-overlay'), null, { timeout: 600000 });
  await saved(); await sampling;
  const finish = await sample('completed');
  const before = await manifest();
  assert.equal(before.pageRefs.length, 1000);
  assert.equal(new Set(before.pageRefs.map((ref) => ref.id)).size, 1000);
  assert.equal(new Set(before.pageRefs.map((ref) => ref.sourceIdentity)).size, 1000);
  const jobs = (await (await context.request.get(`${base}api/projects/fs/project/${projectId}/jobs`)).json()).jobs;
  assert.equal(jobs[0].state, 'completed'); assert.equal(jobs[0].completedCount, 1000);
  assert.ok(finish.fullPages <= 4);
  const directory = path.join(process.env.FOLIO_PROJECTS_ROOT, createHash('sha256').update(projectId).digest('hex') + '.folio');
  const recordsBefore = new Map(await Promise.all(before.pageRefs.map(async (ref) => [ref.id, { ref, modified: (await stat(path.join(directory, ref.path))).mtimeMs }])));
  for (const index of [999, 0, 513, 37, 900, 121, 750, 250, ...Array.from({ length: 40 }, (_, i) => (i * 43) % 1000)]) {
    const ref = before.pageRefs[index];
    await page.locator(`[data-action=select-page][data-page-id="${ref.id}"]`).click();
    await page.waitForFunction((id) => document.querySelector('.page-row.selected')?.dataset.pageId === id, ref.id);
    const cache = await diagnostics(); maxFullPages = Math.max(maxFullPages, cache.fullPages); assert.ok(cache.fullPages <= 4);
  }
  await sample('after-random-traversal');
  const editedId = (await diagnostics()).selectedPageId;
  await page.getByRole('button', { name: 'Sources', exact: true }).click();
  await page.locator('[data-field=page-notes]').fill('Only this page should change.'); await saved();
  const after = await manifest();
  let unchanged = 0;
  for (const ref of after.pageRefs) {
    if (ref.id === editedId) { assert.notEqual(ref.path, recordsBefore.get(ref.id).ref.path); continue; }
    assert.deepEqual(ref, recordsBefore.get(ref.id).ref);
    assert.equal((await stat(path.join(directory, ref.path))).mtimeMs, recordsBefore.get(ref.id).modified); unchanged++;
  }
  assert.equal(unchanged, 999);
  const manifestBytes = (await readFile(path.join(directory, 'project.json'))).length;
  const assetCount = (await readdir(path.join(directory, 'sources'))).length;
  const pageRecords = (await readdir(path.join(directory, 'pages'))).length;
  assert.equal(assetCount, 1); assert.equal(pageRecords, 1001); assert.ok(manifestBytes < 2 * 1024 * 1024);
  await page.screenshot({ path: path.join(output, 'volume-desktop.png'), fullPage: false });
  assert.deepEqual(errors, []); assert.deepEqual(oversizedRequests, []);
  const result = { pages: 1000, committedPageRecords: 1000, retainedPageVersions: pageRecords, sourceAssets: assetCount,
    manifestBytes, unchangedOtherPages: unchanged, maxFullPages, pauseCount, interruptionResume: 'PASS',
    seconds: Number(((Date.now() - started) / 1000).toFixed(2)), samples,
    memoryScope: 'Measured Chromium JS heap after collection; not total browser process memory.' };
  await writeFile(path.join(output, 'volume-browser-results.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ committed, errors, visible: (await page.locator('body').innerText()).slice(-1600) }));
  await page.screenshot({ path: path.join(output, 'volume-failure.png') }).catch(() => {});
  throw error;
} finally { await browser.close(); }
