import { buildReviewQueue } from './evidence.js';
import { validateBridgeHistory } from './capture-bridge.js';

export function pageStub(ref) {
  return { id: ref.id, label: ref.label, _summary: ref, _unloaded: true,
    image: {}, regions: [], ocrRuns: [], canonicalRevisions: [],
    source: { importIdentity: ref.sourceIdentity || '' } };
}

function metadataOf(project) {
  const { pages, ...metadata } = project;
  return metadata;
}
function stableJson(value) {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]])) : entry);
}
async function fingerprint(value) {
  const bytes = new TextEncoder().encode(stableJson(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return { hash: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join(''), bytes: bytes.length };
}

export class FilesystemSession {
  constructor(adapter, manifest, { maxPages = 4, maxBytes = 64 * 1024 * 1024 } = {}) {
    this.adapter = adapter;
    this.backend = 'filesystem';
    this.maxPages = Math.max(1, Math.min(8, maxPages));
    this.maxBytes = maxBytes;
    this.cache = new Map();
    this.baselines = new Map();
    this.refs = new Map(manifest.pageRefs.map((ref) => [ref.id, ref]));
    this.revision = manifest.storage.revision || 0;
    const { pageRefs, storage, locationLabel, ...metadata } = manifest;
    if (Object.hasOwn(metadata, 'captureBridge')) metadata.captureBridge = validateBridgeHistory(metadata.captureBridge);
    this.project = { ...metadata, pages: pageRefs.map(pageStub) };
    this.metadata = stableJson(metadataOf(this.project));
    this.order = JSON.stringify(pageRefs.map((ref) => ref.id));
    this.pinned = null;
    this.loading = new Map();
  }
  static async open(adapter, id, options) { return new FilesystemSession(adapter, await adapter.loadManifest(id), options); }
  metrics() {
    return { fullPages: this.project.pages.filter((page) => !page._unloaded).length,
      cachePages: this.cache.size, cacheBytes: [...this.cache.values()].reduce((sum, entry) => sum + entry.bytes, 0),
      pageSummaries: this.project.pages.length, maxPages: this.maxPages, maxBytes: this.maxBytes };
  }
  async loadPage(id) {
    if (this.loading.has(id)) return this.loading.get(id);
    const cached = this.project.pages.find((page) => page.id === id);
    if (!cached) throw new Error('This page is no longer in the project.');
    if (!cached._unloaded) { this.touch(cached); return cached; }
    const operation = (async () => {
      const page = await this.adapter.loadPage(this.project.id, id);
      if (page.id !== id) throw new Error('Page identity mismatch.');
      const mark = await fingerprint(page);
      this.baselines.set(id, mark.hash);
      this.cache.set(id, { page, bytes: mark.bytes, clean: true, runIds: new Set((page.ocrRuns || []).map((run) => run.id)) });
      const index = this.project.pages.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error('Page was removed while loading.');
      this.project.pages[index] = page;
      this.evict(id);
      return page;
    })();
    this.loading.set(id, operation);
    try { return await operation; } finally { this.loading.delete(id); }
  }
  touch(page) {
    const entry = this.cache.get(page.id);
    if (entry) { this.cache.delete(page.id); this.cache.set(page.id, entry); }
  }
  markDirty() {
    // Never evict potentially edited records until the store has drained its save revision.
    for (const entry of this.cache.values()) entry.clean = false;
  }
  evict(keep = this.pinned) {
    for (const [id, entry] of this.cache) {
      const bytes = [...this.cache.values()].reduce((sum, value) => sum + value.bytes, 0);
      if (this.cache.size <= this.maxPages && bytes <= this.maxBytes) break;
      if (!entry.clean || id === keep || id === this.pinned) continue;
      const index = this.project.pages.findIndex((page) => page.id === id);
      if (index >= 0) this.project.pages[index] = pageStub(this.refs.get(id));
      this.cache.delete(id);
      this.baselines.delete(id);
    }
  }
  async persist(snapshot) {
    if (snapshot.id !== this.project.id) throw new Error('Filesystem session identity mismatch.');
    for (const page of snapshot.pages) {
      if (page._unloaded) continue;
      const mark = await fingerprint(page);
      if (this.baselines.get(page.id) !== mark.hash) {
        // Runs are independently immutable, including those staged before a failed page commit.
        const known = this.cache.get(page.id)?.runIds || new Set();
        for (const run of page.ocrRuns || []) if (!known.has(run.id)) await this.adapter.writeEvidence(snapshot.id, page.id, run);
        let result;
        try { result = await this.adapter.commitPage(snapshot.id, page, this.revision); }
        catch (error) {
          // A lost response may follow a successful commit. Reconcile only identical canonical JSON intent.
          const manifest = await this.adapter.loadManifest(snapshot.id).catch(() => null);
          if (!manifest || manifest.storage.revision !== this.revision + 1 || !manifest.pageRefs.some((ref) => ref.id === page.id)) throw error;
          const saved = await this.adapter.loadPage(snapshot.id, page.id);
          if ((await fingerprint(saved)).hash !== mark.hash) throw error;
          result = { revision: manifest.storage.revision, pageRef: manifest.pageRefs.find((ref) => ref.id === page.id) };
        }
        this.revision = result.revision;
        this.refs.set(page.id, result.pageRef);
        this.baselines.set(page.id, mark.hash);
      }
      const live = this.project.pages.find((item) => item.id === page.id);
      const clean = live && (await fingerprint(live)).hash === mark.hash;
      this.cache.set(page.id, { page: live, bytes: mark.bytes, clean, runIds: new Set((page.ocrRuns || []).map((run) => run.id)) });
    }
    const metadata = metadataOf(snapshot);
    const order = snapshot.pages.map((page) => page.id);
    // updatedAt is a local save timestamp; metadata commits remain small even for 1,000 pages.
    if (stableJson(metadata) !== this.metadata || JSON.stringify(order) !== this.order) {
      let manifest;
      try { manifest = await this.adapter.commitMetadata(snapshot.id, metadata, order, this.revision); }
      catch (error) {
        manifest = await this.adapter.loadManifest(snapshot.id).catch(() => null);
        if (!manifest || manifest.storage.revision !== this.revision + 1
          || JSON.stringify(manifest.pageRefs.map((ref) => ref.id)) !== JSON.stringify(order)
          || ['title', 'settings', 'metadata', 'captureBridge'].some((key) => stableJson(manifest[key]) !== stableJson(metadata[key]))) throw error;
      }
      this.revision = manifest.storage.revision;
      this.metadata = stableJson(metadata);
      this.order = JSON.stringify(order);
      this.refs = new Map(manifest.pageRefs.map((ref) => [ref.id, ref]));
    }
    for (const id of this.cache.keys()) if (!order.includes(id)) { this.cache.delete(id); this.baselines.delete(id); }
    this.evict();
  }
  stats() {
    return this.project.pages.reduce((result, page) => {
      const summary = page._unloaded ? page._summary : {
        regions: page.regions.length, verified: page.regions.filter((r) => r.verified).length,
        review: buildReviewQueue({ ...this.project, pages: [page] }).length };
      for (const key of ['regions', 'verified', 'review']) result[key] += summary[key] || 0;
      return result;
    }, { regions: 0, verified: 0, review: 0 });
  }
  reviewPosition(pageId, regionId) {
    let preceding = 0;
    for (const page of this.project.pages) {
      const queue = page._unloaded ? null : buildReviewQueue({ ...this.project, pages: [page] });
      if (page.id === pageId) {
        const index = queue?.findIndex((entry) => entry.regionId === regionId) ?? -1;
        return index < 0 ? -1 : preceding + index;
      }
      preceding += queue ? queue.length : page._summary.review || 0;
    }
    return -1;
  }
  async reviewTarget(pageId, regionId, direction) {
    const step = direction < 0 ? -1 : 1;
    const pages = this.project.pages;
    const start = Math.max(0, pages.findIndex((page) => page.id === pageId));
    for (let offset = 0; offset <= pages.length; offset += 1) {
      const stub = pages[(start + step * offset + pages.length) % pages.length];
      if (!stub || (stub._unloaded && !stub._summary.review)) continue;
      const page = await this.loadPage(stub.id);
      const queue = buildReviewQueue({ ...this.project, pages: [page] });
      const current = queue.findIndex((entry) => entry.regionId === regionId);
      const target = offset === 0 && current >= 0 ? queue[current + step] : (step > 0 ? queue[0] : queue.at(-1));
      if (target) return target;
    }
    return null;
  }
  async exportRescue(format) {
    return this.adapter.exportRescue(this.project.id, { format, metadata: metadataOf(this.project),
      order: this.project.pages.map((page) => page.id), overrides: this.project.pages.filter((page) => !page._unloaded) });
  }
}
