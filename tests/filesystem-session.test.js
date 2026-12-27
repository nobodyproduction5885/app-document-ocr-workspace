import test from 'node:test';
import assert from 'node:assert/strict';
import { FilesystemSession } from '../web/core/filesystem-session.js';
import { createProject, createPage, normalizeProject } from '../web/core/model.js';
import { createWorkspaceStore } from '../web/core/store.js';
import { createIngestionJob, runIngestionJob } from '../web/core/ingestion.js';
import { migrateToFilesystem } from '../web/core/filesystem-workflows.js';

function fixture(count = 10) {
  const project = createProject('Session test');
  const pages = new Map(Array.from({ length: count }, (_, index) => {
    const page = createPage({ label: `Page ${index}`, imageDataUrl: 'data:image/png;base64,AA==', width: 10, height: 20,
      source: { importIdentity: `fixture:${index}` }, regions: [{ id: `r-${index}`, text: `Text ${index}`, confidence: 40 }] });
    page.id = `page-${index}`;
    return [page.id, page];
  }));
  let manifest = { ...project, pages: undefined, storage: { revision: 1 }, pageRefs: [...pages.values()].map((page) => ({
    id: page.id, label: page.label, regions: 1, review: 1, verified: 0, sourceIdentity: page.source.importIdentity })) };
  delete manifest.pages;
  const calls = [];
  const adapter = {
    async loadManifest() { return structuredClone(manifest); },
    async loadPage(_id, id) { calls.push(['read', id]); return structuredClone(pages.get(id)); },
    async writeEvidence(_id, pageId, run) { calls.push(['evidence', pageId, run.id]); },
    async commitPage(_id, page, revision) {
      assert.equal(revision, manifest.storage.revision);
      calls.push(['page', page.id]); pages.set(page.id, structuredClone(page));
      manifest.storage.revision += 1;
      let ref = manifest.pageRefs.find((ref) => ref.id === page.id);
      if (!ref) { ref = { id: page.id, label: page.label }; manifest.pageRefs.push(ref); }
      return { revision: manifest.storage.revision, pageRef: ref };
    },
    async commitMetadata(_id, metadata, order, revision) {
      assert.equal(revision, manifest.storage.revision);
      calls.push(['metadata']);
      manifest = { ...manifest, ...metadata, pageRefs: order.map((id) => manifest.pageRefs.find((ref) => ref.id === id)), storage: { revision: revision + 1 } };
      return structuredClone(manifest);
    },
    async exportRescue(_id, options) { return options; }
  };
  return { project, pages, adapter, calls };
}

test('1,000 summaries traverse with at most four cached full page records', async () => {
  const f = fixture(1000);
  const session = await FilesystemSession.open(f.adapter, f.project.id);
  assert.equal(session.metrics().fullPages, 0);
  for (const id of ['page-999', 'page-0', 'page-513', ...Array.from({ length: 45 }, (_, i) => `page-${i * 17}`)]) {
    session.pinned = id;
    assert.equal((await session.loadPage(id)).id, id);
    session.evict();
    assert.ok(session.metrics().fullPages <= 4);
  }
  assert.equal(session.metrics().pageSummaries, 1000);
  assert.equal(session.stats().regions, 1000);
  assert.equal(session.stats().review, 1000);
  await session.loadPage('page-999');
  assert.equal(session.reviewPosition('page-999', 'r-999'), 999);
  assert.equal(session.reviewPosition('page-999', 'missing'), -1);
});

test('one-page edit commits only that page and bounded metadata', async () => {
  const f = fixture(1000);
  const session = await FilesystemSession.open(f.adapter, f.project.id);
  const page = await session.loadPage('page-512');
  page.regions[0].text = 'authoritative correction';
  session.markDirty();
  await session.persist(structuredClone(session.project));
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'page'), [['page', 'page-512']]);
  assert.equal(f.pages.get('page-511').regions[0].text, 'Text 511');
  await session.persist(structuredClone(session.project));
  assert.equal(f.calls.filter(([kind]) => kind === 'page').length, 1);
});

test('dirty pages remain rescuable after page commit failure and retry', async () => {
  const f = fixture(); const session = await FilesystemSession.open(f.adapter, f.project.id, { maxPages: 1 });
  const page = await session.loadPage('page-0'); page.notes = 'pending'; session.markDirty();
  const commit = f.adapter.commitPage;
  f.adapter.commitPage = async () => { throw new Error('simulated write failure'); };
  await assert.rejects(() => session.persist(structuredClone(session.project)));
  await session.loadPage('page-1');
  assert.equal(session.project.pages.find((p) => p.id === 'page-0').notes, 'pending');
  assert.equal((await session.exportRescue('json')).overrides.find((p) => p.id === 'page-0').notes, 'pending');
  f.adapter.commitPage = commit;
  await session.persist(structuredClone(session.project));
  assert.equal(f.pages.get('page-0').notes, 'pending');
});

test('lost page commit response reconciles only identical committed intent', async () => {
  const f = fixture(); const session = await FilesystemSession.open(f.adapter, f.project.id);
  (await session.loadPage('page-0')).notes = 'persisted';
  const commit = f.adapter.commitPage;
  f.adapter.commitPage = async (...args) => {
    await commit(...args);
    // Python stores sorted object keys, independently of browser insertion order.
    const saved = f.pages.get(args[1].id);
    f.pages.set(saved.id, Object.fromEntries(Object.entries(saved).reverse()));
    throw new Error('lost response');
  };
  await session.persist(structuredClone(session.project));
  assert.equal(f.calls.filter(([kind]) => kind === 'page').length, 1);
});

test('older save completion cannot mark newer cached page edits clean', async () => {
  const f = fixture(); const session = await FilesystemSession.open(f.adapter, f.project.id);
  const page = await session.loadPage('page-0'); page.notes = 'first'; session.markDirty();
  const snapshot = structuredClone(session.project); page.notes = 'newer';
  await session.persist(snapshot);
  assert.equal(session.cache.get(page.id).clean, false);
  await session.persist(structuredClone(session.project));
  assert.equal(f.pages.get(page.id).notes, 'newer');
});

test('review navigation loads target pages on demand and wraps', async () => {
  const f = fixture(10); const session = await FilesystemSession.open(f.adapter, f.project.id);
  const target = await session.reviewTarget('page-0', 'r-0', 1);
  assert.equal(target.pageId, 'page-1');
  assert.equal((await session.reviewTarget('page-0', 'r-0', -1)).pageId, 'page-9');
  assert.ok(session.metrics().fullPages <= 4);
});

test('filesystem undo restores canonical state while retaining immutable evidence', async () => {
  const f = fixture(1); const session = await FilesystemSession.open(f.adapter, f.project.id);
  const page = await session.loadPage('page-0');
  const store = createWorkspaceStore(session.project, { persistProject: (p) => session.persist(p), preserveEvidence: () => true });
  store.recordPageHistory(page.id); page.ocrRuns.push({ id: 'new-run', text: 'evidence' }); page.notes = 'new';
  store.undo();
  assert.equal(page.notes, ''); assert.equal(page.ocrRuns[0].text, 'evidence');
  await store.saveNow();
});

test('durable ingestion pause and restart skip completed source fingerprints', async () => {
  const sources = Array.from({ length: 6 }, (_, i) => ({ identity: `source:${i}`, sha256: `${i}` }));
  let durable; const pages = new Map(); const control = {}; let produced = 0;
  const deps = { saveJob: async (job) => { durable = structuredClone(job); }, findCommitted: (id) => pages.get(id),
    produce: async (source) => { produced += 1; return { id: source.identity }; },
    commitPage: async (page, source) => { pages.set(source.identity, page); return page; }, control,
    onProgress: (job) => { if (job.completed.length === 2) control.pause = true; } };
  await runIngestionJob(createIngestionJob('images', sources), deps);
  assert.equal(durable.state, 'paused'); assert.equal(pages.size, 2);
  await runIngestionJob(durable, { ...deps, control: {}, onProgress: () => {} });
  assert.equal(durable.state, 'completed'); assert.equal(produced, 6); assert.equal(pages.size, 6);
});

test('interruption after durable page but before job checkpoint resumes without duplicates', async () => {
  const job = createIngestionJob('pdf', [{ identity: 'pdf:hash:1' }]);
  let durable; const pages = new Map(); let fail = true;
  const deps = { saveJob: async (record) => { if (fail && record.completed.length) throw new Error('checkpoint interrupted'); durable = structuredClone(record); },
    findCommitted: (id) => pages.get(id), produce: async () => ({ id: 'page-1' }),
    commitPage: async (page, source) => { assert.equal(pages.size, 0); pages.set(source.identity, page); return page; } };
  await assert.rejects(() => runIngestionJob(job, deps));
  assert.equal(pages.size, 1); assert.equal(durable.completed.length, 0);
  fail = false; await runIngestionJob(durable, deps);
  assert.equal(pages.size, 1); assert.equal(durable.state, 'completed');
});

test('failed source retry counts, cancellation, and durability stop are explicit', async () => {
  const job = createIngestionJob('bhl', [{ identity: 'bhl:1' }, { identity: 'bhl:2' }]);
  const deps = { saveJob: async () => {}, findCommitted: () => null, produce: async () => { throw new Error('upstream'); }, commitPage: async () => {} };
  await runIngestionJob(job, deps); await runIngestionJob(job, deps);
  assert.equal(job.state, 'failed'); assert.equal(job.failed[0].retries, 2);
  await runIngestionJob(job, { ...deps, control: { cancel: true } });
  assert.equal(job.state, 'canceled'); assert.equal(job.cancellation, true);
  await assert.rejects(() => runIngestionJob(job, deps), /Canceled/);
  const second = createIngestionJob('images', [{ identity: 'a' }, { identity: 'b' }]); let produced = 0;
  await assert.rejects(() => runIngestionJob(second, { ...deps, produce: async () => { produced++; return {}; }, commitPage: async () => { throw new Error('disk'); } }));
  assert.equal(produced, 1); assert.equal(second.cursor, 0);
});

test('failed migration preserves original project and a recoverable checkpoint', async () => {
  const f = fixture(2); const original = { ...f.project, pages: [...f.pages.values()] }; const before = structuredClone(original);
  const checkpoints = new Map();
  const indexeddb = { saveProject: async (p) => checkpoints.set(p.id, structuredClone(p)), loadProject: async (id) => checkpoints.get(id) };
  const filesystem = { ...f.adapter, listProjects: async () => [], createProject: async () => {}, saveJob: async () => {}, checkpoint: async () => {} };
  filesystem.commitPage = async () => { throw new Error('disk full'); };
  // Empty destination manifest allows the first page attempt to exercise the failure.
  filesystem.loadManifest = async () => ({ ...f.project, storage: { revision: 1 }, pageRefs: [] });
  await assert.rejects(() => migrateToFilesystem(original, { filesystem, indexeddb }));
  assert.deepEqual(original, before);
  assert.deepEqual([...checkpoints.values()][0].pages, before.pages);
});

test('portable migration never invents preprocessing provenance or rewrites existing alternatives', async () => {
  const { createOcrRun, applyOcrRun } = await import('../web/core/evidence.js');
  const { preserveCanonicalRevision } = await import('../web/core/revisions.js');
  const project = createProject('Migration evidence');
  const page = createPage({ imageDataUrl: 'data:image/png;base64,AA==', width: 100, height: 100,
    regions: [{ text: 'User correction', bbox: { x: 1, y: 1, w: 50, h: 10 } }] });
  project.pages.push(page);
  const run = createOcrRun({ text: 'OCR reading', regions: [{ text: 'OCR reading', bbox: { x: 1, y: 1, w: 50, h: 10 } }] });
  applyOcrRun(page, run); preserveCanonicalRevision(page, run, 'before-edit');
  const reloaded = normalizeProject(JSON.parse(JSON.stringify(project)));
  assert.deepEqual(reloaded.pages[0].ocrRuns, page.ocrRuns);
  assert.deepEqual(reloaded.pages[0].canonicalRevisions, page.canonicalRevisions);
  assert.deepEqual(reloaded.pages[0].regions, page.regions);
});


test('partially staged source sets cannot be mistaken for completed ingestion', async () => {
  const job = createIngestionJob('images', [], { stagingComplete: false, requestedFiles: ['remaining.png'] });
  await runIngestionJob(job, { saveJob: async () => {}, findCommitted: () => null,
    produce: async () => { throw new Error('not staged'); }, commitPage: async () => {} });
  assert.equal(job.state, 'paused');
  assert.match(job.lastError, /Select/);
});
