import { clamp, median, nowIso, unionBbox, uid } from './utils.js';
import { createRegion } from './model.js';

const NUMBER_ONLY = /^(?:[ivxlcdm]+|\d{1,4})[.\s-]*$/i;
const LIST_PREFIX = /^\s*(?:[-–—•*]|\(?\d+[.)]|\(?[a-z][.)])\s+/i;
const FIGURE_PREFIX = /^\s*(?:fig(?:ure)?|plate|tab(?:le)?|map)\s*[.:\d]/i;
const MAJOR_HEADING_PREFIX = /^\s*(?:chapter|book|part|section|volume|introduction|preface|appendix)\b/i;

function normalizedText(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }

function optionalConfidence(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (!['number', 'string'].includes(typeof value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? clamp(number, 0, 100) : null;
}

function inferAlignment(bbox, pageWidth) {
  const center = bbox.x + bbox.w / 2;
  const pageCenter = pageWidth / 2;
  if (Math.abs(center - pageCenter) < pageWidth * 0.08 && bbox.w < pageWidth * 0.82) return 'center';
  if (bbox.x > pageWidth * 0.45) return 'right';
  return 'left';
}

function inferType({ text, bbox, pageHeight, scale, alignment, allCaps }) {
  const compact = normalizedText(text);
  const topRatio = bbox.y / pageHeight;
  const bottomRatio = (bbox.y + bbox.h) / pageHeight;
  const wordCount = compact.split(/\s+/).filter(Boolean).length;
  if (NUMBER_ONLY.test(compact) && (topRatio < 0.12 || bottomRatio > 0.82)) return 'page-number';
  if (topRatio < 0.07 && scale < 1.2 && wordCount < 18) return 'header';
  if (bottomRatio > 0.93 && scale < 1.15 && wordCount < 24) return 'footer';
  if (FIGURE_PREFIX.test(compact) || (scale < 0.88 && wordCount < 35 && bottomRatio > 0.55)) return 'caption';
  if (LIST_PREFIX.test(compact)) return 'list-item';
  if (MAJOR_HEADING_PREFIX.test(compact) && alignment === 'center' && wordCount <= 24 && (allCaps || scale >= 1.08)) return 'heading-1';
  if (alignment === 'center' && wordCount <= 18 && (scale >= 1.85 || (allCaps && scale >= 1.2 && topRatio < 0.28))) return 'title';
  if (scale >= 1.55 && wordCount <= 24) return 'heading-1';
  if (scale >= 1.3 && (allCaps || alignment === 'center') && wordCount <= 30) return 'heading-2';
  if (scale >= 1.16 && wordCount <= 36) return 'heading-3';
  if (scale < 0.78 && bottomRatio > 0.67) return 'footnote';
  if (/\s{3,}|\t/.test(text) && wordCount > 4) return 'table';
  return 'paragraph';
}

export function inferRegionsFromLines(lines, pageWidth, pageHeight, source = 'local-ocr') {
  const cleaned = lines.map((line) => ({
    text: normalizedText(line.text),
    confidence: optionalConfidence(line.confidence),
    bbox: {
      x: Number(line.bbox?.x ?? line.bbox?.x0) || 0,
      y: Number(line.bbox?.y ?? line.bbox?.y0) || 0,
      w: Number(line.bbox?.w ?? ((line.bbox?.x1 || 0) - (line.bbox?.x0 || 0))) || 0,
      h: Number(line.bbox?.h ?? ((line.bbox?.y1 || 0) - (line.bbox?.y0 || 0))) || 0
    }
  })).filter((line) => line.text && line.bbox.w > 0 && line.bbox.h > 0);

  const bodyHeight = median(cleaned.map((line) => line.bbox.h).filter((height) => height > 3)) || 20;
  const sorted = cleaned.toSorted((a, b) => {
    const tolerance = Math.max(8, Math.min(a.bbox.h, b.bbox.h) * 0.55);
    return Math.abs(a.bbox.y - b.bbox.y) <= tolerance ? a.bbox.x - b.bbox.x : a.bbox.y - b.bbox.y;
  });

  return sorted.map((line, index) => {
    const scale = clamp(line.bbox.h / bodyHeight, 0.35, 4);
    const letters = line.text.match(/[\p{L}]/gu) || [];
    const uppercase = line.text.match(/[\p{Lu}]/gu) || [];
    const allCaps = letters.length >= 3 && uppercase.length / letters.length > 0.82;
    const alignment = inferAlignment(line.bbox, pageWidth);
    return createRegion({
      id: uid('region'), order: index + 1, text: line.text, rawText: line.text,
      bbox: line.bbox, geometryProvenance: 'ocr', confidence: line.confidence, source,
      type: inferType({ text: line.text, bbox: line.bbox, pageHeight, scale, alignment, allCaps }),
      style: { relativeScale: scale, alignment, allCaps }
    });
  });
}

export function groupWordsIntoLines(words) {
  const map = new Map();
  for (const word of words) {
    if (!String(word.text || '').trim()) continue;
    const key = [word.page_num ?? 1, word.block_num ?? 0, word.par_num ?? 0, word.line_num ?? 0].join(':');
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(word);
  }
  return [...map.values()].map((lineWords) => {
    const sorted = lineWords.toSorted((a, b) => (a.left ?? a.bbox?.x0 ?? 0) - (b.left ?? b.bbox?.x0 ?? 0));
    const boxes = sorted.map((word) => ({
      x: Number(word.left ?? word.bbox?.x0) || 0,
      y: Number(word.top ?? word.bbox?.y0) || 0,
      w: Number(word.width ?? ((word.bbox?.x1 || 0) - (word.bbox?.x0 || 0))) || 0,
      h: Number(word.height ?? ((word.bbox?.y1 || 0) - (word.bbox?.y0 || 0))) || 0
    }));
    const confidences = sorted
      .map((word) => optionalConfidence(word.confidence ?? word.conf))
      .filter(Number.isFinite);
    return {
      text: sorted.map((word) => String(word.text).trim()).filter(Boolean).join(' '),
      confidence: confidences.length ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length : null,
      bbox: unionBbox(boxes)
    };
  });
}

export function regionsFromPlainText(text, pageWidth, pageHeight, source = 'bhl-ocr') {
  const blocks = String(text || '').replace(/\r/g, '').split(/\n\s*\n+/)
    .map((block) => block.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const margin = pageWidth * 0.08;
  const usableHeight = pageHeight * 0.82;
  const blockHeight = Math.max(26, usableHeight / Math.max(blocks.length, 1));
  return blocks.map((block, index) => createRegion({
    order: index + 1, text: block, rawText: block,
    bbox: { x: margin, y: pageHeight * 0.09 + index * blockHeight, w: pageWidth - margin * 2, h: Math.min(blockHeight * 0.82, pageHeight * 0.12) },
    confidence: null, source, geometryProvenance: 'estimated',
    type: index === 0 && block.length < 120 && block === block.toUpperCase() ? 'heading-1' : 'paragraph',
    style: { relativeScale: index === 0 ? 1.3 : 1, alignment: 'left', allCaps: block === block.toUpperCase() }
  }));
}

export function renumberRegions(regions) {
  return regions.toSorted((a, b) => a.order - b.order).map((region, index) => ({ ...region, order: index + 1 }));
}

export function invalidateStructuralAlternatives(alternatives = [], seenIds = new Set()) {
  const timestamp = nowIso();
  return (Array.isArray(alternatives) ? alternatives : []).map((alternative) => {
    const copy = structuredClone(alternative || {});
    if (!copy.id || seenIds.has(copy.id)) {
      copy.derivedFromId = copy.derivedFromId || copy.id || '';
      copy.id = uid('alternative');
    }
    seenIds.add(copy.id);
    if (copy.status === 'open') {
      copy.status = 'invalidated';
      copy.resolvedAt = timestamp;
    }
    return copy;
  });
}

export function mergeRegions(first, second) {
  const confidences = [first.confidence, second.confidence].filter(Number.isFinite);
  return createRegion({
    ...first, id: first.id,
    text: `${first.text.trim()}\n${second.text.trim()}`.trim(),
    rawText: `${first.rawText || first.text}\n${second.rawText || second.text}`.trim(),
    bbox: unionBbox([first.bbox, second.bbox]),
    geometryProvenance: first.geometryProvenance === second.geometryProvenance ? first.geometryProvenance : 'unknown',
    confidence: confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : null,
    verified: first.verified && second.verified,
    evidenceRunIds: [...new Set([...(first.evidenceRunIds || []), ...(second.evidenceRunIds || [])])],
    alternatives: invalidateStructuralAlternatives([...(first.alternatives || []), ...(second.alternatives || [])])
  });
}

export function splitRegion(region) {
  const parts = String(region.text || '').split(/\n+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  const height = region.bbox.h / parts.length;
  const seenIds = new Set();
  return parts.map((text, index) => createRegion({
    ...structuredClone(region), id: index === 0 ? region.id : undefined,
    order: region.order + index, text, rawText: '', verified: false,
    bbox: { x: region.bbox.x, y: region.bbox.y + index * height, w: region.bbox.w, h: height },
    geometryProvenance: 'estimated',
    alternatives: invalidateStructuralAlternatives(region.alternatives, seenIds)
  }));
}
