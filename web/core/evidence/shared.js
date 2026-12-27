import { clamp } from '../utils.js';

export const REVIEW_REASON_LABELS = Object.freeze({
  disagreement: 'Engine disagreement',
  'low-confidence': 'Low confidence',
  unverified: 'Unverified',
  structure: 'Unknown structure',
  blank: 'Blank text'
});

export const MAX_OCR_RUNS = 30;
export const MAX_ALTERNATIVES = 100;

export function finiteConfidence(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (!['number', 'string'].includes(typeof value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? clamp(number, 0, 100) : null;
}

export function cloneValue(value, fallback = null) {
  try { return value == null ? fallback : structuredClone(value); } catch { return fallback; }
}

export function normalizedLanguages(value) {
  const entries = Array.isArray(value) ? value : String(value || '').split('+');
  const result = [];
  const seen = new Set();
  for (const entry of entries) {
    const language = String(entry || '').trim();
    if (!/^[A-Za-z0-9_]+$/.test(language) || seen.has(language)) continue;
    seen.add(language);
    result.push(language);
    if (result.length >= 8) break;
  }
  return result;
}

export function normalizeComparableText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\u00ad\u200b-\u200d\ufeff]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizedBox(value = {}) {
  const x = Number(value.x) || 0;
  const y = Number(value.y) || 0;
  const w = Math.max(0, Number(value.w) || 0);
  const h = Math.max(0, Number(value.h) || 0);
  return { x, y, w, h };
}

export function textFingerprint(value) {
  const text = normalizeComparableText(value);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
