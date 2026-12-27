// Optional application-scoped regression gate. Requires Playwright 1.62.1
// already available to the operator; it never installs a browser or package.
// FOLIO_BASE_URL must identify a running, disposable loopback Folio instance.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const moduleId = process.env.FOLIO_PLAYWRIGHT_MODULE;
const { chromium } = await import(moduleId ? pathToFileURL(moduleId).href : 'playwright');
const url = new URL(process.env.FOLIO_BASE_URL || 'http://127.0.0.1:4318/');
if (url.hostname !== '127.0.0.1') throw new Error('Browser regression acceptance requires a loopback server.');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const action = (name) => page.locator(`[data-action="${name}"]`).first();
const waitSaved = () => page.waitForFunction(() => document.querySelector('.project-status')?.textContent.includes('Saved'));
const snapshot = () => page.evaluate(async () => {
  const storage = await import('/core/storage.js');
  return storage.loadProject(storage.getCurrentProjectId());
});
const closeDialog = async () => { if (await page.locator('[role=dialog]').count()) await action('close-dialog').click(); };

try {
  await page.goto(url.href);
  await waitSaved();
  await action('load-demo').click();
  await page.waitForFunction(() => document.querySelectorAll('.page-row').length === 2);
  await waitSaved();
  await page.getByRole('button', { name: /^Evidence/ }).click();
  const before = await snapshot();
  page.once('dialog', (dialog) => dialog.dismiss());
  await action('restore-ocr-run').click();
  assert.deepEqual((await snapshot()).pages, before.pages, 'Cancel must not mutate canonical or evidence state.');
  page.once('dialog', (dialog) => dialog.accept());
  await action('restore-ocr-run').click();
  await page.waitForFunction(() => document.querySelector('[data-action=restore-canonical-revision]'));
  await waitSaved();
  assert.equal((await snapshot()).pages[0].canonicalRevisions.length, 1);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const sheet = document.querySelector('[data-page-sheet]')?.getBoundingClientRect();
    return sheet && sheet.left >= 0 && sheet.right <= innerWidth;
  });
  const tabs = await page.locator('.panel-tab').evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
  }));
  assert.equal(tabs.length, 4);
  assert.ok(tabs.every((tab) => tab.top === tabs[0].top && tab.left >= 0 && tab.right <= 390 && tab.bottom <= 844));
  // Every tab must remain keyboard-operable on the narrow surface.
  await page.getByRole('button', { name: 'Inspector', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.ok(await page.locator('.inspector').isVisible());
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Retain an actual redo entry, then prove shifted shortcuts cannot bypass recovery.
  await page.locator('.project-status').click();
  await page.keyboard.press('Control+z'); await waitSaved();
  const beforeBlockedRedo = await snapshot();
  await page.evaluate(() => {
    window.folioOriginalPut = IDBObjectStore.prototype.put;
    window.folioFailSave = true;
    IDBObjectStore.prototype.put = function(value, ...rest) {
      if (window.folioFailSave) throw new DOMException('Private diagnostic must not appear', 'QuotaExceededError');
      return window.folioOriginalPut.call(this, value, ...rest);
    };
  });
  await page.locator('[data-field=project-title]').fill('Pending keyboard correction');
  await page.waitForFunction(() => document.querySelector('.project-status')?.textContent === 'Save failed');
  await page.locator('.project-status').click();
  await page.keyboard.press('Control+Shift+z');
  await action('open-export').click();
  const blockedDownloadPromise = page.waitForEvent('download');
  await page.locator('[data-action=export-format][data-format=json]').click();
  const blockedDownload = await blockedDownloadPromise;
  const blockedChunks = []; for await (const chunk of await blockedDownload.createReadStream()) blockedChunks.push(chunk);
  const blockedState = JSON.parse(Buffer.concat(blockedChunks).toString('utf8'));
  assert.deepEqual(blockedState.pages, beforeBlockedRedo.pages, 'Shifted redo must stay blocked during save failure.');
  await closeDialog();
  await page.evaluate(() => { window.folioFailSave = false; });
  await action('retry-save').click(); await waitSaved();

  const oldId = (await snapshot()).id;
  await action('open-projects').click();
  await action('new-project').click();
  await page.waitForFunction((id) => localStorage.getItem('folio.currentProjectId') !== id, oldId);
  await waitSaved();
  await page.evaluate(() => { window.folioFailSave = true; });
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 600;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 400, 600);
    ctx.fillStyle = 'black'; ctx.font = '24px serif'; ctx.fillText('Rescuable source', 30, 60);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await action('open-import').click();
  await page.locator('[data-file-input]').setInputFiles(['first', 'later'].map((name) => ({
    name: `${name}.png`, mimeType: 'image/png', buffer: Buffer.from(png, 'base64')
  })));
  await page.waitForFunction(() => !document.querySelector('.busy-overlay'));
  await closeDialog();
  const pending = await page.locator('[data-batch-summary]').textContent();
  assert.match(pending, /0 pages saved.*1 pending durability.*1 remaining/);
  assert.equal(await page.locator('.page-row').count(), 1);
  assert.ok(await action('delete-page').isDisabled());
  assert.doesNotMatch(await page.locator('.save-recovery').textContent(), /Private diagnostic/);
  await action('open-settings').click();
  await page.locator('[data-field=settings-title]').fill('Recoverable settings correction');
  await action('save-settings').click();
  await page.waitForFunction(() => !document.querySelector('[role=dialog]'));
  assert.ok(await page.locator('.save-recovery').isVisible());
  assert.doesNotMatch(await page.locator('body').textContent(), /Project settings saved/);
  await action('open-export').click();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('[data-action=export-format][data-format=json]').click();
  const download = await downloadPromise;
  const chunks = []; for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const rescued = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(rescued.pages.length, 1);
  assert.equal(rescued.title, 'Recoverable settings correction');
  await closeDialog();
  await page.evaluate(() => { window.folioFailSave = false; });
  await action('retry-save').click(); await waitSaved();
  assert.match(await page.locator('[data-batch-summary]').textContent(), /1 page saved.*1 remaining/);
  assert.deepEqual((await snapshot()).pages.map((entry) => entry.id), rescued.pages.map((entry) => entry.id));
  await page.reload(); await waitSaved();
  assert.equal((await snapshot()).pages.length, 1);
  assert.equal((await snapshot()).title, 'Recoverable settings correction');
  assert.deepEqual(errors, []);
  console.log('PASS: native cancel/confirm, durable revisions, narrow canvas and four keyboard tabs, pending batch, sanitized error, export rescue, retry, IndexedDB reload.');
} finally {
  await browser.close();
}
