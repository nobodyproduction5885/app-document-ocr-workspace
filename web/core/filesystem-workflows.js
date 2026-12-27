import { createPage, createProject } from './model.js';
import { blobToDataUrl, nowIso, waitForImage } from './utils.js';
import { loadPdfJs } from './runtime.js';
import { renderPdfPages } from './pdf.js';
import { createIngestionJob, runIngestionJob } from './ingestion.js';

export async function stageFiles(adapter, projectId, files, onProgress = () => {}) {
  const sources = [];
  for (const file of files) {
    if (file.size > 160 * 1024 * 1024) throw new Error('Each source must be at most 160 MiB.');
    const type = file.type || (/\.pdf$/i.test(file.name) ? 'application/pdf' : '');
    const blob = file.type ? file : file.slice(0, file.size, type);
    const ref = await adapter.stageSource(projectId, blob);
    if (type === 'application/pdf') {
      const pdfjs = await loadPdfJs();
      const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      let document;
      try {
        document = await task.promise;
        if (sources.length + document.numPages > 10000) throw new Error('The selected source range exceeds 10,000 pages.');
        for (let number = 1; number <= document.numPages; number += 1) sources.push({ ...ref, kind: 'pdf', fileName: file.name,
          pageNumber: number, totalPages: document.numPages, identity: `pdf:${ref.sha256}:${number}` });
      } finally { if (typeof document?.destroy === 'function') await document.destroy(); else await task.destroy?.(); }
    } else {
      sources.push({ ...ref, kind: 'image', fileName: file.name, identity: `image:${ref.sha256}` });
    }
    await onProgress(sources.length, [...new Map(sources.map((source) => [source.identity, source])).values()]);
  }
  // Repeated files become one deliberate source; source bytes remain content-addressed.
  return [...new Map(sources.map((source) => [source.identity, source])).values()];
}

export async function pageFromSavedSource(adapter, projectId, source) {
  const blob = await adapter.readSource(projectId, source.sha256);
  if (source.kind === 'pdf') {
    let result;
    const file = new File([blob], source.fileName, { type: 'application/pdf' });
    const rendered = await renderPdfPages(file, { pageNumbers: [source.pageNumber], retainPages: false,
      onPage(page) { result = createPage({ label: page.label, imageDataUrl: page.dataUrl, width: page.width, height: page.height,
        source: { kind: 'pdf', fileName: source.fileName, importIdentity: source.identity, pageNumber: source.pageNumber, totalPages: source.totalPages } }); } });
    if (!result || rendered.summary.failed.length) throw new Error('The PDF page could not be rendered.');
    return result;
  }
  const dataUrl = await blobToDataUrl(new Blob([blob], { type: source.mediaType }));
  const image = await waitForImage(dataUrl);
  return createPage({ label: source.fileName, imageDataUrl: dataUrl, width: image.naturalWidth, height: image.naturalHeight,
    source: { kind: 'image', fileName: source.fileName, importIdentity: source.identity } });
}

export async function migrateToFilesystem(project, { filesystem, indexeddb, onProgress = () => {} }) {
  // A distinct browser checkpoint is durable before creating any destination members.
  const checkpoint = structuredClone(project);
  checkpoint.id = createProject().id;
  checkpoint.title = `${project.title} — migration checkpoint`;
  await indexeddb.saveProject(checkpoint);
  const metadata = { ...project, pages: [] };
  if ((await filesystem.listProjects()).some((saved) => saved.id === metadata.id)) metadata.id = createProject().id;
  await filesystem.createProject(metadata);
  const job = createIngestionJob('migration', project.pages.map((page, index) => ({ identity: page.id, pageId: page.id, index })),
    { checkpointId: checkpoint.id, sourceProjectId: project.id });
  await filesystem.saveJob(metadata.id, job);
  await resumeMigration(filesystem, indexeddb, metadata.id, job, onProgress);
  if (job.state !== 'completed') throw new Error('Migration is incomplete. The original and checkpoint remain available.');
  return metadata.id;
}

export async function resumeMigration(filesystem, indexeddb, projectId, job, onProgress = () => {}, control = {}) {
  const checkpoint = await indexeddb.loadProject(job.config.checkpointId);
  if (!checkpoint) throw new Error('The browser migration checkpoint is unavailable. Keep the original project and import it again.');
  let manifest = await filesystem.loadManifest(projectId);
  await runIngestionJob(job, {
    control,
    saveJob: (record) => filesystem.saveJob(projectId, record),
    findCommitted: (identity) => manifest.pageRefs.find((ref) => ref.id === identity),
    produce: async (source) => structuredClone(checkpoint.pages[source.index]),
    commitPage: async (page) => {
      const committed = await filesystem.commitPage(projectId, page, manifest.storage.revision);
      manifest.storage.revision = committed.revision;
      manifest.pageRefs.push(committed.pageRef);
      return page;
    },
    onProgress
  });
  if (job.state === 'completed') await filesystem.checkpoint(projectId);
  return job;
}
