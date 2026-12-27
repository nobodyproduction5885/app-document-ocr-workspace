import { clamp } from '../utils.js';
import { normalizeComparableText, normalizedBox } from './shared.js';

function bigramCounts(value) {
  const normalized = ` ${value} `;
  const counts = new Map();
  for (let index = 0; index < normalized.length - 1; index += 1) {
    const gram = normalized.slice(index, index + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

function diceCoefficient(first, second) {
  if (first === second) return 1;
  if (!first || !second) return 0;
  const firstCounts = bigramCounts(first);
  const secondCounts = bigramCounts(second);
  let overlap = 0;
  let firstTotal = 0;
  let secondTotal = 0;
  for (const count of firstCounts.values()) firstTotal += count;
  for (const count of secondCounts.values()) secondTotal += count;
  for (const [gram, count] of firstCounts) overlap += Math.min(count, secondCounts.get(gram) || 0);
  return firstTotal + secondTotal ? (2 * overlap) / (firstTotal + secondTotal) : 0;
}

function tokenJaccard(first, second) {
  const a = new Set(first.split(' ').filter(Boolean));
  const b = new Set(second.split(' ').filter(Boolean));
  if (!a.size && !b.size) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return (a.size + b.size - intersection) ? intersection / (a.size + b.size - intersection) : 0;
}

export function textSimilarity(first, second) {
  const a = normalizeComparableText(first);
  const b = normalizeComparableText(second);
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (a.length <= 2 || b.length <= 2) return a === b ? 1 : 0;
  return clamp(diceCoefficient(a, b) * 0.72 + tokenJaccard(a, b) * 0.28, 0, 1);
}

export function bboxIntersectionOverUnion(first, second) {
  const a = normalizedBox(first);
  const b = normalizedBox(second);
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.w * a.h + b.w * b.h - intersection;
  return union > 0 ? intersection / union : 0;
}

function centerProximity(first, second, pageWidth, pageHeight) {
  const a = normalizedBox(first);
  const b = normalizedBox(second);
  const width = Math.max(1, Number(pageWidth) || 1);
  const height = Math.max(1, Number(pageHeight) || 1);
  const dx = ((a.x + a.w / 2) - (b.x + b.w / 2)) / width;
  const dy = ((a.y + a.h / 2) - (b.y + b.h / 2)) / height;
  return clamp(1 - Math.hypot(dx, dy) / 0.34, 0, 1);
}

export function regionMatchScore(first, second, pageWidth, pageHeight) {
  const iou = bboxIntersectionOverUnion(first?.bbox, second?.bbox);
  const similarity = textSimilarity(first?.text, second?.text);
  const proximity = centerProximity(first?.bbox, second?.bbox, pageWidth, pageHeight);
  const typeAgreement = first?.type && second?.type && first.type === second.type ? 1 : 0;
  const measured = [first, second].every((region) => ['ocr', 'manual'].includes(region?.geometryProvenance));
  if (!measured) return { score: similarity, iou: 0, similarity, proximity: 0, eligible: similarity >= 0.52 };
  const score = clamp(iou * 0.45 + similarity * 0.35 + proximity * 0.15 + typeAgreement * 0.05, 0, 1);
  const eligible = (iou >= 0.055 && proximity >= 0.12) || similarity >= 0.52 || (proximity >= 0.86 && similarity >= 0.2);
  return { score, iou, similarity, proximity, eligible };
}

export function matchOcrRegions(canonicalRegions = [], candidateRegions = [], pageWidth = 1, pageHeight = 1) {
  const pairs = [];
  canonicalRegions.forEach((canonical, canonicalIndex) => {
    candidateRegions.forEach((candidate, candidateIndex) => {
      const metrics = regionMatchScore(canonical, candidate, pageWidth, pageHeight);
      if (metrics.eligible && metrics.score >= 0.31) pairs.push({ canonicalIndex, candidateIndex, ...metrics });
    });
  });
  pairs.sort((a, b) => b.score - a.score || b.similarity - a.similarity || b.iou - a.iou);
  const usedCanonical = new Set();
  const usedCandidates = new Set();
  const matches = [];
  for (const pair of pairs) {
    if (usedCanonical.has(pair.canonicalIndex) || usedCandidates.has(pair.candidateIndex)) continue;
    usedCanonical.add(pair.canonicalIndex);
    usedCandidates.add(pair.candidateIndex);
    matches.push(pair);
  }
  matches.sort((a, b) => a.candidateIndex - b.candidateIndex || a.canonicalIndex - b.canonicalIndex);
  return {
    matches,
    unmatchedCanonical: canonicalRegions.map((_, index) => index).filter((index) => !usedCanonical.has(index)),
    unmatchedCandidates: candidateRegions.map((_, index) => index).filter((index) => !usedCandidates.has(index))
  };
}
