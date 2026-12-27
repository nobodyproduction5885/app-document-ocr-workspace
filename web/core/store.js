import { nowIso, uid } from './utils.js';
import { createIndexedDbStorageAdapter } from './storage-adapter.js';
const defaultStorage = createIndexedDbStorageAdapter();
import { saveFailureMessage } from './recovery.js';

function restoreObject(target, snapshot) {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, structuredClone(snapshot));
}

export function createWorkspaceStore(initialProject, { persistProject = (project) => defaultStorage.saveProject(project), onDirty = () => {}, preserveEvidence = () => false, historyBytes = Infinity, saveDelay = 500, persisted = true, setTimer = setTimeout, cancelTimer = clearTimeout } = {}) {
  const state = {
    project: initialProject,
    selectedPageId: initialProject.pages[0]?.id || null,
    selectedRegionId: initialProject.pages[0]?.regions?.[0]?.id || null,
    zoom: 0.8,
    fitMode: 'page',
    showOverlays: true,
    showProcessed: false,
    drawMode: false,
    rightTab: 'document',
    documentMode: 'blocks',
    regionFilter: 'all',
    regionSearch: '',
    dialog: null,
    busy: null,
    toast: null,
    serverStatus: null,
    projects: [],
    bhlItemPreview: null,
    bhlSelectedPages: new Set(),
    lastBatchSummary: null,
    undoStack: [],
    redoStack: [],
    lastSavedAt: null,
    transitioning: false,
    dirty: !persisted,
    saveError: ''
  };
  const listeners = new Set();
  let revision = persisted ? 0 : 1;
  let generation = 0;
  let persistedRevision = 0;
  let saveTimer = null;
  let saveInFlight = null;

  function emit(reason = 'change') { for (const listener of listeners) listener(state, reason); }

  function scheduleSave(delay = saveDelay) {
    if (saveTimer !== null || saveInFlight || state.saveError || state.transitioning) return;
    saveTimer = setTimer(() => {
      saveTimer = null;
      // Autosave reports failure through state; it must never create an unhandled rejection.
      void saveNow().catch(() => {});
    }, delay);
    saveTimer?.unref?.();
  }

  function markDirty() {
    revision += 1;
    onDirty(state.project);
    state.dirty = true;
    scheduleSave();
    emit('dirty');
    return durabilityToken();
  }

  function persistCurrentRevision() {
    if (saveInFlight) return saveInFlight;
    const savedRevision = revision;
    let succeeded = false;
    state.project.updatedAt = nowIso();
    const snapshot = structuredClone(state.project);
    saveInFlight = Promise.resolve()
      .then(() => persistProject(snapshot))
      .then(() => {
        succeeded = true;
        persistedRevision = Math.max(persistedRevision, savedRevision);
        if (revision <= savedRevision) {
          state.dirty = false;
          state.saveError = '';
          state.lastSavedAt = nowIso();
        } else {
          state.dirty = true;
        }
        emit('save');
      })
      .catch((error) => {
        state.dirty = true;
        state.saveError = saveFailureMessage(error);
        state.toast = { kind: 'error', message: `Autosave failed: ${state.saveError}` };
        emit('save-error');
        throw new Error(state.saveError);
      })
      .finally(() => {
        saveInFlight = null;
        if (succeeded && state.dirty && revision > persistedRevision) scheduleSave(0);
      });
    return saveInFlight;
  }

  function update(mutator, { reason = 'change', save = true } = {}) {
    mutator(state);
    if (save) markDirty();
    emit(reason);
  }

  function durabilityToken() { return { projectId: state.project.id, generation, revision }; }
  function isDurable(token) {
    return token?.projectId === state.project.id && token.generation === generation && token.revision <= persistedRevision;
  }

  async function replaceProject(incoming, { persisted: incomingPersisted = false, activate = () => {} } = {}) {
    if (state.transitioning) throw new Error('A project transition is already in progress.');
    state.transitioning = true;
    emit('transition');
    try {
      // Capture and drain the outgoing revision before even loading an incoming
      // saved project (including an import that has the same project ID).
      while (state.dirty) await saveNow();
      let project = typeof incoming === 'function' ? await incoming() : incoming;
      if (!project || !Array.isArray(project.pages)) throw new Error('The incoming project is unavailable.');
      while (state.dirty) await saveNow();
      if (!incomingPersisted) {
        // Importing an older export with the outgoing ID must not overwrite
        // the correction we just made durable. Preserve both local projects.
        if (project.id === state.project.id) project = { ...project, id: uid('project') };
        try { await persistProject(structuredClone(project)); }
        catch (error) { throw new Error(saveFailureMessage(error)); }
      }
      // UI mutations are disabled during transitions. Drain any programmatic
      // edits too; no timer or old write may cross the project boundary.
      while (state.dirty) await saveNow();
      activate(project);
      if (saveTimer !== null) { cancelTimer(saveTimer); saveTimer = null; }
      generation += 1;
      revision = persistedRevision = 0;
      state.project = project;
      state.selectedPageId = project.pages[0]?.id || null;
      state.selectedRegionId = project.pages[0]?.regions?.[0]?.id || null;
      state.undoStack = [];
      state.redoStack = [];
      state.lastBatchSummary = null;
      state.dirty = false;
      state.saveError = '';
      state.lastSavedAt = project.updatedAt || nowIso();
      state.showProcessed = false;
      state.drawMode = false;
      state.fitMode = 'page';
      emit('project');
      return project;
    } finally {
      state.transitioning = false;
      emit('transition');
    }
  }

  function selectedPage() { return state.project.pages.find((page) => page.id === state.selectedPageId) || null; }
  function selectedRegion() { return selectedPage()?.regions.find((region) => region.id === state.selectedRegionId) || null; }

  function recordPageHistory(pageId) {
    const page = state.project.pages.find((candidate) => candidate.id === pageId);
    if (!page) return null;
    const entry = { pageId, page: structuredClone(page) };
    state.undoStack.push(entry);
    if (state.undoStack.length > 35) state.undoStack.shift();
    while (state.undoStack.length > 1 && JSON.stringify(state.undoStack).length * 2 > historyBytes) state.undoStack.shift();
    state.redoStack = [];
    return entry;
  }

  function restorePage(entry, destination) {
    const page = state.project.pages.find((candidate) => candidate.id === entry.pageId);
    if (!page) return false;
    destination.push({ pageId: entry.pageId, page: structuredClone(page) });
    const retainedRuns = preserveEvidence() ? page.ocrRuns || [] : [];
    restoreObject(page, entry.page);
    for (const run of retainedRuns) if (!page.ocrRuns.some((saved) => saved.id === run.id)) page.ocrRuns.push(run);
    state.selectedPageId = page.id;
    if (!page.regions.some((region) => region.id === state.selectedRegionId)) state.selectedRegionId = page.regions[0]?.id || null;
    markDirty();
    emit('regions');
    return true;
  }

  function undo() { const entry = state.undoStack.pop(); return entry ? restorePage(entry, state.redoStack) : false; }
  function redo() { const entry = state.redoStack.pop(); return entry ? restorePage(entry, state.undoStack) : false; }

  async function saveNow() {
    if (saveTimer !== null) { cancelTimer(saveTimer); saveTimer = null; }
    const requestedRevision = revision;
    const requestedGeneration = generation;
    while (generation === requestedGeneration && persistedRevision < requestedRevision) {
      if (saveInFlight) await saveInFlight;
      else await persistCurrentRevision();
    }
  }

  if (!persisted) scheduleSave();

  return {
    state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit, update, replaceProject, selectedPage, selectedRegion, recordPageHistory, undo, redo, markDirty, saveNow, durabilityToken, isDurable
  };
}
