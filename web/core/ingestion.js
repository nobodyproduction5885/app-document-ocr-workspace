import { nowIso, uid } from './utils.js';

export function createIngestionJob(kind, sources, config = {}) {
  if (!Array.isArray(sources) || sources.length > 10000) throw new Error('Ingestion source count exceeds the limit.');
  if (new Set(sources.map((source) => source.identity)).size !== sources.length) throw new Error('Duplicate ingestion source identities.');
  return { id: uid('job'), kind, state: 'queued', sources, config: { ...config, concurrency: 1, chunkSize: 1 },
    cursor: 0, completed: [], failed: [], cancellation: false, createdAt: nowIso(), updatedAt: nowIso() };
}

// One producer and one commit at a time. A checkpoint never advances before the page is durable.
export async function runIngestionJob(job, {
  saveJob, findCommitted, produce, commitPage, control = {}, onProgress = () => {},
  failureMessage = () => 'Source could not be read or rendered. Retry this item.'
}) {
  if (job.state === 'canceled') throw new Error('Canceled jobs cannot resume; create a new import.');
  job.state = 'running';
  job.cancellation = false;
  await saveJob(job);
  const completed = new Set(job.completed.map((entry) => entry.identity));
  const failures = new Map(job.failed.map((entry) => [entry.identity, entry]));
  try {
    for (let index = 0; index < job.sources.length; index += 1) {
      if (control.pause || control.cancel) break;
      const source = job.sources[index];
      if (completed.has(source.identity)) continue;
      job.cursor = index;
      let committed = await findCommitted(source.identity, source);
      if (!committed) {
        let page;
        try { page = await produce(source, index, job.sources.length); }
        catch (error) {
          const prior = failures.get(source.identity);
          const message = String(failureMessage(error, source, index) || 'The job item failed. Retry this item.').slice(0, 300);
          failures.set(source.identity, { identity: source.identity, index, retries: (prior?.retries || 0) + 1, message });
          job.failed = [...failures.values()];
          await saveJob(job);
          await onProgress(job);
          continue;
        }
        // Any durability failure stops immediately. The page remains in the session for rescue/retry.
        committed = await commitPage(page, source);
      }
      job.completed.push({ identity: source.identity, fingerprint: source.sha256 || source.identity, pageId: committed.id });
      completed.add(source.identity);
      failures.delete(source.identity);
      job.failed = [...failures.values()];
      job.cursor = index + 1;
      await saveJob(job);
      await onProgress(job);
    }
    job.state = control.cancel ? 'canceled' : control.pause ? 'paused' : failures.size ? 'failed' : 'completed';
    if (job.state === 'completed' && job.config?.stagingComplete === false) {
      job.state = 'paused';
      job.lastError = 'Some requested files were not staged. Select the remaining files to continue importing.';
    } else if (job.state === 'completed') delete job.lastError;
    job.cancellation = Boolean(control.cancel);
  } catch (error) {
    job.state = 'paused';
    job.lastError = 'A page or job checkpoint could not be saved. Retry save, then resume.';
    await saveJob(job).catch(() => {});
    throw error;
  }
  await saveJob(job);
  return job;
}
