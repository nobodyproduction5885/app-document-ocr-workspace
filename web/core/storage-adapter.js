import {
  deleteProject as deleteIndexedProject,
  listProjects as listIndexedProjects,
  loadProject as loadIndexedProject,
  saveProject as saveIndexedProject
} from './storage.js';

export const STORAGE_BACKENDS = Object.freeze({
  indexeddb: 'indexeddb',
  filesystem: 'filesystem'
});

function requireProjectId(projectOrId) {
  const id = typeof projectOrId === 'string' ? projectOrId : projectOrId?.id;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(String(id))) {
    throw new Error('A valid Folio project ID is required.');
  }
  return String(id);
}

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Storage request failed (${response.status}).`);
  return payload;
}

export function createIndexedDbStorageAdapter() {
  return Object.freeze({
    id: STORAGE_BACKENDS.indexeddb,
    durableDirectory: false,
    saveProject: (project) => saveIndexedProject(project),
    loadProject: (id) => loadIndexedProject(requireProjectId(id)),
    listProjects: () => listIndexedProjects(),
    deleteProject: (id) => deleteIndexedProject(requireProjectId(id)),
    async listJobs() { return []; },
    async loadJob() { return null; },
    async saveJob() { throw new Error('Resumable ingestion jobs require a filesystem-backed Folio project.'); },
    async recoveryScan() { return { temporaryMembers: [], incompleteJobs: [] }; }
  });
}

export function createFilesystemStorageAdapter({ fetchImpl = globalThis.fetch, baseUrl = '/api/projects/fs' } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Filesystem storage requires fetch support.');
  const request = (suffix, options = {}) => fetchJson(fetchImpl, `${baseUrl}${suffix}`, options);
  const jsonOptions = (method, body) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const path = (id) => `/project/${encodeURIComponent(requireProjectId(id))}`;
  return Object.freeze({
    id: STORAGE_BACKENDS.filesystem,
    durableDirectory: true,
    async saveProject(project) {
      requireProjectId(project);
      return request('/save', jsonOptions('POST', { project }));
    },
    async loadProject(id) {
      const { manifest } = await request(`${path(id)}/manifest`);
      const { pageRefs, storage, locationLabel, ...project } = manifest;
      project.pages = [];
      for (const ref of pageRefs) project.pages.push((await request(`${path(id)}/page/${encodeURIComponent(requireProjectId(ref.id))}`)).page);
      return project;
    },
    async listProjects() {
      return (await request('/projects')).projects || [];
    },
    async deleteProject(id) {
      return request(`/project/${encodeURIComponent(requireProjectId(id))}`, jsonOptions('DELETE', { confirmation: id }));
    },
    async createProject(project) { return (await request('/create', jsonOptions('POST', { project }))).manifest; },
    async loadManifest(id) { return (await request(`${path(id)}/manifest`)).manifest; },
    async loadPage(id, pageId) { return (await request(`${path(id)}/page/${encodeURIComponent(requireProjectId(pageId))}`)).page; },
    commitPage(id, page, revision) { return request(`${path(id)}/page/${encodeURIComponent(requireProjectId(page.id))}`, jsonOptions('POST', { page, revision })); },
    async commitMetadata(id, metadata, order, revision) { return (await request(`${path(id)}/metadata`, jsonOptions('POST', { metadata, order, revision }))).manifest; },
    writeEvidence(id, pageId, run) { return request(`${path(id)}/page/${encodeURIComponent(requireProjectId(pageId))}/evidence`, jsonOptions('POST', { run })); },
    checkpoint(id) { return request(`${path(id)}/checkpoint`, jsonOptions('POST', {})); },
    rebuildIndex(id) { return request(`${path(id)}/rebuild`, jsonOptions('POST', {})); },
    recoverPrevious(id) { return request(`${path(id)}/recover`, jsonOptions('POST', { confirmation: id })); },
    async stageSource(id, blob) {
      return (await request(`${path(id)}/source`, { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob })).source;
    },
    async readSource(id, digest) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid source fingerprint.');
      const response = await fetchImpl(`${baseUrl}${path(id)}/source/${digest}`);
      if (!response.ok) throw new Error('Unable to read the saved ingestion source.');
      return response.blob();
    },
    async exportRescue(id, options) {
      const response = await fetchImpl(`${baseUrl}${path(id)}/export`, jsonOptions('POST', options));
      if (!response.ok) throw new Error('Rescue export failed. Check project integrity and export size.');
      return response.blob();
    },
    async saveJob(projectId, job) {
      return (await request(`/project/${encodeURIComponent(requireProjectId(projectId))}/jobs`, jsonOptions('POST', { job }))).job;
    },
    async loadJob(projectId, jobId) {
      const project = encodeURIComponent(requireProjectId(projectId));
      const job = encodeURIComponent(requireProjectId(jobId));
      return (await request(`/project/${project}/job/${job}`)).job;
    },
    async listJobs(projectId) {
      return (await request(`/project/${encodeURIComponent(requireProjectId(projectId))}/jobs`)).jobs || [];
    },
    async recoveryScan(projectId) {
      return request(`/project/${encodeURIComponent(requireProjectId(projectId))}/recovery`);
    }
  });
}

export function createStorageAdapter(kind = STORAGE_BACKENDS.indexeddb, options = {}) {
  if (kind === STORAGE_BACKENDS.indexeddb) return createIndexedDbStorageAdapter();
  if (kind === STORAGE_BACKENDS.filesystem) return createFilesystemStorageAdapter(options);
  throw new Error(`Unsupported Folio storage backend: ${kind}`);
}
