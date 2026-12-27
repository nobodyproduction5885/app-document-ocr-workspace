import { createBrowserOcrSession, runKrakenOcr, runNativeOcr } from './ocr.js';
import { runtimeMetadata, runtimeVersions } from './runtime.js';
import { normalizeCapabilitySnapshot, normalizeEngineId, normalizeModelIds, normalizeOcrEngineMetadata, normalizeRuntimeMetadata } from './ocr-metadata.js';
const ENGINE_KINDS = new Set(['printed-text', 'historical-print', 'layout-aware', 'general']);
function abortError() { const error = new Error('OCR operation canceled.'); error.name = 'AbortError'; return error; }
function throwIfAborted(signal) { if (signal?.aborted) throw abortError(); }
function descriptorOf(value = {}) {
  const metadata = normalizeOcrEngineMetadata(value);
  const id = normalizeEngineId(value.id ?? metadata.engineId, '');
  if (!id) throw new Error('OCR engine requires a stable identifier.');
  return Object.freeze({
    id,
    aliases: Object.freeze((Array.isArray(value.aliases) ? value.aliases : []).map((alias) => normalizeEngineId(alias, '')).filter(Boolean).slice(0, 12)),
    label: String(value.label || id).slice(0, 120), family: String(value.family || metadata.engineFamily || id).slice(0, 120), execution: metadata.execution,
    kind: ENGINE_KINDS.has(value.kind) ? value.kind : 'general', version: String(value.version || metadata.runtime.version || '').slice(0, 120),
    models: Object.freeze(normalizeModelIds(value.models)), runtime: Object.freeze(normalizeRuntimeMetadata(value.runtime)),
    capabilities: Object.freeze(normalizeCapabilitySnapshot(value.capabilities))
  });
}
export class OcrEngineRegistry {
  constructor(engines = []) { this.engines = new Map(); this.aliases = new Map(); for (const engine of engines) this.register(engine); }
  register(engine) {
    if (!engine || typeof engine.openSession !== 'function') throw new Error('OCR engine must implement openSession().');
    const descriptor = descriptorOf(engine);
    if (this.engines.has(descriptor.id) || this.aliases.has(descriptor.id)) throw new Error(`Duplicate OCR engine identifier: ${descriptor.id}`);
    const stored = { ...engine, ...descriptor, descriptor }; this.engines.set(descriptor.id, stored);
    for (const alias of descriptor.aliases) {
      if (this.engines.has(alias) || this.aliases.has(alias)) throw new Error(`Duplicate OCR engine alias: ${alias}`);
      this.aliases.set(alias, descriptor.id);
    }
    return stored;
  }
  resolve(id) { const key = normalizeEngineId(id, ''); return this.engines.get(key) || this.engines.get(this.aliases.get(key)) || null; }
  list() { return [...this.engines.values()].map((engine) => engine.descriptor); }
  async diagnostics(context = {}) {
    const results = [];
    for (const engine of this.engines.values()) {
      let diagnostic;
      try { diagnostic = typeof engine.diagnose === 'function' ? await engine.diagnose(context) : { available: true }; }
      catch { diagnostic = { available: false, reason: 'Engine diagnostics failed.' }; }
      results.push({ ...engine.descriptor, ...diagnostic, descriptor: engine.descriptor });
    }
    return results;
  }
}
function resultMetadata(descriptor, config, version = descriptor.version) {
  const languages = Array.isArray(config.languages) && config.languages.length ? config.languages : ['eng'];
  return {
    engineId: descriptor.id, engineFamily: descriptor.family, execution: descriptor.execution,
    models: descriptor.models.length ? descriptor.models : languages.map((language) => `tessdata:${language}`),
    runtime: { ...descriptor.runtime, version: version || descriptor.runtime.version }, capabilities: descriptor.capabilities
  };
}
export function createBrowserTesseractEngine({ sessionFactory = createBrowserOcrSession, version = runtimeVersions.tesseract } = {}) {
  const descriptor = descriptorOf({
    id: 'tesseract-browser', aliases: ['browser', 'tesseract.js'], label: 'Browser Tesseract', family: 'tesseract',
    execution: 'browser', kind: 'printed-text', version, runtime: runtimeMetadata.tesseract,
    capabilities: { progress: true, cancellation: true, layout: true, confidence: true, persistentSession: true, segmentationModes: ['1','3','4','6','11','12','13'] }
  });
  return { ...descriptor, descriptor,
    async diagnose() { return { available: true, version, reason: '', languages: [] }; },
    async openSession(config = {}) {
      const signal = config.signal; throwIfAborted(signal);
      const session = await sessionFactory({ languages: config.languages, psm: config.psm, onProgress: config.onProgress });
      let closed = false;
      const close = async () => { if (closed) return; closed = true; await session.terminate?.(); };
      signal?.addEventListener('abort', () => { void close(); }, { once: true });
      return { descriptor,
        async recognize(imageDataUrl, pageWidth, pageHeight) {
          throwIfAborted(signal); const result = await session.recognize(imageDataUrl, pageWidth, pageHeight); throwIfAborted(signal);
          return { ...result, ...resultMetadata(descriptor, config, result.engineVersion || version) };
        }, close };
    }
  };
}
export function createNativeTesseractEngine({ status = {}, runner = runNativeOcr } = {}) {
  const descriptor = descriptorOf({
    id: 'tesseract-native', aliases: ['native','native-tesseract'], label: 'Native Tesseract', family: 'tesseract',
    execution: 'local-server', kind: 'printed-text', version: status.version || '',
    runtime: { name: 'tesseract', version: status.version || '', source: 'local-executable', integrity: '' },
    capabilities: { progress: true, cancellation: false, layout: true, confidence: true, persistentSession: false, languages: status.languages || [], segmentationModes: ['1','3','4','6','11','12','13'] }
  });
  return { ...descriptor, descriptor,
    async diagnose() { return { available: Boolean(status.available), version: status.version || '', languages: Array.isArray(status.languages) ? [...status.languages] : [], reason: status.available ? '' : (status.error || 'Native Tesseract is unavailable.') }; },
    async openSession(config = {}) {
      if (!status.available) throw new Error(status.error || 'Native Tesseract is unavailable.');
      const signal = config.signal; throwIfAborted(signal); let closed = false;
      return { descriptor,
        async recognize(imageDataUrl, pageWidth, pageHeight) {
          if (closed) throw new Error('The OCR session has already been closed.'); throwIfAborted(signal);
          const result = await runner({ imageDataUrl, languages: config.languages, psm: config.psm, pageWidth, pageHeight, onProgress: config.onProgress, signal });
          throwIfAborted(signal); return { ...result, ...resultMetadata(descriptor, config, result.engineVersion || status.version || '') };
        },
        async close() { closed = true; }
      };
    }
  };
}

export function createKrakenEngine({ status = {}, runner = runKrakenOcr } = {}) {
  const descriptor = descriptorOf({
    id: 'kraken-local', aliases: ['kraken'], label: 'Kraken', family: 'kraken',
    execution: 'local-server', kind: 'historical-print', version: status.version || '',
    models: status.modelId ? [status.modelId] : [],
    runtime: { name: 'kraken', version: status.version || '', source: 'local-executable', integrity: '' },
    capabilities: { progress: true, cancellation: false, layout: true, confidence: true, persistentSession: false, models: status.modelId ? [status.modelId] : [] }
  });
  return { ...descriptor, descriptor,
    async diagnose() {
      return { available: Boolean(status.available), version: status.version || '', models: status.modelId ? [status.modelId] : [],
        reason: status.available ? '' : (status.error || 'Kraken is unavailable or has no configured model.') };
    },
    async openSession(config = {}) {
      if (!status.available) throw new Error(status.error || 'Kraken is unavailable or has no configured model.');
      const signal = config.signal; throwIfAborted(signal); let closed = false;
      return { descriptor,
        async recognize(imageDataUrl, pageWidth, pageHeight) {
          if (closed) throw new Error('The OCR session has already been closed.'); throwIfAborted(signal);
          const result = await runner({ imageDataUrl, pageWidth, pageHeight, onProgress: config.onProgress, signal });
          throwIfAborted(signal); return { ...result, ...resultMetadata(descriptor, config, result.engineVersion || status.version || '') };
        },
        async close() { closed = true; }
      };
    }
  };
}

export function createDefaultOcrEngineRegistry({ serverStatus = {}, browser = {}, native = {}, kraken = {} } = {}) {
  return new OcrEngineRegistry([
    createBrowserTesseractEngine(browser),
    createNativeTesseractEngine({ status: serverStatus.nativeTesseract || {}, ...native }),
    createKrakenEngine({ status: serverStatus.kraken || {}, ...kraken })
  ]);
}
