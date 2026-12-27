const CACHE = 'folio-shell-v9';
const SHELL = [
  '/', '/index.html', '/styles.css?v=folio-shell-v5', '/theme-init.js', '/app.js?v=folio-shell-v5', '/manifest.webmanifest',
  '/assets/icon.svg', '/assets/demo-page.svg', '/ui/icons.js',
  '/core/archive.js', '/core/batch.js', '/core/bhl.js', '/core/evidence.js', '/core/exporters.js', '/core/layout.js',
  '/core/model.js', '/core/ocr.js', '/core/ocr-engine.js', '/core/ocr-batch.js', '/core/ocr-job.js', '/core/ocr-metadata.js', '/core/ocr-consensus.js', '/core/ocr-evaluation.js', '/core/pdf.js', '/core/preprocess.js', '/core/runtime.js',
  '/core/geometry.js', '/core/recovery.js', '/core/revisions.js',
  '/core/capture-contract.js', '/core/capture-bridge.js', '/ui/capture-bridge.js',
  '/core/settings.js', '/core/storage-adapter.js', '/core/filesystem-session.js', '/core/filesystem-workflows.js', '/core/ingestion.js', '/core/storage.js', '/core/store.js', '/core/utils.js',
  '/core/evidence/apply.js', '/core/evidence/decisions.js', '/core/evidence/match.js',
  '/core/evidence/review.js', '/core/evidence/run-record.js', '/core/evidence/shared.js',
  '/core/model/constants.js', '/core/model/factories.js', '/core/model/ocr-run.js',
  '/core/model/primitives.js', '/core/model/project.js', '/core/model/region.js'
];

self.addEventListener('install', (event) => event.waitUntil(
  caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
));

self.addEventListener('activate', (event) => event.waitUntil(
  caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim())
));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(event.request, response.clone());
      }
      return response;
    } catch {
      const match = await caches.match(event.request);
      if (match) return match;
      if (event.request.mode === 'navigate') return (await caches.match('/index.html')) || Response.error();
      return Response.error();
    }
  })());
});
