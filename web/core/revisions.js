import { nowIso, uid } from './utils.js';
import { MAX_CANONICAL_REVISIONS_PER_PAGE } from './model/constants.js';

export function preserveCanonicalRevision(page, run, reason = 'ocr-replacement', { allowEmpty = false } = {}) {
  if (!Array.isArray(page?.regions) || (!allowEmpty && !page.regions.length)) return null;
  if (!Array.isArray(page.canonicalRevisions)) page.canonicalRevisions = [];
  const revision = {
    id: uid('revision'), createdAt: nowIso(), reason,
    runId: String(run?.id || ''), regions: structuredClone(page.regions)
  };
  page.canonicalRevisions.push(revision);
  page.canonicalRevisions.splice(0, Math.max(0, page.canonicalRevisions.length - MAX_CANONICAL_REVISIONS_PER_PAGE));
  return revision;
}

// The caller records atomic page undo and saves the resulting project. Clone
// the chosen durable snapshot before appending can evict the oldest entry.
export function restoreCanonicalRevision(page, revisionId) {
  const selected = page?.canonicalRevisions?.find((revision) => revision.id === revisionId);
  if (!selected) return false;
  const regions = structuredClone(selected.regions);
  preserveCanonicalRevision(page, { id: selected.runId }, 'canonical-restoration', { allowEmpty: true });
  page.regions = regions;
  page.updatedAt = nowIso();
  return true;
}
