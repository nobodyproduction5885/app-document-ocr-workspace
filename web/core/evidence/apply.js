import { nowIso } from '../utils.js';
import { preserveCanonicalRevision } from '../revisions.js';
import { matchOcrRegions } from './match.js';
import {
  addAlternative, addEvidenceRunId, addRun, candidateToCanonical, latestRawOcrSummary
} from './run-record.js';
import { normalizeComparableText } from './shared.js';

export function replaceCanonicalWithRun(page, run, { registerRun = true, preserveRevision = true, reason = 'ocr-replacement' } = {}) {
  const recordedRun = registerRun ? addRun(page, run) : run;
  if (preserveRevision) preserveCanonicalRevision(page, recordedRun, reason);
  page.regions = (recordedRun.regions || []).map((candidate) => candidateToCanonical(candidate, recordedRun));
  page.rawOcr = latestRawOcrSummary(recordedRun);
  page.updatedAt = nowIso();
  return { mode: 'replace', runId: recordedRun.id, replaced: true, matched: 0, supporting: 0, disagreements: 0, added: page.regions.length };
}

export function applyOcrRun(page, run, { mode = 'compare' } = {}) {
  if (!page || !run) throw new Error('A page and OCR run are required.');
  const recordedRun = addRun(page, run);
  page.rawOcr = latestRawOcrSummary(recordedRun);
  if (mode === 'replace') return replaceCanonicalWithRun(page, recordedRun, { registerRun: false, preserveRevision: true, reason: 'ocr-replacement' });
  if (!Array.isArray(page.regions) || !page.regions.length) {
    return replaceCanonicalWithRun(page, recordedRun, { registerRun: false, preserveRevision: false, reason: 'initial-ocr' });
  }

  const candidates = Array.isArray(recordedRun.regions) ? recordedRun.regions : [];
  const match = matchOcrRegions(
    page.regions,
    candidates,
    page.image?.width || 1,
    page.image?.height || 1
  );
  let supporting = 0;
  let disagreements = 0;
  for (const pair of match.matches) {
    const canonical = page.regions[pair.canonicalIndex];
    const candidate = candidates[pair.candidateIndex];
    addEvidenceRunId(canonical, recordedRun.id);
    if (normalizeComparableText(canonical.text) === normalizeComparableText(candidate.text)) supporting += 1;
    else if (addAlternative(canonical, candidate, recordedRun, pair)) disagreements += 1;
  }
  const additions = match.unmatchedCandidates.map((index) => candidateToCanonical(candidates[index], recordedRun));
  page.regions.push(...additions);
  page.updatedAt = nowIso();
  return {
    mode: 'compare',
    runId: recordedRun.id,
    replaced: false,
    matched: match.matches.length,
    supporting,
    disagreements,
    added: additions.length,
    unmatchedCanonical: match.unmatchedCanonical.length
  };
}
