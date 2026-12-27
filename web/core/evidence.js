export { applyOcrRun, replaceCanonicalWithRun } from './evidence/apply.js';
export { acceptAlternative, dismissAlternative } from './evidence/decisions.js';
export {
  bboxIntersectionOverUnion, matchOcrRegions, regionMatchScore, textSimilarity
} from './evidence/match.js';
export { createOcrRun, findEquivalentOcrRun, findRecordedOcrRun } from './evidence/run-record.js';
export { REVIEW_REASON_LABELS, normalizeComparableText } from './evidence/shared.js';
export { buildReviewQueue, findReviewTarget, openAlternatives, reviewReasons } from './evidence/review.js';
