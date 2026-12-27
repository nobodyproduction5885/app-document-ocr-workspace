import { createOcrRun } from './evidence.js';
import { ocrResultInSourceCoordinates } from './geometry.js';
import { createIngestionJob, runIngestionJob } from './ingestion.js';
import { closeOcrEngineSessions, openOcrEngineSessions } from './ocr-batch.js';
import { preprocessImage } from './preprocess.js';

function stableJson(value) {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]])) : entry);
}
async function sha256(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function snapshotDescriptor(descriptor) {
  return {
    id: descriptor.id, family: descriptor.family, execution: descriptor.execution, version: descriptor.version || '',
    models: [...(descriptor.models || [])],
    runtime: { name: descriptor.runtime?.name || '', version: descriptor.runtime?.version || '',
      source: descriptor.runtime?.source || '', integrity: descriptor.runtime?.integrity || '' }
  };
}
function recognitionSettings(settings = {}) {
  return { languages: [...(settings.languages || [])], pageSegmentationMode: String(settings.pageSegmentationMode || '3'),
    preprocessing: structuredClone(settings.preprocessing || {}), ocrApplyMode: 'compare' };
}

export async function createOcrJob(pages, registry, engineIds, settings = {}) {
  const descriptors = engineIds.map((id) => registry.resolve(id)?.descriptor).filter(Boolean).map(snapshotDescriptor);
  if (!descriptors.length) throw new Error('No selected OCR engine is registered.');
  if ((Array.isArray(pages) ? pages.length : 0) * descriptors.length > 40_000) throw new Error('The OCR job exceeds the 40,000 page-engine item limit.');
  const config = { settings: recognitionSettings(settings), engines: descriptors, concurrency: 1, chunkSize: 1 };
  const job = createIngestionJob('ocr', [], config);
  const signature = stableJson({ jobId: job.id, settings: config.settings, engines: descriptors });
  const sources = [];
  for (const page of pages) {
    for (const engine of descriptors) {
      const digest = await sha256(stableJson({ jobId: job.id, pageId: page.id, engine, signature }));
      sources.push({ identity: `ocrjob:${digest}`, pageId: page.id, engineId: engine.id });
    }
  }
  job.sources = sources;
  return job;
}

export function findCommittedOcrJobRun(page, identity) {
  return page?.ocrRuns?.find((run) => run.jobIdentity === identity) || null;
}

function sameDescriptor(current, expected) {
  return stableJson(snapshotDescriptor(current)) === stableJson(expected);
}

export async function runOcrJob(job, {
  registry,
  loadPage,
  loadCommittedPage = loadPage,
  saveJob,
  commitResult,
  preprocess = preprocessImage,
  control = {},
  onProgress = () => {}
}) {
  if (job?.kind !== 'ocr' || !job.config?.settings || !Array.isArray(job.config.engines)) throw new Error('Invalid OCR job.');
  const compatible = [];
  const blocked = new Map();
  for (const engine of job.config.engines) {
    const current = registry.resolve(engine.id)?.descriptor;
    if (!current) blocked.set(engine.id, 'The configured OCR engine is no longer registered.');
    else if (!sameDescriptor(current, engine)) blocked.set(engine.id, 'The OCR engine version, model, or runtime changed. Create a new OCR job.');
    else compatible.push(engine.id);
  }
  const settings = job.config.settings;
  const opened = await openOcrEngineSessions(registry, compatible, (engine) => ({
    languages: settings.languages, psm: settings.pageSegmentationMode, signal: control.signal, onProgress: control.onEngineProgress
  }));
  for (const failure of opened.failures) blocked.set(failure.engineId, failure.message);
  try {
    return await runIngestionJob(job, {
      control, saveJob,
      failureMessage: (error) => error instanceof Error ? error.message : 'The OCR engine could not complete this item.',
      findCommitted: async (identity, source) => {
        const page = await loadCommittedPage(source.pageId);
        return findCommittedOcrJobRun(page, identity) ? { id: page.id } : null;
      },
      produce: async (source) => {
        const entry = opened.sessions.get(source.engineId);
        if (!entry) throw new Error(blocked.get(source.engineId) || 'The OCR engine is unavailable.');
        const page = await loadPage(source.pageId);
        const processed = await preprocess(page.image.originalDataUrl, settings.preprocessing);
        const result = await entry.session.recognize(processed.dataUrl, processed.width, processed.height);
        const run = createOcrRun(ocrResultInSourceCoordinates(result, page, processed.rotation), {
          origin: 'local', languages: settings.languages, pageSegmentationMode: settings.pageSegmentationMode,
          preprocessing: settings.preprocessing, imageWidth: page.image.width, imageHeight: page.image.height,
          jobIdentity: source.identity
        });
        return { kind: 'ocr', page, processed, run, mode: 'compare' };
      },
      commitPage: async (result, source) => {
        await commitResult(result, source, job);
        return { id: result.page.id };
      },
      onProgress
    });
  } finally {
    await closeOcrEngineSessions(opened.sessions);
  }
}
