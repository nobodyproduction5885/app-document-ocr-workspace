
// Closed wire records; no coercion, producer normalization, or delivery authority.
export const CONTRACT_VERSION = 'capture-evidence-v0';
export const MAX_WIRE_BYTES = 2 * 1024 * 1024;

export function requireBridge(condition, field) {
  if (!condition) throw new Error(`Invalid capture-evidence-v0 ${field}.`);
}
export function stableJson(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}
export const equal = (a, b) => stableJson(a) === stableJson(b);
export function record(value, required, optional = '') {
  requireBridge(value && Object.getPrototypeOf(value) === Object.prototype, 'record');
  const keys = Object.keys(value), needed = required.split(' ').filter(Boolean), allowed = [...needed, ...optional.split(' ')];
  requireBridge(needed.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.includes(key)), 'record fields');
}
function string(value, field, max = 256, empty = false) {
  requireBridge(typeof value === 'string' && [...value].length <= max && (empty || value.trim())
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value), field);
}
export function identifier(value, field = 'identifier') { string(value, field); requireBridge(!/\s/.test(value), field); }
function uuid(value) { requireBridge(typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value) && value !== '00000000-0000-0000-0000-000000000000', 'UUID'); }
function choice(value, values, field) { requireBridge(typeof value === 'string' && values.includes(value), field); }
function number(value, field, max = 1, min = 0) { requireBridge(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max, field); }
function integer(value, field, max = 1000000) { number(value, field, max, 1); requireBridge(Number.isInteger(value), field); }
function array(value, field, max, min = 0) { requireBridge(Array.isArray(value) && value.length >= min && value.length <= max, field); }
function ids(value, max = 1024) { array(value, 'references', max); value.forEach((id) => identifier(id)); requireBridge(new Set(value).size === value.length, 'duplicate reference'); }
export function timestamp(value) {
  string(value, 'timestamp', 40);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  requireBridge(match && Number.isFinite(Date.parse(value)), 'timestamp');
  const [, y, m, d, h, minute, s, zone] = match;
  const days = new Date(Date.UTC(+y, +m, 0)).getUTCDate();
  requireBridge(+y >= 1 && +m >= 1 && +m <= 12 && +d >= 1 && +d <= days && +h < 24 && +minute < 60 && +s < 60
    && (zone === 'Z' || (+zone.slice(1, 3) < 24 && +zone.slice(4) < 60)), 'timestamp');
}
export function snapshot(value, maximum = MAX_WIRE_BYTES) {
  try {
    const visit = (item, depth = 0) => {
      requireBridge(depth <= 24, 'nesting');
      if (item === null || typeof item === 'boolean') return;
      if (typeof item === 'string') { requireBridge(item.isWellFormed(), 'Unicode'); return; }
      if (typeof item === 'number') { requireBridge(Number.isFinite(item), 'finite number'); return; }
      requireBridge(typeof item === 'object', 'JSON value');
      if (!Array.isArray(item)) requireBridge(Object.getPrototypeOf(item) === Object.prototype, 'JSON record');
      Object.values(item).forEach((child) => visit(child, depth + 1));
    };
    visit(value);
    requireBridge(new TextEncoder().encode(JSON.stringify(value)).length <= maximum, 'JSON size');
    return structuredClone(value);
  } catch { throw new Error('Invalid capture-evidence-v0 JSON data or size.'); }
}

// A small JSON grammar pass rejects duplicate keys (including escaped aliases) before JSON.parse.
export function parseWire(text) {
  requireBridge(typeof text === 'string' && new TextEncoder().encode(text).length <= MAX_WIRE_BYTES, 'JSON size');
  let i = 0;
  const white = () => { while (/[\x20\t\r\n]/.test(text[i] || '~')) i += 1; };
  const token = () => {
    const start = i;
    requireBridge(text[i++] === '"', 'JSON string');
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return JSON.parse(text.slice(start, i));
    }
    throw new Error('Invalid capture-evidence-v0 JSON string.');
  };
  const value = (depth = 0) => {
    requireBridge(depth <= 24, 'JSON nesting'); white();
    if (text[i] === '"') { token(); return; }
    if (text[i] === '{' || text[i] === '[') {
      const object = text[i++] === '{', close = object ? '}' : ']'; const keys = new Set();
      white(); if (text[i] === close) { i += 1; return; }
      while (i < text.length) {
        white();
        if (object) { const key = token(); requireBridge(!keys.has(key), 'duplicate JSON key'); keys.add(key); white(); requireBridge(text[i++] === ':', 'JSON separator'); }
        value(depth + 1); white(); if (text[i] === close) { i += 1; return; }
        requireBridge(text[i++] === ',', 'JSON separator');
      }
      throw new Error('Invalid capture-evidence-v0 JSON record.');
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    requireBridge(match, 'JSON value'); i += match[0].length;
  };
  try { value(); white(); requireBridge(i === text.length, 'JSON trailing data'); return snapshot(JSON.parse(text)); }
  catch { throw new Error('Invalid capture-evidence-v0 JSON, duplicate keys, or size.'); }
}

function evidenceSet(value) {
  array(value.sources, 'sources', 64, 1); array(value.evidence, 'evidence', 1024);
  const sources = new Map(), fragments = new Map();
  for (const source of value.sources) {
    record(source, 'source_id authority media_type coordinate_basis revision', 'label content_hash safe_access_ref');
    ['source_id', 'authority', 'revision'].forEach((key) => identifier(source[key]));
    requireBridge(!sources.has(source.source_id), 'duplicate source'); sources.set(source.source_id, source);
    string(source.media_type, 'media_type', 100); requireBridge(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(source.media_type), 'media_type');
    const basis = source.coordinate_basis;
    record(basis, 'units', 'width height page_id page_ordinal'); choice(basis.units, ['source_pixel', 'none'], 'coordinate units');
    if (basis.units === 'source_pixel') {
      integer(basis.width, 'width', 100000); integer(basis.height, 'height', 100000); identifier(basis.page_id);
      if (Object.hasOwn(basis, 'page_ordinal')) integer(basis.page_ordinal, 'page ordinal');
    } else requireBridge(Object.keys(basis).length === 1 && source.media_type.startsWith('text/'), 'text basis');
    if (Object.hasOwn(source, 'label')) string(source.label, 'label', 500);
    if (Object.hasOwn(source, 'safe_access_ref')) { identifier(source.safe_access_ref); requireBridge(/^[A-Za-z0-9_.-]+$/.test(source.safe_access_ref), 'access token'); }
    if (Object.hasOwn(source, 'content_hash')) {
      record(source.content_hash, 'algorithm digest'); requireBridge(source.content_hash.algorithm === 'sha256' && /^[a-f0-9]{64}$/.test(source.content_hash.digest), 'content hash');
    }
  }
  for (const fragment of value.evidence) {
    record(fragment, 'fragment_id source_id authority kind review_state revision provenance text', 'raw_text language confidence region_type order spatial_locator');
    ['fragment_id', 'source_id', 'authority', 'revision'].forEach((key) => identifier(fragment[key]));
    requireBridge(!fragments.has(fragment.fragment_id), 'duplicate fragment'); fragments.set(fragment.fragment_id, fragment);
    const source = sources.get(fragment.source_id); requireBridge(source && source.authority === fragment.authority, 'source identity');
    choice(fragment.kind, ['text_region', 'text_span'], 'fragment kind'); record(fragment.review_state, 'text_review');
    choice(fragment.review_state.text_review, ['verified', 'unverified', 'needs_review'], 'text review');
    string(fragment.text, 'text', 32768, true);
    if (Object.hasOwn(fragment, 'raw_text')) string(fragment.raw_text, 'raw text', 32768, true);
    for (const key of ['language', 'region_type']) if (Object.hasOwn(fragment, key)) string(fragment[key], key, 80);
    if (Object.hasOwn(fragment, 'confidence')) number(fragment.confidence, 'confidence');
    if (Object.hasOwn(fragment, 'order')) integer(fragment.order, 'order');
    record(fragment.provenance, '', 'processor_id provider_version evidence_run_ids model_fingerprint runtime_fingerprint created_at reviewed_at reviewer_id decision_refs');
    for (const [key, item] of Object.entries(fragment.provenance)) {
      if (['evidence_run_ids', 'decision_refs'].includes(key)) ids(item, 64);
      else if (['created_at', 'reviewed_at'].includes(key)) timestamp(item);
      else identifier(item);
    }
    if (fragment.kind === 'text_span') { requireBridge(!Object.hasOwn(fragment, 'spatial_locator'), 'span geometry'); continue; }
    const locator = fragment.spatial_locator;
    record(locator, 'page_id bbox width height units geometry_provenance');
    identifier(locator.page_id); integer(locator.width, 'width', 100000); integer(locator.height, 'height', 100000);
    requireBridge(['page_id', 'width', 'height', 'units'].every((key) => locator[key] === source.coordinate_basis[key]) && locator.units === 'source_pixel', 'coordinate basis');
    choice(locator.geometry_provenance, ['ocr', 'manual', 'estimated', 'unknown'], 'geometry provenance');
    record(locator.bbox, 'x y w h'); Object.values(locator.bbox).forEach((n) => number(n, 'bbox', 100000));
    const { x, y, w, h } = locator.bbox;
    requireBridge(w > 0 && h > 0 && x + w <= locator.width && y + h <= locator.height, 'bbox bounds');
  }
  return fragments;
}
function envelope(value, type) {
  requireBridge(value.contract_version === CONTRACT_VERSION && value.record_type === type, 'envelope');
  uuid(value.request_id); uuid(value.correlation_id); timestamp(value.created_at);
  if (Object.hasOwn(value, 'parent_request_id')) { uuid(value.parent_request_id); requireBridge(value.parent_request_id !== value.request_id, 'parent request'); }
  requireBridge(!Object.hasOwn(value, 'delivery_authorized') || value.delivery_authorized === false, 'delivery authorization');
}
export function validateRequest(input) {
  const value = snapshot(input);
  record(value, 'contract_version record_type request_id correlation_id origin capability sources evidence created_at', 'delivery_authorized parent_request_id options');
  envelope(value, 'processing_request'); identifier(value.origin); requireBridge(value.capability === 'semantic_interpretation', 'capability');
  const fragments = evidenceSet(value), options = value.options || {};
  if (Object.hasOwn(value, 'options')) record(value.options, '', 'text confidence logical_note_id fragment_groups');
  if (Object.hasOwn(options, 'logical_note_id')) identifier(options.logical_note_id);
  if (fragments.size) requireBridge(!Object.hasOwn(options, 'text') && !Object.hasOwn(options, 'confidence'), 'ambiguous text');
  else { requireBridge(value.sources.length === 1, 'line-only source'); string(options.text, 'text', 32768, true); if (Object.hasOwn(options, 'confidence')) number(options.confidence, 'confidence'); }
  if (Object.hasOwn(options, 'fragment_groups')) {
    array(options.fragment_groups, 'groups', 1024, 1); const used = new Set();
    for (const group of options.fragment_groups) {
      ids(group); requireBridge(group.length >= 2 && group.every((id) => fragments.get(id)?.kind === 'text_region' && !used.has(id)), 'group references');
      group.forEach((id) => used.add(id));
      if (new Set(group.map((id) => fragments.get(id).source_id)).size > 1) requireBridge(Object.hasOwn(options, 'logical_note_id'), 'multi-page logical note');
    }
  }
  value.delivery_authorized = false; return value;
}
export function validateResult(input, originalRequest) {
  const value = snapshot(input), request = validateRequest(originalRequest);
  record(value, 'contract_version record_type result_id request_id correlation_id processor status sources evidence interpretations failures created_at delivery_authorized', 'parent_request_id');
  envelope(value, 'processing_result'); identifier(value.result_id);
  record(value.processor, 'application component version'); Object.values(value.processor).forEach((item) => identifier(item));
  choice(value.status, ['completed', 'needs_review', 'failed', 'partial'], 'result status');
  for (const key of ['request_id', 'correlation_id', 'parent_request_id', 'sources', 'evidence']) requireBridge(equal(value[key], request[key]), 'result/request identity or snapshot');
  const fragments = evidenceSet(value), covered = new Set(), seen = new Set();
  array(value.interpretations, 'interpretations', 4096); array(value.failures, 'failures', 1025);
  for (const item of value.interpretations) {
    record(item, 'interpretation_id request_id correlation_id kind content evidence_fragment_ids confidence review_state revision');
    identifier(item.interpretation_id); identifier(item.revision); requireBridge(!seen.has(item.interpretation_id), 'duplicate interpretation'); seen.add(item.interpretation_id);
    requireBridge(item.request_id === request.request_id && item.correlation_id === request.correlation_id, 'interpretation lineage');
    choice(item.kind, ['task', 'idea', 'prompt', 'question', 'reference'], 'semantic kind'); string(item.content, 'content', 32768); number(item.confidence, 'confidence');
    record(item.review_state, 'meaning_review routing_review'); Object.values(item.review_state).forEach((state) => choice(state, ['pending', 'approved', 'rejected'], 'review state'));
    ids(item.evidence_fragment_ids); requireBridge((!fragments.size || item.evidence_fragment_ids.length) && item.evidence_fragment_ids.every((id) => fragments.has(id)), 'interpretation references');
    item.evidence_fragment_ids.forEach((id) => covered.add(id));
  }
  for (const failure of value.failures) {
    record(failure, 'code evidence_fragment_ids'); choice(failure.code, ['empty_text', 'no_interpretation', 'output_limit'], 'failure code');
    ids(failure.evidence_fragment_ids); requireBridge(failure.evidence_fragment_ids.every((id) => fragments.has(id)), 'failure references'); failure.evidence_fragment_ids.forEach((id) => covered.add(id));
  }
  requireBridge(covered.size === fragments.size, 'unaccounted evidence');
  const items = value.interpretations.length, failures = value.failures.length;
  requireBridge(value.status === 'failed' ? !items && failures : value.status === 'partial' ? items && failures : items && !failures, 'status consistency');
  if (value.status === 'completed') requireBridge(value.interpretations.every((item) => item.review_state.meaning_review === 'approved') && value.evidence.every((item) => item.review_state.text_review === 'verified'), 'completed review');
  return value;
}
