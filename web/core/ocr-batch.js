export function configuredEngineIds(settings = {}) {
  const source = Array.isArray(settings.ocrEngines) ? settings.ocrEngines : [settings.ocrEngine || 'browser'];
  const result = []; const seen = new Set();
  for (const entry of source) {
    const id = String(entry || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id); result.push(id); if (result.length >= 4) break;
  }
  return result.length ? result : ['browser'];
}

export async function openOcrEngineSessions(registry, engineIds, configFactory = () => ({})) {
  const sessions = new Map(); const failures = [];
  for (const engineId of engineIds) {
    const engine = registry.resolve(engineId);
    if (!engine) {
      failures.push({ engineId, label: engineId, message: 'OCR engine is not registered.' });
      continue;
    }
    let diagnostic;
    try { diagnostic = await engine.diagnose(); }
    catch { diagnostic = { available: false, reason: 'Engine diagnostics failed.' }; }
    if (!diagnostic.available) {
      failures.push({ engineId, label: engine.label, message: diagnostic.reason || 'OCR engine is unavailable.' });
      continue;
    }
    try {
      sessions.set(engineId, { engine, session: await engine.openSession(configFactory(engine, engineId, diagnostic)) });
    } catch (error) {
      failures.push({ engineId, label: engine.label, message: error instanceof Error ? error.message : 'OCR engine could not start.' });
    }
  }
  return { sessions, failures };
}

export function buildOcrWorkItems(pages, sessions) {
  const engineIds = [...sessions.keys()];
  return (Array.isArray(pages) ? pages : []).flatMap((page) => engineIds.map((engineId) => ({ engineId, page })));
}

export async function closeOcrEngineSessions(sessions) {
  const failures = [];
  for (const [engineId, entry] of sessions) {
    try { await entry.session.close(); }
    catch (error) { failures.push({ engineId, message: error instanceof Error ? error.message : 'OCR engine cleanup failed.' }); }
  }
  sessions.clear();
  return failures;
}
