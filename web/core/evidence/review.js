import { normalizeComparableText } from './shared.js';

export function openAlternatives(region) {
  return (Array.isArray(region?.alternatives) ? region.alternatives : []).filter((alternative) => alternative?.status === 'open');
}

export function reviewReasons(region, confidenceThreshold = 72) {
  if (!region || region.ignored) return [];
  const reasons = [];
  if (!String(region.text || '').trim()) reasons.push('blank');
  if (openAlternatives(region).some((alternative) => normalizeComparableText(alternative.text) !== normalizeComparableText(region.text))) reasons.push('disagreement');
  if (region.type === 'unknown') reasons.push('structure');
  if (!region.verified) {
    if (Number.isFinite(region.confidence) && region.confidence < confidenceThreshold) reasons.push('low-confidence');
    reasons.push('unverified');
  }
  return reasons;
}

export function buildReviewQueue(project, confidenceThreshold = project?.settings?.confidenceThreshold ?? 72) {
  const queue = [];
  for (let pageIndex = 0; pageIndex < (project?.pages || []).length; pageIndex += 1) {
    const page = project.pages[pageIndex];
    const sorted = (page.regions || []).toSorted((a, b) => a.order - b.order);
    for (const region of sorted) {
      const reasons = reviewReasons(region, confidenceThreshold);
      if (reasons.length) queue.push({ pageId: page.id, pageIndex, pageLabel: page.label, regionId: region.id, order: region.order, reasons });
    }
  }
  return queue;
}

export function findReviewTarget(project, currentPageId, currentRegionId, direction = 1) {
  const queue = buildReviewQueue(project);
  if (!queue.length) return null;
  const currentIndex = queue.findIndex((entry) => entry.pageId === currentPageId && entry.regionId === currentRegionId);
  const step = direction < 0 ? -1 : 1;
  const nextIndex = currentIndex < 0 ? (step < 0 ? queue.length - 1 : 0) : (currentIndex + step + queue.length) % queue.length;
  return queue[nextIndex];
}
