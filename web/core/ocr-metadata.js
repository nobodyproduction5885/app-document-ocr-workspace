const ENGINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const MODEL_ID_RE = /^[^\\/\r\n]{1,160}$/;
const LANGUAGE_RE = /^[A-Za-z0-9_]{1,80}$/;
const EXECUTIONS = new Set(['browser', 'local-server', 'imported', 'unknown']);
function text(value, maximum = 160) { return String(value ?? '').trim().slice(0, maximum); }
function uniqueStrings(value, { maximum = 16, itemMaximum = 160, pattern = null } = {}) {
  const input = Array.isArray(value) ? value : [];
  const result = []; const seen = new Set();
  for (const entry of input) {
    const item = text(entry, itemMaximum);
    if (!item || seen.has(item) || (pattern && !pattern.test(item))) continue;
    seen.add(item); result.push(item); if (result.length >= maximum) break;
  }
  return result;
}
export function normalizeEngineId(value, fallback = 'unknown-ocr') {
  const candidate = text(value, 120); return ENGINE_ID_RE.test(candidate) ? candidate : fallback;
}
export function normalizeModelIds(value) {
  return uniqueStrings(value, { maximum: 16, itemMaximum: 160, pattern: MODEL_ID_RE });
}
export function normalizeRuntimeMetadata(value = {}) {
  const source = value && typeof value === 'object' ? value : {};
  return { name: text(source.name, 120), version: text(source.version, 120), source: text(source.source, 500), integrity: text(source.integrity, 200) };
}
export function normalizeCapabilitySnapshot(value = {}) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    progress: Boolean(source.progress), cancellation: Boolean(source.cancellation), layout: Boolean(source.layout),
    confidence: Boolean(source.confidence), persistentSession: Boolean(source.persistentSession),
    languages: uniqueStrings(source.languages, { maximum: 64, itemMaximum: 80, pattern: LANGUAGE_RE }),
    segmentationModes: uniqueStrings(source.segmentationModes, { maximum: 20, itemMaximum: 40 }),
    models: normalizeModelIds(source.models)
  };
}
export function normalizeOcrEngineMetadata(value = {}, fallback = {}) {
  const source = value && typeof value === 'object' ? value : {};
  const base = fallback && typeof fallback === 'object' ? fallback : {};
  const engineId = normalizeEngineId(source.engineId ?? base.engineId ?? source.engine ?? base.engine, 'unknown-ocr');
  const executionCandidate = text(source.execution ?? base.execution, 40);
  return {
    engineId,
    engineFamily: text(source.engineFamily ?? base.engineFamily ?? source.engine ?? base.engine, 120),
    execution: EXECUTIONS.has(executionCandidate) ? executionCandidate : 'unknown',
    models: normalizeModelIds(source.models ?? base.models),
    runtime: normalizeRuntimeMetadata(source.runtime ?? base.runtime),
    capabilities: normalizeCapabilitySnapshot(source.capabilities ?? base.capabilities)
  };
}
