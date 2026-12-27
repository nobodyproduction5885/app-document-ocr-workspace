import { icon } from './ui/icons.js';
import { createPage, createProject, createRegion, normalizeProject, pageAverageConfidence, REGION_TYPES } from './core/model.js?v=folio-shell-v5';
import { createWorkspaceStore } from './core/store.js?v=folio-shell-v5';
import { getCurrentProjectId, loadLocalSettings, saveLocalSettings, setCurrentProjectId, getCurrentBackend, setCurrentBackend } from './core/storage.js';
import { createStorageAdapter } from './core/storage-adapter.js';
import { FilesystemSession } from './core/filesystem-session.js';
import { createIngestionJob, runIngestionJob } from './core/ingestion.js';
import { stageFiles, pageFromSavedSource, migrateToFilesystem, resumeMigration } from './core/filesystem-workflows.js';
import { blobToDataUrl, clamp, copyText, downloadBlob, downloadText, escapeHtml, imageFile, nowIso, slugify, waitForImage } from './core/utils.js?v=folio-shell-v5';
import { bhlImageUrl, bhlPageLabel, bhlPageUrl, extractBhlResult, parseBhlReference } from './core/bhl.js';
import { mergeRegions, regionsFromPlainText, renumberRegions, splitRegion as splitCanonicalRegion } from './core/layout.js';
import { preprocessImage } from './core/preprocess.js?v=folio-shell-v5';
import { runDurableBatch } from './core/batch.js';
import { renderPdfPages } from './core/pdf.js';
import { createDefaultOcrEngineRegistry } from './core/ocr-engine.js';
import { buildOcrWorkItems, closeOcrEngineSessions, configuredEngineIds, openOcrEngineSessions } from './core/ocr-batch.js';
import { createOcrJob, runOcrJob } from './core/ocr-job.js';
import { buildOcrConsensus } from './core/ocr-consensus.js';
import { defaultExportBase, exportHtml, exportJson, exportMarkdown, exportPlainText } from './core/exporters.js?v=folio-shell-v5';
import { exportProjectZip, importProjectZipFile } from './core/archive.js';
import { acceptAlternative, applyOcrRun, buildReviewQueue, createOcrRun, dismissAlternative, findEquivalentOcrRun, findReviewTarget, replaceCanonicalWithRun, REVIEW_REASON_LABELS } from './core/evidence.js';
import { sourceBboxToProcessed, processedBboxToSource, ocrResultInSourceCoordinates } from './core/geometry.js';
import { preserveCanonicalRevision, restoreCanonicalRevision } from './core/revisions.js';
import { pendingDurabilityError, settleBatchDurability, batchSummaryText } from './core/recovery.js';
import { buildLocalSettings } from './core/settings.js';
import { exportEvidenceRequest, saveBridgeRequest, importBridgeResult, reviewInterpretation, validateBridgeHistory } from './core/capture-bridge.js';
import { MAX_WIRE_BYTES, parseWire } from './core/capture-contract.js';
import { renderCaptureBridge } from './ui/capture-bridge.js';

const root = document.querySelector('#app');
const dialogRoot = document.querySelector('#dialog-root');
const toastRoot = document.querySelector('#toast-root');

const LANGUAGES = [
  ['eng', 'English'], ['lat', 'Latin'], ['deu', 'German'], ['fra', 'French'], ['spa', 'Spanish'], ['ita', 'Italian'],
  ['nld', 'Dutch'], ['por', 'Portuguese'], ['swe', 'Swedish'], ['dan', 'Danish'], ['nor', 'Norwegian'], ['fin', 'Finnish'],
  ['ell', 'Greek'], ['grc', 'Ancient Greek'], ['heb', 'Hebrew'], ['ara', 'Arabic'], ['rus', 'Russian'], ['ukr', 'Ukrainian'],
  ['pol', 'Polish'], ['ces', 'Czech'], ['hun', 'Hungarian'], ['ron', 'Romanian'], ['tur', 'Turkish'], ['vie', 'Vietnamese'],
  ['chi_sim', 'Chinese (simplified)'], ['chi_tra', 'Chinese (traditional)'], ['jpn', 'Japanese'], ['kor', 'Korean'], ['hin', 'Hindi'],
  ['enm', 'Middle English'], ['frm', 'Middle French'], ['frk', 'Fraktur'], ['ita_old', 'Old Italian'], ['spa_old', 'Old Spanish']
];

const PSM_OPTIONS = [
  ['3', 'Automatic page segmentation'], ['1', 'Automatic with orientation detection'], ['4', 'Single column'], ['6', 'Single uniform block'],
  ['11', 'Sparse text'], ['12', 'Sparse text with orientation'], ['13', 'Single raw line']
];

const localSettings = loadLocalSettings();
const ui = {
  importTab: 'files',
  bhlUrl: '',
  bhlApiKey: localSettings.bhlApiKey || '',
  rememberBhlKey: Boolean(localSettings.bhlApiKey),
  ocrScope: 'current',
  dragActive: false,
  pagesOpen: false,
  editorOpen: false,
  drawing: null,
  toastTimer: null,
  batchAbortController: null
};

let store;
let filesystemSession = null;
let activeBackend = 'indexeddb';
const adapters = { indexeddb: createStorageAdapter(), filesystem: createStorageAdapter('filesystem') };
const loadProject = (id) => adapters.indexeddb.loadProject(id);
const saveProject = (project) => adapters.indexeddb.saveProject(project);
const persistActive = (project) => filesystemSession ? filesystemSession.persist(project) : saveProject(project);
async function listProjects() {
  const local = (await adapters.indexeddb.listProjects()).map((project) => ({ id: project.id, title: project.title,
    pages: project.pages.length, updatedAt: project.updatedAt, backend: 'indexeddb' }));
  try { return [...await adapters.filesystem.listProjects(), ...local]; }
  catch { showToast('Filesystem projects are unavailable. Browser projects remain available.', 'warning'); return local; }
}
async function jobSummaries(id) {
  try { return await adapters.filesystem.listJobs(id); }
  catch { showToast('Saved jobs could not be read. Committed pages remain available; use Scan recovery.', 'warning'); return []; }
}
async function filesystemBundle(id) {
  const session = await FilesystemSession.open(adapters.filesystem, id);
  session.pinned = session.project.pages[0]?.id || null;
  if (session.pinned) await session.loadPage(session.pinned);
  return { project: session.project, session, backend: 'filesystem' };
}
async function transitionBundle(factory) {
  if (ui.batchAbortController || ui.ingestionControl) throw new Error('Wait for the active job to pause before switching projects.');
  let bundle;
  await store.replaceProject(async () => { bundle = await factory(); return bundle.project; }, {
    persisted: true,
    activate(project) {
      filesystemSession = bundle.session || null;
      activeBackend = bundle.backend;
      setCurrentBackend(activeBackend);
      setCurrentProjectId(project.id);
      ui.jobs = [];
    }
  });
  if (filesystemSession) ui.jobs = await jobSummaries(store.state.project.id);
}


function currentPage() { const page = store?.selectedPage(); return page?._unloaded ? null : page || null; }
function currentRegion() { return store?.selectedRegion() || null; }
function selectedImage(page = currentPage()) {
  if (!page) return { dataUrl: '', width: 1, height: 1 };
  if (store.state.showProcessed && page.image.processedDataUrl) {
    return { dataUrl: page.image.processedDataUrl, width: page.image.processedWidth || page.image.width, height: page.image.processedHeight || page.image.height };
  }
  return { dataUrl: page.image.originalDataUrl, width: page.image.width, height: page.image.height };
}

function confidenceClass(value) {
  if (!Number.isFinite(value)) return 'unknown';
  if (value < store.state.project.settings.confidenceThreshold) return 'low';
  if (value < 86) return 'mid';
  return 'high';
}

function showToast(message, kind = 'success', timeout = 4200) {
  store.state.toast = { message, kind };
  renderToast();
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => { store.state.toast = null; renderToast(); }, timeout);
}

function renderToast() {
  const toast = store?.state.toast;
  if (!toast) { toastRoot.innerHTML = ''; return; }
  const iconName = toast.kind === 'error' ? 'warning' : toast.kind === 'warning' ? 'warning' : 'check';
  toastRoot.innerHTML = `<div class="toast-stack"><div class="toast ${escapeHtml(toast.kind)}">${icon(iconName, 18)}<div>${escapeHtml(toast.message)}</div><button data-action="dismiss-toast" aria-label="Dismiss">${icon('close', 16)}</button></div></div>`;
}

function setBusy(title, detail = '', progress = 0, { cancelable = false } = {}) {
  store.state.busy = { title, detail, progress, cancelable };
  renderBusy();
  refreshWorkControls();
}
function updateBusy(detail, progress) {
  if (!store.state.busy) return;
  store.state.busy.detail = detail;
  store.state.busy.progress = clamp(Number(progress) || 0, 0, 1);
  renderBusy();
}
function clearBusy() { store.state.busy = null; renderBusy(); refreshWorkControls(); }
function renderBusy() {
  document.querySelector('.busy-overlay')?.remove();
  const busy = store?.state.busy;
  if (!busy) return;
  const wrapper = document.createElement('div');
  wrapper.className = 'busy-overlay';
  wrapper.innerHTML = `<section class="busy-card" role="status" aria-live="polite"><h3>${escapeHtml(busy.title)}</h3><p>${escapeHtml(busy.detail || 'Working…')}</p><div class="progress-track"><div class="progress-fill" style="width:${Math.round((busy.progress || 0) * 100)}%"></div></div>${busy.cancelable ? `${ui.ingestionControl ? '<button class="button compact" data-action="pause-ingestion">Pause after current page</button>' : ''}<button class="button compact" data-action="cancel-batch">Cancel after current item</button>` : ''}</section>`;
  document.body.append(wrapper);
}

function sourceIdentity(source = {}) {
  if (source.kind === 'bhl' && source.bhlPageId) return `bhl:${source.bhlPageId}`;
  if (source.importIdentity) return String(source.importIdentity);
  if (source.originalUrl) return `url:${source.originalUrl}`;
  return '';
}

function hasSourceIdentity(identity) {
  return Boolean(identity) && store.state.project.pages.some((page) => sourceIdentity(page.source) === identity);
}

function fileIdentity(file, prefix = 'local') {
  return `${prefix}:${String(file.name || '').slice(0, 180)}:${Number(file.size) || 0}:${Number(file.lastModified) || 0}:${String(file.type || '').slice(0, 80)}`;
}

function batchItemLabel(item) {
  if (item?.name) return String(item.name);
  if (item?.label) return String(item.label);
  if (item?.id) return String(item.id);
  return 'item';
}

function rememberBatchSummary(operation, summary, {
  completedLabel = 'item', completedCount = summary.completed.length, failures = summary.failed
} = {}) {
  const pending = failures.flatMap((failure) => failure.error?.pendingDurability ? [failure.error.pendingDurability] : []);
  const compact = {
    operation, total: summary.total, completedLabel,
    completed: Math.max(0, completedCount - (operation === 'Source import' ? pending.reduce((sum, item) => sum + item.count, 0) : 0)),
    pending,
    failed: failures.filter((failure) => !failure.error?.pendingDurability)
      .map((failure) => ({ index: failure.index, item: batchItemLabel(failure.item), message: failure.message })),
    remaining: summary.remaining, canceled: summary.canceled
  };
  store.state.lastBatchSummary = compact;
  settleBatchDurability(compact, store.isDurable);
  showToast(batchSummaryText(compact), compact.failed.length || compact.pending.length || compact.canceled ? 'warning' : 'success', 9000);
  refreshSaveIndicator();
  return compact;
}

async function commitCompletedResult(result, { index, total } = {}) {
  if (!result || typeof result !== 'object') throw new Error('A completed Folio batch result is required.');
  if (result.kind === 'page') {
    const identity = sourceIdentity(result.page?.source);
    if (identity && hasSourceIdentity(identity)) throw new Error(`This source was already imported: ${result.page.source.fileName || result.page.label}.`);
    const selectFirstPage = !store.state.selectedPageId;
    store.state.project.pages.push(result.page);
    if (selectFirstPage) {
      store.state.selectedPageId = result.page.id;
      store.state.selectedRegionId = result.page.regions[0]?.id || null;
    }
  } else if (result.kind === 'ocr') {
    if (findEquivalentOcrRun(result.page, result.run)) return { deduplicated: true };
    const history = store.recordPageHistory(result.page.id);
    try {
      applyOcrRun(result.page, result.run, { mode: result.mode });
      result.page.image.processedRotation = result.processed.rotation;
      result.page.image.processedDataUrl = result.processed.dataUrl;
      result.page.image.processedWidth = result.processed.width;
      result.page.image.processedHeight = result.processed.height;
    } catch (error) {
      if (history && store.state.undoStack.at(-1) === history) store.state.undoStack.pop();
      throw error;
    }
  } else {
    throw new Error('Unsupported Folio batch result.');
  }

  if (filesystemSession) filesystemSession.pinned = store.state.selectedPageId;
  const token = store.markDirty();
  try {
    await store.saveNow();
  } catch (error) {
    throw pendingDurabilityError(error, token, result.page.label);
  }
  updateBusy(`Saved ${index + 1} of ${total}`, (index + 1) / total);
  return { deduplicated: false };
}


const DURABILITY_ACTIONS = new Set(['run-ocr', 'import-bhl-selected', 'read-clipboard', 'delete-page', 'delete-region',
  'merge-next', 'split-region', 'duplicate-region', 'restore-ocr-run', 'restore-canonical-revision',
  'replace-with-local-text', 'replace-with-bhl-text', 'delete-project', 'duplicate-project', 'undo', 'redo',
  'open-capture-bridge', 'bridge-export', 'bridge-import', 'bridge-revise', 'bridge-download']);

function workAllowed() {
  if (ui.pageLoading) return false;
  if (store.state.saveError || store.state.transitioning || store.state.busy) {
    showToast(store.state.saveError ? 'Save failed. Retry save or export the current project before starting more work.' : 'Wait for the current operation to finish.', 'warning');
    return false;
  }
  return true;
}

function refreshWorkControls() {
  if (!store) return;
  for (const field of root.querySelectorAll('input, textarea, select')) {
    const blocked = Boolean(store.state.transitioning || store.state.busy);
    if (blocked && !field.disabled) { field.dataset.transitionDisabled = 'true'; field.disabled = true; }
    else if (!blocked && field.dataset.transitionDisabled) { field.disabled = false; delete field.dataset.transitionDisabled; }
  }
  for (const control of document.querySelectorAll('[data-action]')) {
    if (!DURABILITY_ACTIONS.has(control.dataset.action)) continue;
    const blocked = Boolean(store.state.saveError || store.state.transitioning || store.state.busy);
    if (blocked && !control.disabled) { control.dataset.durabilityDisabled = 'true'; control.disabled = true; }
    else if (!blocked && control.dataset.durabilityDisabled) { control.disabled = false; delete control.dataset.durabilityDisabled; }
  }
}

function renderRecovery() {
  const error = store.state.saveError;
  const summary = store.state.lastBatchSummary;
  if (!error && !summary) return '';
  return `<section class="save-recovery" ${error ? 'role="alert"' : 'role="status"'}>${error ? `<div><strong>Save failed</strong><p>${escapeHtml(error)}</p></div><div class="evidence-actions"><button class="button compact" data-action="retry-save">Retry save</button><button class="button compact" data-action="open-export">Export rescue copy</button></div>` : ''}${summary ? `<p data-batch-summary>${escapeHtml(batchSummaryText(summary))}</p>` : ''}</section>`;
}

async function retrySave() {
  try {
    await store.saveNow();
    settleBatchDurability(store.state.lastBatchSummary, store.isDurable);
    if (store.state.dirty) showToast('Earlier changes saved. Newer changes still need Retry save.', 'warning');
    else showToast(store.state.lastBatchSummary ? batchSummaryText(store.state.lastBatchSummary) : 'Project saved locally.');
  } catch { /* persistent recovery panel already contains the sanitized error */ }
  refreshSaveIndicator();
}

async function transitionToProject(incoming, options = {}) {
  await transitionBundle(async () => {
    let project = typeof incoming === 'function' ? await incoming() : incoming;
    if (!options.persisted) {
      if (await loadProject(project.id)) project = { ...project, id: createProject().id };
      await saveProject(project);
    }
    return { project, backend: 'indexeddb' };
  });
}

function regionStats() {
  if (filesystemSession) return filesystemSession.stats();
  let regions = 0, verified = 0;
  for (const page of store.state.project.pages) {
    regions += page.regions.length;
    verified += page.regions.filter((region) => region.verified).length;
  }
  return { regions, verified, review: buildReviewQueue(store.state.project).length };
}

function renderTopbar() {
  const state = store.state;
  return `<header class="topbar">
    <div class="brand">
      <button class="button ghost icon-only mobile-menu" data-action="toggle-pages" aria-label="Toggle pages">${icon('menu')}</button>
      <div class="brand-mark"><img src="/assets/icon.svg" alt=""></div>
      <div class="project-heading">
        <input class="project-title-input" data-field="project-title" value="${escapeHtml(state.project.title)}" aria-label="Project title">
        <span class="backend-label">${activeBackend === 'filesystem' ? 'Filesystem · Folio projects on this device' : 'IndexedDB · this browser'}</span><div class="project-status"><span class="status-dot ${state.dirty ? 'dirty' : ''}"></span>${state.saveError ? 'Save failed' : state.dirty ? 'Saving changes…' : state.lastSavedAt ? `Saved ${new Date(state.lastSavedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Saved locally'}</div>
      </div>
    </div>
    <div class="topbar-center">
      <button class="button ghost icon-only" data-action="undo" title="Undo region edit (Ctrl+Z)" ${state.undoStack.length ? '' : 'disabled'}>${icon('undo')}</button>
      <button class="button ghost icon-only" data-action="redo" title="Redo region edit (Ctrl+Y)" ${state.redoStack.length ? '' : 'disabled'}>${icon('redo')}</button>
    </div>
    <div class="topbar-actions">
      <button class="button" data-action="open-import">${icon('import')}<span class="button-label">Import</span></button>
      <button class="button primary" data-action="open-ocr" ${currentPage() ? '' : 'disabled'}>${icon('play')}<span class="button-label">Recognize</span></button>
      <button class="button" data-action="open-export" ${currentPage() ? '' : 'disabled'}>${icon('export')}<span class="button-label">Export</span></button>
      <button class="button ghost icon-only" data-action="open-settings" title="Settings">${icon('settings')}</button>
    </div>
  </header>`;
}

function renderPageRow(page, index) {
  const selected = page.id === store.state.selectedPageId;
  const confidence = page._unloaded ? null : pageAverageConfidence(page);
  return `<div class="page-row ${selected ? 'selected' : ''}" data-action="select-page" data-page-id="${page.id}" role="button" tabindex="0" aria-current="${selected ? 'page' : 'false'}">
    <div class="page-thumb">${page.image.originalDataUrl ? `<img src="${page.image.originalDataUrl}" alt="">` : ''}</div>
    <div class="page-row-content"><span class="page-row-title">${escapeHtml(page.label)}</span><div class="page-row-meta"><span>${page._summary?.regions ?? page.regions.length} regions</span><span class="confidence-mini">${confidence == null ? '—' : `${Math.round(confidence)}%`}</span></div></div>
    <div class="page-row-controls">
      <button data-action="page-up" data-page-id="${page.id}" title="Move page up" ${index === 0 ? 'disabled' : ''}>${icon('up', 13)}</button>
      <button data-action="page-down" data-page-id="${page.id}" title="Move page down" ${index === store.state.project.pages.length - 1 ? 'disabled' : ''}>${icon('down', 13)}</button>
    </div>
  </div>`;
}

function renderLeftPanel() {
  const pages = store.state.project.pages;
  const stats = regionStats();
  return `<aside class="left-panel">
    <div class="sidebar-head"><span class="section-label">Pages</span><button class="button ghost icon-only compact" data-action="open-import" title="Add pages">${icon('plus', 15)}</button></div>
    <div class="page-list">${pages.length ? pages.map(renderPageRow).join('') : `<div class="source-empty" style="padding:16px 8px">No pages imported.</div>`}</div>
    <div class="sidebar-footer">
      <button class="button" data-action="open-projects">${icon('projects', 15)}<span>Projects</span></button>
      ${filesystemSession ? '<button class="button" data-action="open-jobs">Jobs and recovery</button>' : ''}<div class="project-stats"><div class="project-stat"><strong>${pages.length}</strong><span>Pages</span></div><div class="project-stat"><strong>${stats.regions}</strong><span>Regions</span></div><div class="project-stat"><strong>${stats.review}</strong><span>Review</span></div></div>
    </div>
  </aside>`;
}

function renderRegionBoxes(page, width, height) {
  if (!store.state.showOverlays) return '';
  return page.regions.toSorted((a, b) => a.order - b.order).map((region) => {
    const selected = region.id === store.state.selectedRegionId;
    const bbox = store.state.showProcessed && page.image.processedDataUrl
      ? sourceBboxToProcessed(region.bbox, page.image.width, page.image.height, page.image.processedRotation) : region.bbox;
    const left = clamp(bbox.x / width * 100, 0, 100);
    const top = clamp(bbox.y / height * 100, 0, 100);
    const boxWidth = clamp(bbox.w / width * 100, .2, 100 - left);
    const boxHeight = clamp(bbox.h / height * 100, .2, 100 - top);
    return `<button class="region-box ${confidenceClass(region.confidence)} ${selected ? 'selected' : ''} ${region.verified ? 'verified' : ''} ${region.ignored ? 'ignored' : ''}" data-action="select-region" data-region-id="${region.id}" title="${escapeHtml(region.type)} · ${region.confidence == null ? 'confidence unavailable' : `${region.confidence.toFixed(1)}% confidence`}" style="left:${left}%;top:${top}%;width:${boxWidth}%;height:${boxHeight}%"><span class="region-order">${region.order}</span><span class="sr-only">Select region ${region.order}</span></button>`;
  }).join('');
}

function renderStage() {
  const page = currentPage();
  if (!page) {
    return `<main class="stage"><div class="stage-toolbar"><div class="tool-group"><span class="section-label">Document canvas</span></div></div><div class="stage-scroller"><div class="stage-canvas"><div class="stage-empty"><div class="stage-empty-icon">${icon('scan', 34)}</div><h2>Turn page images into structured text</h2><p>Import a screen snip, image, PDF, or Biodiversity Heritage Library page. Folio preserves regions, reading order, confidence, languages, source metadata, and corrections.</p><div class="empty-actions"><button class="button primary" data-action="open-import">${icon('import')} Import source</button><button class="button" data-action="load-demo">${icon('spark')} Open structured demo</button></div></div></div></div><div class="stage-status"><span>Local-first workspace</span><span>TXT · Markdown · HTML · JSON · ZIP</span></div></main>`;
  }
  const image = selectedImage(page);
  const zoom = store.state.zoom;
  return `<main class="stage">
    <div class="stage-toolbar">
      <div class="tool-group"><button class="button ghost icon-only compact" data-action="zoom-out" title="Zoom out">${icon('zoomOut', 15)}</button><span class="zoom-label">${Math.round(zoom * 100)}%</span><button class="button ghost icon-only compact" data-action="zoom-in" title="Zoom in">${icon('zoomIn', 15)}</button><button class="button ghost compact ${store.state.fitMode === 'page' ? 'active' : ''}" data-action="fit-page">${icon('fit', 14)} Page</button><button class="button ghost compact ${store.state.fitMode === 'width' ? 'active' : ''}" data-action="fit-width">Width</button></div>
      <div class="tool-group"><button class="button ghost icon-only compact ${store.state.showOverlays ? 'active' : ''}" data-action="toggle-overlays" title="Toggle OCR regions">${icon(store.state.showOverlays ? 'eye' : 'eyeOff', 15)}</button><button class="button ghost compact ${store.state.drawMode ? 'active' : ''}" data-action="toggle-draw" title="Draw a manual text region">${icon('draw', 14)} Draw</button><button class="button ghost compact ${store.state.showProcessed ? 'active' : ''}" data-action="toggle-processed" ${page.image.processedDataUrl ? '' : 'disabled'}>Processed</button><button class="button ghost icon-only compact danger" data-action="delete-page" title="Delete page">${icon('trash', 14)}</button></div>
    </div>
    <div class="stage-scroller"><div class="stage-canvas"><div class="page-sheet" data-page-sheet style="width:${Math.max(1, image.width * zoom)}px;height:${Math.max(1, image.height * zoom)}px;cursor:${store.state.drawMode ? 'crosshair' : 'default'}"><img src="${image.dataUrl}" alt="${escapeHtml(page.label)}"><div class="region-overlay">${renderRegionBoxes(page, image.width, image.height)}</div></div></div></div>
    <div class="stage-status"><span>${escapeHtml(page.label)} · ${image.width} × ${image.height}px${page.source.kind === 'bhl' ? ` · BHL PageID ${escapeHtml(page.source.bhlPageId)}` : ''}</span><span>${page._summary?.regions ?? page.regions.length} regions · ${page.regions.filter((region) => region.verified).length} verified</span></div>
  </main>`;
}

function filteredRegions(page) {
  const query = store.state.regionSearch.trim().toLowerCase();
  return page.regions.filter((region) => {
    if (store.state.regionFilter === 'low' && !(Number.isFinite(region.confidence) && region.confidence < store.state.project.settings.confidenceThreshold)) return false;
    if (store.state.regionFilter === 'unverified' && region.verified) return false;
    if (store.state.regionFilter === 'ignored' && !region.ignored) return false;
    return !query || region.text.toLowerCase().includes(query) || region.type.toLowerCase().includes(query);
  }).toSorted((a, b) => a.order - b.order);
}

function renderRegionCard(region) {
  const selected = region.id === store.state.selectedRegionId;
  return `<article class="region-card ${selected ? 'selected' : ''} ${region.ignored ? 'ignored' : ''}" data-region-card="${region.id}" data-action="select-region" data-region-id="${region.id}">
    <div class="region-index"><span>${region.order}</span><div class="confidence-dot ${confidenceClass(region.confidence)}"></div></div>
    <div class="region-content">
      <div class="region-card-head"><span class="region-type-label">${escapeHtml(REGION_TYPES.find(([value]) => value === region.type)?.[1] || region.type)}</span><div class="region-actions"><button class="mini-action ${region.verified ? 'verified' : ''}" data-action="toggle-verified" data-region-id="${region.id}" title="${region.verified ? 'Mark unverified' : 'Mark verified'}">${icon('verify', 14)}</button><button class="mini-action" data-action="region-up" data-region-id="${region.id}" title="Move earlier">${icon('up', 13)}</button><button class="mini-action" data-action="region-down" data-region-id="${region.id}" title="Move later">${icon('down', 13)}</button></div></div>
      <textarea class="region-textarea" data-field="region-text" data-region-id="${region.id}" rows="${Math.min(8, Math.max(2, String(region.text).split('\n').length))}">${escapeHtml(region.text)}</textarea>
      <div class="region-meta-line"><span>${region.confidence == null ? 'confidence —' : `${region.confidence.toFixed(1)}% confidence`}</span><span>${escapeHtml(region.source)}</span>${region.language ? `<span>${escapeHtml(region.language)}</span>` : ''}</div>
    </div>
  </article>`;
}

function previewRegion(region) {
  const text = escapeHtml(region.text).replace(/\n/g, '<br>');
  if (region.ignored || !text) return '';
  switch (region.type) {
    case 'title': return `<h1>${text}</h1>`;
    case 'heading-1': return `<h2>${text}</h2>`;
    case 'heading-2': return `<h3>${text}</h3>`;
    case 'heading-3': return `<h4>${text}</h4>`;
    case 'list-item': return `<ul><li>${text.replace(/^\s*(?:[-–—•*]|\d+[.)])\s*/, '')}</li></ul>`;
    case 'blockquote': return `<blockquote>${text}</blockquote>`;
    case 'caption': return `<p class="preview-caption"><em>${text}</em></p>`;
    case 'footnote': return `<p class="preview-footnote">${text}</p>`;
    case 'table': return `<pre>${text}</pre>`;
    case 'page-number': return store.state.project.settings.includeRunningText ? `<p class="preview-page-number">${text}</p>` : '';
    case 'header':
    case 'footer': return '';
    default: return `<p>${text}</p>`;
  }
}

function renderDocumentPanel(page) {
  const regions = filteredRegions(page);
  const body = store.state.documentMode === 'preview'
    ? `<div class="document-preview">${page.regions.toSorted((a, b) => a.order - b.order).map(previewRegion).join('') || '<p>No reconstructed text yet.</p>'}</div>`
    : `<div class="region-list">${regions.length ? regions.map(renderRegionCard).join('') : `<div class="no-regions">${icon('scan', 30)}<strong>${page.regions.length ? 'No regions match this filter' : 'No transcription regions yet'}</strong><p>${page.regions.length ? 'Change the filter or search text.' : 'Run OCR, use BHL text as a draft, or draw a manual region on the page.'}</p>${page.regions.length ? '' : `<button class="button primary" data-action="open-ocr">${icon('play', 15)} Recognize page</button>`}</div>`}</div>`;
  return `<div class="document-toolbar"><div class="search-field">${icon('search', 14)}<input data-field="region-search" value="${escapeHtml(store.state.regionSearch)}" placeholder="Find in page…"></div><select class="select" style="width:100px;height:29px;padding:3px 6px" data-field="region-filter"><option value="all" ${store.state.regionFilter === 'all' ? 'selected' : ''}>All</option><option value="low" ${store.state.regionFilter === 'low' ? 'selected' : ''}>Low confidence</option><option value="unverified" ${store.state.regionFilter === 'unverified' ? 'selected' : ''}>Unverified</option><option value="ignored" ${store.state.regionFilter === 'ignored' ? 'selected' : ''}>Ignored</option></select><div class="segmented"><button data-action="document-mode" data-mode="blocks" class="${store.state.documentMode === 'blocks' ? 'active' : ''}">Edit</button><button data-action="document-mode" data-mode="preview" class="${store.state.documentMode === 'preview' ? 'active' : ''}">Preview</button></div></div>${body}`;
}

function renderReasonBadges(reasons = []) {
  return reasons.map((reason) => `<span class="evidence-badge">${escapeHtml(REVIEW_REASON_LABELS[reason] || reason)}</span>`).join('');
}

function renderEvidencePanel(page) {
  const queue = buildReviewQueue(store.state.project);
  const queueLength = filesystemSession ? regionStats().review : queue.length;
  const queueIndex = filesystemSession ? filesystemSession.reviewPosition(page.id, store.state.selectedRegionId)
    : queue.findIndex((entry) => entry.pageId === page.id && entry.regionId === store.state.selectedRegionId);
  const region = currentRegion();
  const alternatives = Array.isArray(region?.alternatives) ? region.alternatives : [];
  const runs = Array.isArray(page.ocrRuns) ? page.ocrRuns : [];
  const consensus = buildOcrConsensus(runs, { calibrations: store.state.project.settings.ocrCalibration || {} });
  const notableConsensus = consensus.clusters.filter((cluster) => cluster.supportingRunIds.length > 1 || cluster.outlierRunIds.length).slice(0, 10);
  const consensusHtml = runs.length < 2 ? '<div class="source-empty">Run at least two OCR engines to calculate advisory consensus.</div>' : notableConsensus.length
    ? notableConsensus.map((cluster) => `<article class="evidence-card"><div class="evidence-card-head"><strong>${escapeHtml(cluster.consensusText || 'Blank reading')}</strong><span>${cluster.supportingRunIds.length}/${Math.max(1, cluster.supportingRunIds.length + cluster.outlierRunIds.length)} runs</span></div><div class="evidence-meta">agreement ${(cluster.agreement * 100).toFixed(0)}% · coverage ${(cluster.coverage * 100).toFixed(0)}%${Number.isFinite(cluster.calibratedConfidence) ? ` · calibrated ${cluster.calibratedConfidence.toFixed(1)}%` : ''}</div>${cluster.outlierRunIds.length ? `<div class="evidence-meta">Outliers: ${cluster.outlierRunIds.map(escapeHtml).join(', ')}</div>` : ''}</article>`).join('')
    : '<div class="source-empty">The retained runs have no comparable cross-engine regions yet.</div>';
  const runCards = runs.length ? runs.toReversed().map((run) => `<article class="evidence-card"><div class="evidence-card-head"><strong>${escapeHtml(run.engineId || run.engine || 'OCR evidence')}</strong><span>${escapeHtml(run.origin || 'local')}</span></div><div class="evidence-meta">${escapeHtml(run.engineVersion || 'version unavailable')} · ${escapeHtml((run.models || []).join(', ') || 'model unspecified')} · ${escapeHtml((run.languages || []).join('+') || 'language unavailable')} · PSM ${escapeHtml(run.pageSegmentationMode || '—')}</div><div class="evidence-meta">${escapeHtml(run.completedAt || 'timestamp unavailable')} · ${Number.isFinite(run.meanConfidence) ? `${run.meanConfidence.toFixed(1)}%` : 'confidence unavailable'} · ${run.regions?.length || 0} regions</div><div class="evidence-fingerprint">Fingerprint ${escapeHtml(run.textFingerprint || 'unavailable')}</div><button class="button compact" data-action="restore-ocr-run" data-run-id="${escapeHtml(run.id)}" ${run.regions?.length ? '' : 'disabled title="Raw text only; use Sources to create an estimated draft."'}>Restore as canonical…</button></article>`).join('') : '<div class="source-empty">No immutable OCR evidence has been recorded for this page.</div>';
  const revisions = page.canonicalRevisions || [];
  const revisionCards = revisions.toReversed().map((revision) => `<article class="evidence-card"><strong>${escapeHtml(revision.reason)}</strong><div class="evidence-meta">${escapeHtml(revision.createdAt)} · ${revision.regions.length} regions</div><div class="evidence-meta">${revision.runId ? `Related OCR: ${escapeHtml(runs.find((run) => run.id === revision.runId)?.engine || 'OCR')} · ${escapeHtml(revision.runId)}` : 'Canonical transcription'}</div><button class="button compact" data-action="restore-canonical-revision" data-revision-id="${escapeHtml(revision.id)}">Restore canonical revision…</button></article>`).join('') || '<p class="source-empty">No prior canonical revisions.</p>';
  const alternativesHtml = alternatives.length ? alternatives.map((alternative) => `<article class="evidence-card"><div class="evidence-card-head"><strong>${escapeHtml(alternative.status)}</strong><span>${escapeHtml(alternative.source || 'OCR evidence')}</span></div><div class="evidence-reading">${escapeHtml(alternative.text)}</div><div class="evidence-meta">${Number.isFinite(alternative.confidence) ? `${alternative.confidence.toFixed(1)}%` : 'confidence unavailable'} · similarity ${(Number(alternative.similarity) || 0).toFixed(2)}</div>${alternative.status === 'open' ? `<div class="evidence-actions"><button class="button compact primary" data-action="accept-alternative" data-alternative-id="${escapeHtml(alternative.id)}">Accept candidate</button><button class="button compact" data-action="dismiss-alternative" data-alternative-id="${escapeHtml(alternative.id)}">Dismiss candidate</button></div>` : ''}</article>`).join('') : '<div class="source-empty">Select a region with alternatives to resolve its evidence.</div>';
  const reasons = region ? buildReviewQueue({ ...store.state.project, pages: [page] }).find((entry) => entry.regionId === region.id)?.reasons || [] : [];
  return `<section class="evidence-section"><div class="evidence-section-head"><h3>Review queue</h3><span data-review-position>${queueLength ? `${queueIndex < 0 ? '—' : queueIndex + 1} of ${queueLength}` : 'No targets'}</span></div><div class="evidence-badges">${renderReasonBadges(reasons)}</div><div class="evidence-actions"><button class="button compact" data-action="previous-review" ${queueLength ? '' : 'disabled'}>Previous</button><button class="button compact" data-action="next-review" ${queueLength ? '' : 'disabled'}>Next</button></div><p class="help-text">Alt+Page Up and Alt+Page Down move between project-wide review targets.</p></section><section class="evidence-section"><div class="evidence-section-head"><h3>Advisory consensus</h3><span>${consensus.runCount} runs · ${consensus.disputed} disputed</span></div>${consensusHtml}</section><section class="evidence-section"><div class="evidence-section-head"><h3>Selected region alternatives</h3><span>${alternatives.length}</span></div>${alternativesHtml}</section><section class="evidence-section"><div class="evidence-section-head"><h3>OCR run history</h3><span>${runs.length}</span></div>${runCards}</section><section class="evidence-section"><div class="evidence-section-head"><h3>Canonical revisions</h3><span>${revisions.length}</span></div>${revisionCards}</section>`;
}

function renderSourcesPanel(page) {
  const source = page.source || {};
  const sourceRows = [
    source.originalUrl ? `<div><strong>Original:</strong> <a href="${escapeHtml(source.originalUrl)}" target="_blank" rel="noreferrer">${escapeHtml(source.originalUrl)} ${icon('external', 11, 'inline')}</a></div>` : '',
    source.fileName ? `<div><strong>File:</strong> ${escapeHtml(source.fileName)}</div>` : '',
    source.title ? `<div><strong>Title:</strong> ${escapeHtml(source.title)}</div>` : '',
    source.author ? `<div><strong>Author:</strong> ${escapeHtml(source.author)}</div>` : '',
    source.publicationYear ? `<div><strong>Year:</strong> ${escapeHtml(source.publicationYear)}</div>` : '',
    source.holdingInstitution ? `<div><strong>Holding institution:</strong> ${escapeHtml(source.holdingInstitution)}</div>` : '',
    source.rights ? `<div><strong>Rights:</strong> ${escapeHtml(source.rights)}</div>` : ''
  ].filter(Boolean).join('');
  return `<section class="source-section"><div class="source-section-head"><h3>Source and provenance</h3></div><div class="source-value">${sourceRows || '<span class="source-empty">No source metadata recorded.</span>'}</div></section>
    <section class="source-section"><div class="source-section-head"><h3>Local OCR source</h3>${page.rawOcr?.text ? `<button class="button compact" data-action="replace-with-local-text">Use as draft</button>` : ''}</div>${page.rawOcr?.text ? `<div class="source-text">${escapeHtml(page.rawOcr.text)}</div>` : `<div class="source-empty">No local OCR has been run for this page.</div>`}</section>
    <section class="source-section"><div class="source-section-head"><h3>BHL OCR source</h3>${page.bhlOcrText ? `<button class="button compact" data-action="replace-with-bhl-text">Use as draft</button>` : ''}</div>${page.bhlOcrText ? `<div class="source-text">${escapeHtml(page.bhlOcrText)}</div>` : `<div class="source-empty">No BHL OCR is attached to this page.</div>`}${page.bhlNames?.length ? `<div class="source-value" style="margin-top:9px"><strong>Scientific names:</strong> ${page.bhlNames.map(escapeHtml).join(', ')}</div>` : ''}</section>
    <section class="source-section"><div class="source-section-head"><h3>Page notes</h3></div><textarea class="textarea" data-field="page-notes" placeholder="Transcription decisions, damaged areas, language notes…">${escapeHtml(page.notes || '')}</textarea></section>`;
}

function regionTypeOptions(selected) {
  return REGION_TYPES.map(([value, label]) => `<option value="${value}" ${selected === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
}

function renderInspector(page) {
  const region = currentRegion();
  if (!region) return `<div class="inspector-empty">Select a text region on the page or in the document editor.</div>`;
  return `<div class="inspector">
    <section class="inspector-section"><h3>Semantic role</h3><div class="field"><label>Region type</label><select class="select" data-field="region-type">${regionTypeOptions(region.type)}</select></div><div class="field"><label>Language or script note</label><input class="input" data-field="region-language" value="${escapeHtml(region.language)}" placeholder="e.g. Latin, de, grc"></div></section>
    <section class="inspector-section"><h3>Reading order and status</h3><div class="field-grid"><div class="field"><label>Order</label><input class="input" type="number" min="1" data-field="region-order" value="${region.order}"></div><div class="field"><label>Confidence</label><input class="input" type="number" min="0" max="100" step=".1" data-field="region-confidence" value="${region.confidence ?? ''}" placeholder="—"></div></div><label class="checkbox-row"><input type="checkbox" data-field="region-verified" ${region.verified ? 'checked' : ''}><span>Text and structure verified</span></label><label class="checkbox-row" style="margin-top:8px"><input type="checkbox" data-field="region-ignored" ${region.ignored ? 'checked' : ''}><span>Ignore this region in exports</span></label></section>
    <section class="inspector-section"><h3>Bounding box · source pixels</h3><p class="help-text">Geometry: ${escapeHtml(region.geometryProvenance)}</p><div class="field-grid four">${['x','y','w','h'].map((key) => `<div class="field"><label>${key.toUpperCase()}</label><input class="input" type="number" min="0" data-field="bbox-${key}" value="${Math.round(region.bbox[key])}"></div>`).join('')}</div></section>
    <section class="inspector-section"><h3>Typography hints</h3><div class="field-grid"><div class="field"><label>Relative scale</label><input class="input" type="number" min=".1" max="6" step=".05" data-field="region-scale" value="${region.style.relativeScale}"></div><div class="field"><label>Alignment</label><select class="select" data-field="region-alignment"><option value="left" ${region.style.alignment === 'left' ? 'selected' : ''}>Left</option><option value="center" ${region.style.alignment === 'center' ? 'selected' : ''}>Center</option><option value="right" ${region.style.alignment === 'right' ? 'selected' : ''}>Right</option></select></div></div></section>
    <section class="inspector-section"><h3>Region operations</h3><div class="inspector-actions"><button class="button compact" data-action="merge-next">Merge next</button><button class="button compact" data-action="split-region">Split lines</button><button class="button compact" data-action="duplicate-region">${icon('copy', 13)} Duplicate</button><button class="button compact danger" data-action="delete-region">${icon('trash', 13)} Delete</button></div></section>
  </div>`;
}

function renderRightPanel() {
  const page = currentPage();
  const active = store.state.rightTab;
  let content = `<div class="inspector-empty">Import or select a page to begin.</div>`;
  if (page) content = active === 'evidence' ? renderEvidencePanel(page) : active === 'source' ? renderSourcesPanel(page) : active === 'inspector' ? renderInspector(page) : renderDocumentPanel(page);
  const reviewCount = regionStats().review;
  return `<aside class="right-panel"><div class="panel-tabs"><button class="panel-tab ${active === 'document' ? 'active' : ''}" data-action="right-tab" data-tab="document">Document</button><button class="panel-tab ${active === 'evidence' ? 'active' : ''}" data-action="right-tab" data-tab="evidence">Evidence${reviewCount ? ` (${reviewCount})` : ''}</button><button class="panel-tab ${active === 'source' ? 'active' : ''}" data-action="right-tab" data-tab="source">Sources</button><button class="panel-tab ${active === 'inspector' ? 'active' : ''}" data-action="right-tab" data-tab="inspector">Inspector</button></div><div class="panel-body">${content}</div></aside>`;
}

function renderApp({ preserveScroll = false } = {}) {
  const oldStageScroll = preserveScroll ? root.querySelector('.stage-scroller') : null;
  const scroll = oldStageScroll ? { left: oldStageScroll.scrollLeft, top: oldStageScroll.scrollTop } : null;
  root.className = `app-shell ${ui.pagesOpen ? 'pages-open' : ''} ${ui.editorOpen ? 'editor-open' : ''}`;
  root.innerHTML = `${renderTopbar()}<div data-recovery-slot>${renderRecovery()}</div><div class="workspace">${renderLeftPanel()}${renderStage()}${renderRightPanel()}</div>`;
  renderDialogLayer();
  renderToast();
  renderBusy();
  refreshWorkControls();
  requestAnimationFrame(() => {
    if (store.state.fitMode !== 'manual') applyFitMode();
    else applyZoom();
    if (scroll) { const next = root.querySelector('.stage-scroller'); if (next) { next.scrollLeft = scroll.left; next.scrollTop = scroll.top; } }
  });
}

function dialogFrame({ title, subtitle = '', body, footer, width = '' }) {
  return `<div class="dialog-backdrop" data-action="dialog-backdrop"><section class="dialog ${width}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><header class="dialog-head"><div class="dialog-title"><h2>${escapeHtml(title)}</h2>${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}</div><button class="button ghost icon-only" data-action="close-dialog" aria-label="Close dialog">${icon('close')}</button></header>${body}<footer class="dialog-foot">${footer}</footer></section></div>`;
}

function renderImportDialog() {
  const tab = ui.importTab;
  let content;
  if (tab === 'files') {
    content = `<div class="dialog-tabs"><button class="dialog-tab active" data-action="import-tab" data-tab="files">Files</button><button class="dialog-tab" data-action="import-tab" data-tab="clipboard">Clipboard</button><button class="dialog-tab" data-action="import-tab" data-tab="bhl">BHL</button></div><div class="dialog-body"><input type="file" hidden multiple data-file-input accept="image/*,.pdf,.json,.folio.json,.zip"><div class="drop-zone ${ui.dragActive ? 'drag' : ''}" data-action="choose-files">${icon('import', 34)}<div><strong>Drop files here or choose files</strong><span>Images, PDFs, Folio JSON projects, or exported project ZIPs</span></div></div><div class="import-note">PDF pages are rendered locally in your browser. Original image data is stored inside the local project; nothing is uploaded by the application.</div></div>`;
  } else if (tab === 'clipboard') {
    content = `<div class="dialog-tabs"><button class="dialog-tab" data-action="import-tab" data-tab="files">Files</button><button class="dialog-tab active" data-action="import-tab" data-tab="clipboard">Clipboard</button><button class="dialog-tab" data-action="import-tab" data-tab="bhl">BHL</button></div><div class="dialog-body"><div class="drop-zone" data-action="read-clipboard">${icon('clipboard', 34)}<div><strong>Read an image from the clipboard</strong><span>Use Windows Snipping Tool, then click here or paste with Ctrl+V anywhere in the workspace.</span></div></div><div class="import-note">Clipboard reading requires the browser permission prompt. Direct paste with Ctrl+V generally works even when the button permission is unavailable.</div></div>`;
  } else {
    const preview = store.state.bhlItemPreview;
    const pageCards = preview?.pages?.length ? `<div class="source-section-head" style="margin-top:16px"><h3>${escapeHtml(preview.title || (preview.kind === 'item' ? `BHL item ${preview.id}` : `BHL page ${preview.id}`))}</h3><button class="button compact" data-action="bhl-select-all">${store.state.bhlSelectedPages.size === preview.pages.length ? 'Clear all' : 'Select all'}</button></div><div class="bhl-page-grid">${preview.pages.map((page) => {
      const selected = store.state.bhlSelectedPages.has(String(page.id));
      return `<label class="bhl-page-option ${selected ? 'selected' : ''}"><input type="checkbox" data-field="bhl-page-select" value="${escapeHtml(page.id)}" ${selected ? 'checked' : ''}><img src="/api/bhl/page/${encodeURIComponent(page.id)}/thumb" alt=""><span>${escapeHtml(page.label || `Page ${page.id}`)}</span></label>`;
    }).join('')}</div>${preview.truncated ? `<div class="import-note">The item contains more pages than this browser view. The first ${preview.pages.length} are shown to keep the import deliberate.</div>` : ''}` : '';
    content = `<div class="dialog-tabs"><button class="dialog-tab" data-action="import-tab" data-tab="files">Files</button><button class="dialog-tab" data-action="import-tab" data-tab="clipboard">Clipboard</button><button class="dialog-tab active" data-action="import-tab" data-tab="bhl">BHL</button></div><div class="dialog-body"><div class="field"><label for="bhl-url">BHL page or item URL</label><input id="bhl-url" class="input" data-field="bhl-url" placeholder="https://www.biodiversitylibrary.org/page/…" value="${escapeHtml(ui.bhlUrl)}"><p class="help-text">Accepts a BHL page URL, item URL, PageID, or API URL containing an identifier. A bare number is treated as a PageID.</p></div><div class="field"><label for="bhl-key">BHL API key</label><input id="bhl-key" class="input" type="password" data-field="bhl-key" autocomplete="off" placeholder="Required for complete metadata and item browsing" value="${escapeHtml(ui.bhlApiKey)}"><label class="checkbox-row" style="margin-top:7px"><input type="checkbox" data-field="remember-bhl-key" ${ui.rememberBhlKey ? 'checked' : ''}><span>Remember this key in this browser profile</span></label></div><button class="button primary" data-action="inspect-bhl">Inspect source</button><div class="import-note">Folio retrieves only the page image, page OCR, and metadata needed for the selected source. The BHL key is sent to BHL through the local server and is not written into project exports.</div>${pageCards}</div>`;
  }
  const importFooter = tab === 'bhl' && store.state.bhlItemPreview?.pages?.length
    ? `<span class="help-text">${store.state.bhlSelectedPages.size} page${store.state.bhlSelectedPages.size === 1 ? '' : 's'} selected</span><div class="dialog-foot-right"><button class="button" data-action="close-dialog">Cancel</button><button class="button primary" data-action="import-bhl-selected" ${store.state.bhlSelectedPages.size ? '' : 'disabled'}>Import selected pages</button></div>`
    : `<span></span><div class="dialog-foot-right"><button class="button" data-action="close-dialog">Close</button></div>`;
  return dialogFrame({ title: 'Import source', subtitle: 'Images stay local unless you explicitly retrieve a BHL source.', body: content, footer: importFooter, width: 'wide' });
}

function renderOcrDialog() {
  const settings = store.state.project.settings;
  const serverStatus = store.state.serverStatus || {};
  const registry = createDefaultOcrEngineRegistry({ serverStatus });
  const selected = new Set(configuredEngineIds(settings));
  const engineChoices = [
    { value: 'browser', engine: registry.resolve('browser'), available: true,
      detail: 'Tesseract.js 7.0.0 runs in the browser; selected language models load on first use.' },
    { value: 'native', engine: registry.resolve('native'), available: Boolean(serverStatus.nativeTesseract?.available),
      detail: serverStatus.nativeTesseract?.available
        ? `${serverStatus.nativeTesseract.version || 'detected'} · ${serverStatus.nativeTesseract.languages?.length || 0} installed languages`
        : (serverStatus.nativeTesseract?.error || 'Native Tesseract is not detected.') },
    { value: 'kraken', engine: registry.resolve('kraken'), available: Boolean(serverStatus.kraken?.available),
      detail: serverStatus.kraken?.available
        ? `${serverStatus.kraken.version || 'detected'} · ${serverStatus.kraken.modelId || 'configured model'}`
        : (serverStatus.kraken?.error || 'Kraken requires an existing executable and explicit local model at server start.') }
  ];
  const availableSelections = new Set(engineChoices.filter(({ value, available }) => available && selected.has(value)).map(({ value }) => value));
  if (!availableSelections.size) availableSelections.add('browser');
  const engineCards = engineChoices.map(({ value, engine, available, detail }) =>
    `<label class="engine-card"><input type="checkbox" data-field="ocr-engine" value="${value}" ${availableSelections.has(value) ? 'checked' : ''} ${available ? '' : 'disabled'}><strong>${escapeHtml(engine?.label || value)}</strong><span>${escapeHtml(detail)}</span></label>`).join('');
  const calibrationRows = engineChoices.map(({ value, engine }) => {
    const profile = settings.ocrCalibration?.[value] || {};
    const scale = Number.isFinite(Number(profile.scale)) ? Number(profile.scale) : 1;
    const offset = Number.isFinite(Number(profile.offset)) ? Number(profile.offset) : 0;
    return `<div class="field-grid"><div class="field"><label>${escapeHtml(engine?.label || value)} scale</label><input class="input" type="number" min=".1" max="3" step=".05" data-field="ocr-calibration-scale" data-engine="${escapeHtml(value)}" value="${scale}"></div><div class="field"><label>Offset</label><input class="input" type="number" min="-100" max="100" step="1" data-field="ocr-calibration-offset" data-engine="${escapeHtml(value)}" value="${offset}"></div></div>`;
  }).join('');
  const languageChoices = LANGUAGES.map(([code, label]) => `<label class="language-choice"><input type="checkbox" data-field="ocr-language" value="${code}" ${settings.languages.includes(code) ? 'checked' : ''}><span>${escapeHtml(label)} <small>${code}</small></span></label>`).join('');
  const body = `<div class="dialog-body">
    <div class="field"><label>Recognition engines</label><div class="engine-card-grid">${engineCards}</div><p class="help-text">Select one or more available engines. Multi-engine runs always preserve and compare; unavailable engines never block usable results.</p></div>
    <div class="field-grid"><div class="field"><label>Pages</label><select class="select" data-field="ocr-scope"><option value="current" ${ui.ocrScope === 'current' ? 'selected' : ''}>Current page</option><option value="all" ${ui.ocrScope === 'all' ? 'selected' : ''}>All pages</option><option value="empty" ${ui.ocrScope === 'empty' ? 'selected' : ''}>Pages without regions</option></select></div><div class="field"><label>Page segmentation</label><select class="select" data-field="ocr-psm">${PSM_OPTIONS.map(([value, label]) => `<option value="${value}" ${settings.pageSegmentationMode === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select></div></div>
    <div class="field"><label>Apply OCR result</label><div class="engine-card-grid"><label class="engine-card"><input type="radio" name="ocr-apply-mode" data-field="ocr-apply-mode" value="compare" ${settings.ocrApplyMode !== 'replace' ? 'checked' : ''}><strong>Preserve and compare</strong><span>Keep canonical transcription unchanged and record support or alternatives as immutable evidence.</span></label><label class="engine-card"><input type="radio" name="ocr-apply-mode" data-field="ocr-apply-mode" value="replace" ${settings.ocrApplyMode === 'replace' ? 'checked' : ''}><strong>Replace canonical transcription</strong><span>Available only for a single-engine run and always requires confirmation.</span></label></div></div>
    <div class="field"><label>Languages and scripts</label><div class="language-grid">${languageChoices}</div><p class="help-text">Tesseract uses the selected language models. Kraken uses its explicitly configured recognition model; language selection remains evidence metadata.</p></div>
    <details class="source-section"><summary>Consensus confidence calibration</summary><p class="help-text">Calibration only affects advisory consensus ranking. It never changes stored OCR confidence or canonical transcription. Defaults are scale 1 and offset 0.</p>${calibrationRows}</details>
    <div class="field"><label>Image preparation</label><div class="field-grid four"><label class="checkbox-row"><input type="checkbox" data-field="prep-grayscale" ${settings.preprocessing.grayscale ? 'checked' : ''}><span>Grayscale</span></label><label class="checkbox-row"><input type="checkbox" data-field="prep-threshold" ${settings.preprocessing.thresholdEnabled ? 'checked' : ''}><span>Threshold</span></label><label class="checkbox-row"><input type="checkbox" data-field="prep-invert" ${settings.preprocessing.invert ? 'checked' : ''}><span>Invert</span></label><div class="field"><label>Rotate</label><select class="select" data-field="prep-rotation"><option value="0" ${settings.preprocessing.rotation === 0 ? 'selected' : ''}>0°</option><option value="90" ${settings.preprocessing.rotation === 90 ? 'selected' : ''}>90°</option><option value="180" ${settings.preprocessing.rotation === 180 ? 'selected' : ''}>180°</option><option value="270" ${settings.preprocessing.rotation === 270 ? 'selected' : ''}>270°</option></select></div></div><div class="field-grid"><div class="field"><label>Contrast</label><div class="range-row"><input type="range" min=".25" max="2" step=".05" data-field="prep-contrast" value="${settings.preprocessing.contrast}"><input class="input" data-field="prep-contrast-number" type="number" min=".25" max="2" step=".05" value="${settings.preprocessing.contrast}"></div></div><div class="field"><label>Brightness</label><div class="range-row"><input type="range" min=".5" max="1.7" step=".05" data-field="prep-brightness" value="${settings.preprocessing.brightness}"><input class="input" data-field="prep-brightness-number" type="number" min=".5" max="1.7" step=".05" value="${settings.preprocessing.brightness}"></div></div></div></div>
  </div>`;
  const footer = `<span class="help-text">Consensus is advisory evidence only; it never overwrites canonical text.</span><div class="dialog-foot-right"><button class="button" data-action="close-dialog">Cancel</button><button class="button primary" data-action="run-ocr">${icon('play', 15)} Start recognition</button></div>`;
  return dialogFrame({ title: 'Recognize document', subtitle: 'Run one or more local-first OCR engines and compare immutable evidence.', body, footer, width: 'wide' });
}

function renderExportDialog() {
  const base = defaultExportBase(store.state.project);
  const settings = store.state.project.settings;
  const body = `<div class="dialog-body"><div class="field-grid" style="margin-bottom:13px"><label class="checkbox-row"><input type="checkbox" data-field="export-provenance" ${settings.includeProvenance ? 'checked' : ''}><span>Include provenance header</span></label><label class="checkbox-row"><input type="checkbox" data-field="export-page-labels" ${settings.includePageLabels ? 'checked' : ''}><span>Include page labels</span></label><label class="checkbox-row"><input type="checkbox" data-field="export-page-breaks" ${settings.includePageBreaks ? 'checked' : ''}><span>Include page breaks</span></label><label class="checkbox-row"><input type="checkbox" data-field="export-running" ${settings.includeRunningText ? 'checked' : ''}><span>Include headers, footers, page numbers</span></label></div><div class="export-list">
    <button class="export-option" data-action="open-capture-bridge"><span class="export-icon">${icon('external', 19)}</span><span><strong>Capture Router evidence</strong><span>Export reviewed regions and review returned interpretations · no delivery</span></span></button>
    <button class="export-option" data-action="export-format" data-format="markdown"><span class="export-icon">${icon('file', 19)}</span><span><strong>Markdown</strong><span>${escapeHtml(base)}.md — headings, paragraphs, lists, captions</span></span></button>
    <button class="export-option" data-action="export-format" data-format="text"><span class="export-icon">${icon('file', 19)}</span><span><strong>Plain text</strong><span>${escapeHtml(base)}.txt — clean reading-order transcription</span></span></button>
    <button class="export-option" data-action="export-format" data-format="html"><span class="export-icon">${icon('external', 19)}</span><span><strong>HTML document</strong><span>${escapeHtml(base)}.html — portable styled reading copy</span></span></button>
    <button class="export-option" data-action="export-format" data-format="json"><span class="export-icon">${icon('projects', 19)}</span><span><strong>Structured JSON</strong><span>${escapeHtml(base)}.folio.json — editable project with embedded images</span></span></button>
    <button class="export-option" data-action="export-format" data-format="zip"><span class="export-icon">${icon('export', 19)}</span><span><strong>Complete project ZIP</strong><span>${filesystemSession ? 'Portable JSON with source and processed images, evidence, and revisions' : 'Sources, processed images, JSON, Markdown, text, and HTML'}</span></span></button>
    <button class="export-option" data-action="export-format" data-format="clipboard"><span class="export-icon">${icon('clipboard', 19)}</span><span><strong>Copy Markdown</strong><span>Copy generated Markdown directly to the clipboard</span></span></button>
  </div></div>`;
  return dialogFrame({ title: 'Export transcription', subtitle: `${store.state.project.pages.length} page${store.state.project.pages.length === 1 ? '' : 's'} in this project.`, body, footer: `<span></span><div class="dialog-foot-right"><button class="button" data-action="close-dialog">Close</button></div>`, width: 'wide' });
}

function renderSettingsDialog() {
  const project = store.state.project;
  const theme = document.documentElement.dataset.theme || 'dark';
  const body = `<div class="dialog-body"><div class="field"><label>Project title</label><input class="input" data-field="settings-title" value="${escapeHtml(project.title)}"></div><div class="field-grid"><div class="field"><label>Author</label><input class="input" data-field="settings-author" value="${escapeHtml(project.metadata.author)}"></div><div class="field"><label>Publication year</label><input class="input" data-field="settings-year" value="${escapeHtml(project.metadata.publicationYear)}"></div></div><div class="field"><label>Description</label><textarea class="textarea" data-field="settings-description">${escapeHtml(project.metadata.description)}</textarea></div><div class="field"><label>Language and transcription notes</label><textarea class="textarea" data-field="settings-language-notes">${escapeHtml(project.metadata.languageNotes)}</textarea></div><div class="field-grid"><div class="field"><label>Interface theme</label><select class="select" data-field="settings-theme"><option value="dark" ${theme === 'dark' ? 'selected' : ''}>Dark</option><option value="light" ${theme === 'light' ? 'selected' : ''}>Light</option></select></div><div class="field"><label>Low-confidence threshold</label><input class="input" type="number" min="1" max="99" data-field="settings-threshold" value="${project.settings.confidenceThreshold}"></div></div></div>`;
  const footer = `<button class="button ghost" data-action="open-about">About Folio</button><div class="dialog-foot-right"><button class="button" data-action="close-dialog">Cancel</button><button class="button primary" data-action="save-settings">Save settings</button></div>`;
  return dialogFrame({ title: 'Project settings', subtitle: 'Metadata and review defaults are stored inside this local project.', body, footer });
}

function renderProjectsDialog() {
  const projects = store.state.projects || [];
  const body = `<div class="dialog-body"><label class="field"><span>New project storage</span><select data-field="new-backend"><option value="indexeddb" ${ui.newBackend !== 'filesystem' ? 'selected' : ''}>IndexedDB · this browser</option><option value="filesystem" ${ui.newBackend === 'filesystem' ? 'selected' : ''}>Filesystem · Folio projects on this device</option></select></label><div class="project-manager-list">${projects.map((project) => {
    const current = project.id === store.state.project.id && project.backend === activeBackend;
    const attrs = `data-project-id="${escapeHtml(project.id)}" data-backend="${project.backend}"`;
    return `<article class="project-manager-row ${current ? 'current' : ''}"><div><h3>${escapeHtml(project.title)}</h3><p>${project.backend === 'filesystem' ? 'Filesystem' : 'IndexedDB'} · ${project.pages} pages · ${project.updatedAt ? new Date(project.updatedAt).toLocaleString() : 'Recovery required'}${project.incompleteJobs ? ` · ${project.incompleteJobs} incomplete jobs` : ''}${current ? ' · current project' : ''}</p></div><div class="project-row-actions"><button class="button compact" data-action="${project.recoveryRequired ? 'recovery-project' : 'open-project'}" ${attrs} ${current || !project.id ? 'disabled' : ''}>Open</button>${project.backend === 'indexeddb' ? `<button class="button compact" data-action="migrate-project" ${attrs}>Migrate to filesystem</button><button class="button ghost compact" data-action="duplicate-project" ${attrs}>Duplicate</button>` : ''}<button class="button ghost compact danger" data-action="delete-project" ${attrs} ${current || !project.id ? 'disabled' : ''}>Delete</button></div></article>`;
  }).join('') || '<p>No saved projects.</p>'}</div></div>`;
  const footer = `<button class="button primary" data-action="new-project">${icon('plus', 14)} New project</button><div class="dialog-foot-right"><button class="button" data-action="choose-project-file">Import project file</button>${filesystemSession || ui.startupRecoveryId ? '<button class="button" data-action="open-jobs">Jobs and recovery</button>' : ''}<button class="button" data-action="close-dialog">Close</button></div>`;
  return dialogFrame({ title: 'Local projects', subtitle: 'Choose browser storage or the server-owned Folio projects folder.', body, footer, width: 'wide' });
}

function renderAboutDialog() {
  const status = store.state.serverStatus;
  const body = `<div class="dialog-body"><img class="about-logo" src="/assets/icon.svg" alt=""><div class="about-copy"><h3>Folio OCR Workspace 0.1.0</h3><p>A local-first multilingual transcription and document reconstruction workspace for screen captures, scans, PDFs, and Biodiversity Heritage Library pages.</p><p>Canonical projects preserve original images, processed images, OCR evidence, semantic regions, coordinates, language notes, confidence, user corrections, and provenance.</p></div><div class="source-section" style="margin-top:18px"><div class="source-value"><div><strong>Python server:</strong> ${escapeHtml(status?.python || 'checking…')}</div><div><strong>Native Tesseract:</strong> ${status?.nativeTesseract?.available ? `${escapeHtml(status.nativeTesseract.version || 'detected')} · ${status.nativeTesseract.languages?.length || 0} languages` : 'not detected'}</div><div><strong>Browser OCR:</strong> Tesseract.js 7.0.0</div><div><strong>Kraken:</strong> ${status?.kraken?.available ? `${escapeHtml(status.kraken.version || 'detected')} · ${escapeHtml(status.kraken.modelId || 'configured model')}` : escapeHtml(status?.kraken?.error || 'not configured')}</div><div><strong>PDF renderer:</strong> PDF.js 6.2.108</div></div></div></div>`;
  return dialogFrame({ title: 'About', body, footer: `<span class="help-text">MIT-licensed application source. Runtime libraries retain their own licenses.</span><div class="dialog-foot-right"><button class="button primary" data-action="close-dialog">Done</button></div>`, width: 'narrow' });
}

function renderDialogLayer() {
  const dialog = store?.state.dialog;
  if (!dialog) { dialogRoot.innerHTML = ''; return; }
  const renderers = { import: renderImportDialog, ocr: renderOcrDialog, export: renderExportDialog, settings: renderSettingsDialog, projects: renderProjectsDialog, about: renderAboutDialog, jobs: renderJobsDialog,
    captureBridge: () => dialogFrame({ title: 'Capture Router review', subtitle: 'Reviewed evidence → proposed meaning. Delivery is disabled.', body: renderCaptureBridge(store.state.project, ui.bridge), footer: '<span class="help-text">Requests and results are saved with this local project.</span><button class="button" data-action="close-dialog">Close</button>', width: 'wide' }) };
  dialogRoot.innerHTML = renderers[dialog]?.() || '';
  refreshWorkControls();
}

async function openDialog(name) {
  store.state.dialog = name;
  if (name === 'projects') store.state.projects = await listProjects();
  renderDialogLayer();
}
function closeDialogs() { store.state.dialog = null; renderDialogLayer(); }

async function loadBridgePage(id) {
  return filesystemSession ? filesystemSession.loadPage(id) : store.state.project.pages.find((page) => page.id === id);
}
async function openCaptureBridge() {
  if (!workAllowed()) return;
  await store.saveNow();
  validateBridgeHistory(store.state.project.captureBridge);
  ui.bridge = { selection: [], assignments: {}, logicalNoteId: '', parentRequestId: null,
    activeRequestId: store.state.project.captureBridge?.entries.at(-1)?.request.request_id || '',
    page: store.state.selectedPageId ? await loadBridgePage(store.state.selectedPageId) : null };
  await openDialog('captureBridge');
}
async function saveCaptureBridge(history) {
  store.state.project.captureBridge = history;
  store.markDirty();
  await store.saveNow(); // Do not publish a handoff before its original request is durable.
  refreshSaveIndicator();
}
function selectedBridgeEntry() {
  return store.state.project.captureBridge?.entries.find((entry) => entry.request.request_id === ui.bridge.activeRequestId);
}
async function exportCaptureRequest() {
  if (!workAllowed()) return;
  await store.saveNow();
  const grouped = new Map();
  for (const selected of ui.bridge.selection) {
    const group = ui.bridge.assignments[selected.regionId];
    if (!group) continue;
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(selected.regionId);
  }
  setBusy('Preparing evidence request', 'Saving the original request before download…');
  try {
    const request = await exportEvidenceRequest(store.state.project, ui.bridge.selection, {
      groups: [...grouped.values()], logicalNoteId: ui.bridge.logicalNoteId,
      parentRequestId: ui.bridge.parentRequestId, loadPage: loadBridgePage
    });
    await saveCaptureBridge(saveBridgeRequest(store.state.project.captureBridge, request));
    ui.bridge.activeRequestId = request.request_id;
    ui.bridge.parentRequestId = null;
    downloadText(JSON.stringify(request, null, 2), `capture-request-${request.request_id}.json`, 'application/json');
    showToast('Original request saved; evidence export created. Delivery remains disabled.');
  } finally { clearBusy(); renderDialogLayer(); }
}
async function importCaptureResult(file) {
  if (!file || !workAllowed()) return;
  if (file.size > MAX_WIRE_BYTES) throw new Error('Capture Router result exceeds the 2 MiB limit.');
  const requestId = ui.bridge.activeRequestId;
  setBusy('Reviewing Capture Router result', 'Checking the saved request and original evidence…');
  try {
    const result = parseWire(await file.text());
    const history = importBridgeResult(store.state.project.captureBridge, result, requestId);
    await saveCaptureBridge(history);
    showToast('Result saved for review. Canonical transcription is unchanged.');
  } finally { clearBusy(); renderDialogLayer(); }
}
async function reviseCaptureRequest() {
  const entry = selectedBridgeEntry();
  if (!entry) return;
  ui.bridge.selection = entry.request.evidence.map((fragment) => ({ pageId: fragment.source_id, regionId: fragment.fragment_id }));
  ui.bridge.assignments = {};
  (entry.request.options?.fragment_groups || []).forEach((group, index) => group.forEach((id) => { ui.bridge.assignments[id] = String(index + 1); }));
  ui.bridge.logicalNoteId = entry.request.options?.logical_note_id || '';
  ui.bridge.parentRequestId = entry.request.request_id;
  ui.bridge.page = await loadBridgePage(ui.bridge.selection[0].pageId);
  renderDialogLayer();
}

async function handleBridgeChange(event) {
  const field = event.target.dataset.field;
  if (field === 'bridge-page') {
    await store.saveNow(); ui.bridge.page = await loadBridgePage(event.target.value); renderDialogLayer();
  } else if (field === 'bridge-select') {
    const { pageId, regionId } = event.target.dataset;
    ui.bridge.selection = ui.bridge.selection.filter((item) => item.regionId !== regionId);
    if (event.target.checked) ui.bridge.selection.push({ pageId, regionId });
    else delete ui.bridge.assignments[regionId];
    renderDialogLayer();
  } else if (field === 'bridge-history') { ui.bridge.activeRequestId = event.target.value; renderDialogLayer(); }
  else if (field === 'bridge-review') {
    if (!workAllowed()) { renderDialogLayer(); return; }
    const { resultId, interpretationId, reviewField } = event.target.dataset;
    await saveCaptureBridge(reviewInterpretation(store.state.project.captureBridge, ui.bridge.activeRequestId, resultId, interpretationId, reviewField, event.target.value));
    renderDialogLayer();
  }
}

function applyZoom() {
  const sheet = root.querySelector('[data-page-sheet]');
  const label = root.querySelector('.zoom-label');
  const page = currentPage();
  if (!sheet || !page) return;
  const image = selectedImage(page);
  sheet.style.width = `${Math.max(1, image.width * store.state.zoom)}px`;
  sheet.style.height = `${Math.max(1, image.height * store.state.zoom)}px`;
  if (label) label.textContent = `${Math.round(store.state.zoom * 100)}%`;
}

function applyFitMode() {
  const scroller = root.querySelector('.stage-scroller');
  const page = currentPage();
  if (!scroller || !page) return;
  const image = selectedImage(page);
  const usableWidth = Math.max(100, scroller.clientWidth - 88);
  const usableHeight = Math.max(100, scroller.clientHeight - 88);
  store.state.zoom = store.state.fitMode === 'width'
    ? clamp(usableWidth / image.width, .04, 2.5)
    : clamp(Math.min(usableWidth / image.width, usableHeight / image.height), .04, 2.5);
  applyZoom();
}

async function applyHistory(kind) {
  const entry = (kind === 'undo' ? store.state.undoStack : store.state.redoStack).at(-1);
  if (entry && filesystemSession) {
    await store.saveNow();
    filesystemSession.pinned = entry.pageId;
    await filesystemSession.loadPage(entry.pageId);
  }
  store[kind]();
}

async function selectPage(pageId) {
  if (ui.pageLoading || store.state.busy || store.state.transitioning) return;
  if (filesystemSession) {
    ui.pageLoading = true;
    try {
      await store.saveNow();
      filesystemSession.pinned = pageId;
      await filesystemSession.loadPage(pageId);
      filesystemSession.evict(pageId);
    } finally { ui.pageLoading = false; }
  }
  if (!store.state.project.pages.some((page) => page.id === pageId)) return;
  store.state.selectedPageId = pageId;
  store.state.selectedRegionId = currentPage()?.regions[0]?.id || null;
  store.state.fitMode = 'page';
  ui.pagesOpen = false;
  renderApp();
}

function selectRegion(regionId, { scroll = true } = {}) {
  const page = currentPage();
  if (!page?.regions.some((region) => region.id === regionId)) return;
  store.state.selectedRegionId = regionId;
  renderApp({ preserveScroll: true });
  if (scroll) requestAnimationFrame(() => root.querySelector(`[data-region-card="${CSS.escape(regionId)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
}

function movePage(pageId, delta) {
  store.update((state) => {
    const index = state.project.pages.findIndex((page) => page.id === pageId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= state.project.pages.length) return;
    [state.project.pages[index], state.project.pages[target]] = [state.project.pages[target], state.project.pages[index]];
  }, { reason: 'pages' });
  renderApp({ preserveScroll: true });
}

async function removeCurrentPage() {
  const page = currentPage();
  if (!page || !confirm(`Delete “${page.label}” from this project?`)) return;
  store.update((state) => {
    const index = state.project.pages.findIndex((candidate) => candidate.id === page.id);
    state.project.pages.splice(index, 1);
    const next = state.project.pages[Math.min(index, state.project.pages.length - 1)] || null;
    state.selectedPageId = next?.id || null;
    state.selectedRegionId = next?.regions[0]?.id || null;
  }, { reason: 'pages' });
  if (filesystemSession && store.state.selectedPageId) await selectPage(store.state.selectedPageId);
  renderApp();
}

function moveRegion(regionId, delta) {
  const page = currentPage();
  if (!page) return;
  const sorted = page.regions.toSorted((a, b) => a.order - b.order);
  const index = sorted.findIndex((region) => region.id === regionId);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= sorted.length) return;
  store.recordPageHistory(page.id);
  [sorted[index], sorted[target]] = [sorted[target], sorted[index]];
  page.regions = sorted.map((region, order) => ({ ...region, order: order + 1 }));
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function toggleRegionFlag(regionId, key) {
  const page = currentPage();
  const region = page?.regions.find((candidate) => candidate.id === regionId);
  if (!region) return;
  store.recordPageHistory(page.id);
  region[key] = !region[key];
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function deleteRegion() {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  store.recordPageHistory(page.id);
  const index = page.regions.findIndex((candidate) => candidate.id === region.id);
  page.regions.splice(index, 1);
  page.regions = renumberRegions(page.regions);
  store.state.selectedRegionId = page.regions[Math.min(index, page.regions.length - 1)]?.id || null;
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function duplicateRegion() {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  store.recordPageHistory(page.id);
  const sorted = page.regions.toSorted((a, b) => a.order - b.order);
  const index = sorted.findIndex((candidate) => candidate.id === region.id);
  const copy = createRegion({ ...structuredClone(region), id: undefined, order: region.order + 1, verified: false, bbox: { ...region.bbox, x: region.bbox.x + 8, y: region.bbox.y + 8 } });
  sorted.splice(index + 1, 0, copy);
  page.regions = renumberRegions(sorted);
  store.state.selectedRegionId = copy.id;
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function mergeWithNext() {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  const sorted = page.regions.toSorted((a, b) => a.order - b.order);
  const index = sorted.findIndex((candidate) => candidate.id === region.id);
  if (index < 0 || index >= sorted.length - 1) { showToast('There is no later region to merge.', 'warning'); return; }
  store.recordPageHistory(page.id);
  sorted.splice(index, 2, mergeRegions(sorted[index], sorted[index + 1]));
  page.regions = renumberRegions(sorted);
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function splitRegion() {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  const replacements = splitCanonicalRegion(region);
  if (!replacements.length) { showToast('Add line breaks where the region should split first.', 'warning'); return; }
  store.recordPageHistory(page.id);
  const sorted = page.regions.toSorted((a, b) => a.order - b.order);
  const index = sorted.findIndex((candidate) => candidate.id === region.id);
  sorted.splice(index, 1, ...replacements);
  page.regions = renumberRegions(sorted);
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function replaceRegionsFromText(text, source) {
  const page = currentPage();
  if (!page || !String(text || '').trim()) return;
  if (page.regions.length && !confirm('Replace the current regions with a draft made from this text source?')) return;
  store.recordPageHistory(page.id);
  preserveCanonicalRevision(page, null, 'text-draft-replacement');
  page.regions = regionsFromPlainText(text, page.image.width, page.image.height, source);
  store.state.selectedRegionId = page.regions[0]?.id || null;
  store.markDirty();
  renderApp();
}

async function navigateReview(direction) {
  if (!workAllowed()) return;
  if (filesystemSession) await store.saveNow();
  const target = filesystemSession
    ? await filesystemSession.reviewTarget(store.state.selectedPageId, store.state.selectedRegionId, direction)
    : findReviewTarget(store.state.project, store.state.selectedPageId, store.state.selectedRegionId, direction);
  if (target && filesystemSession) { filesystemSession.pinned = target.pageId; await filesystemSession.loadPage(target.pageId); filesystemSession.evict(); }
  if (!target) { showToast('There are no review targets in this project.', 'warning'); return; }
  store.state.selectedPageId = target.pageId;
  store.state.selectedRegionId = target.regionId;
  store.state.rightTab = 'evidence';
  store.state.fitMode = 'page';
  ui.editorOpen = true;
  renderApp();
}

function resolveAlternative(alternativeId, resolution) {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  store.recordPageHistory(page.id);
  const changed = resolution === 'accept' ? acceptAlternative(region, alternativeId) : dismissAlternative(region, alternativeId);
  if (!changed) { showToast('That candidate is no longer open for review.', 'warning'); return; }
  page.updatedAt = nowIso();
  store.markDirty();
  renderApp({ preserveScroll: true });
  showToast(resolution === 'accept' ? 'Candidate accepted; the prior canonical reading remains as superseded evidence.' : 'Candidate dismissed; its evidence remains inspectable.');
}

async function restoreOcrRun(runId) {
  const page = currentPage();
  const run = page?.ocrRuns?.find((candidate) => candidate.id === runId);
  if (!page || !run?.regions?.length) return;
  if (!confirm(`Restore the ${run.engine} run as canonical transcription? Current canonical readings will remain in canonical revisions and undo history.`)) return;
  const outgoingProject = store.state.project;
  await store.saveNow();
  if (store.state.project !== outgoingProject || store.state.transitioning) return;
  store.state.selectedPageId = page.id;
  store.recordPageHistory(page.id);
  replaceCanonicalWithRun(page, run, { registerRun: false });
  store.state.selectedRegionId = page.regions[0]?.id || null;
  store.markDirty();
  renderApp();
  showToast('Selected OCR run restored as canonical transcription.');
}

async function restoreRevision(revisionId) {
  const page = currentPage();
  if (!page?.canonicalRevisions?.some((revision) => revision.id === revisionId)) return;
  if (!confirm('Restore this canonical revision? The current transcription will be preserved as another revision.')) return;
  const outgoingProject = store.state.project;
  await store.saveNow();
  if (store.state.project !== outgoingProject || store.state.transitioning) return;
  store.state.selectedPageId = page.id;
  store.recordPageHistory(page.id);
  restoreCanonicalRevision(page, revisionId);
  store.state.selectedRegionId = page.regions[0]?.id || null;
  store.markDirty();
  renderApp();
}

function updateSelectedRegion(field, value) {
  const page = currentPage();
  const region = currentRegion();
  if (!page || !region) return;
  store.recordPageHistory(page.id);
  if (field.startsWith('bbox-')) {
    region.bbox[field.slice(5)] = Math.max(0, Number(value) || 0);
    region.geometryProvenance = 'manual';
  }
  else if (field === 'type') region.type = value;
  else if (field === 'language') region.language = value;
  else if (field === 'order') {
    region.order = Math.max(1, Number(value) || 1);
    page.regions = renumberRegions(page.regions);
  } else if (field === 'confidence') region.confidence = value === '' ? null : clamp(Number(value) || 0, 0, 100);
  else if (field === 'verified' || field === 'ignored') region[field] = Boolean(value);
  else if (field === 'scale') region.style.relativeScale = Math.max(.1, Number(value) || 1);
  else if (field === 'alignment') region.style.alignment = value;
  store.markDirty();
  renderApp({ preserveScroll: true });
}

async function imagePageFromBlob(blob, label, source = {}) {
  const dataUrl = await blobToDataUrl(blob);
  const image = await waitForImage(dataUrl);
  return createPage({ label, imageDataUrl: dataUrl, width: image.naturalWidth, height: image.naturalHeight, source });
}

async function appendPages(pages) {
  if (!pages.length || !workAllowed()) return;
  const controller = new AbortController();
  ui.batchAbortController = controller;
  setBusy('Importing clipboard image', 'Saving the captured page…');
  try {
    const summary = await runDurableBatch(pages, async (page) => ({ kind: 'page', page }), {
      onSuccess: (result, _page, index, batchSummary) => commitCompletedResult(result, { index, total: batchSummary.total })
    });
    store.state.selectedPageId = pages[0].id;
    store.state.selectedRegionId = pages[0].regions[0]?.id || null;
    store.state.fitMode = 'page';
    rememberBatchSummary('Clipboard import', summary, { completedLabel: 'page' });
    closeDialogs();
  } catch (error) {
    if (error.batchSummary) rememberBatchSummary('Clipboard import', error.batchSummary, { completedLabel: 'page' });
    else throw error;
  } finally {
    if (ui.batchAbortController === controller) ui.batchAbortController = null;
    clearBusy();
    renderApp();
  }
}

async function migrateSavedProject(id) {
  if (!workAllowed()) return;
  await store.saveNow();
  const project = await adapters.indexeddb.loadProject(id);
  if (!project) throw new Error('The browser project is unavailable.');
  setBusy('Migrating project', 'Saving a recoverable browser checkpoint…');
  try {
    await transitionBundle(async () => {
      const targetId = await migrateToFilesystem(project, { ...adapters, onProgress: (job) => updateBusy(`Saved ${job.completed.length} of ${job.sources.length} pages`, job.completed.length / Math.max(1, job.sources.length)) });
      return filesystemBundle(targetId);
    });
    closeDialogs(); renderApp(); showToast('Filesystem project ready. The browser original and migration checkpoint are retained.');
  } finally { clearBusy(); }
}

function renderJobsDialog() {
  const jobs = ui.jobs || [];
  const scan = ui.recoveryScan;
  const currentSession = ui.jobsProjectId === filesystemSession?.project.id;
  const body = `<div class="dialog-body"><p>Each completed page or OCR run is saved before its job checkpoint advances. Paused jobs resume after a reload.</p>${jobs.map((job) => `<article class="project-manager-row"><div><h3>${escapeHtml(job.kind)} · ${escapeHtml(job.state)}</h3>${job.lastError ? `<p>${escapeHtml(job.lastError)}</p>` : ''}<p>${job.completedCount || 0} of ${job.sourceCount || 0} ${job.kind === 'ocr' ? 'OCR runs' : 'pages'} · ${job.failureCount || 0} failed · checkpoint ${job.cursor || 0}</p>${(job.failed || []).map((failure) => `<p>${escapeHtml(failure.identity)} · attempts ${failure.retries} · ${escapeHtml(failure.message)}</p>`).join('')}</div><div class="project-row-actions">${currentSession && !['completed', 'canceled'].includes(job.state) ? `<button class="button compact" data-action="resume-job" data-job-id="${escapeHtml(job.id)}">${job.failureCount ? 'Retry failed / resume' : 'Resume'}</button><button class="button compact" data-action="cancel-job" data-job-id="${escapeHtml(job.id)}">Cancel</button>` : ''}</div></article>`).join('') || '<p>No ingestion jobs.</p>'}${scan ? `<div role="status"><p>Manifest: ${scan.manifestValid ? 'valid' : 'needs recovery'} · ${scan.corruptMembers.length} corrupt · ${scan.temporaryMembers.length} temporary · ${scan.orphanMembers.length} unreferenced members · ${scan.staleLock ? 'stale lock recoverable' : 'no stale lock'}</p><p>Recovery preserves unreferenced files and earlier committed records.</p>${scan.previousAvailable ? '<button class="button" data-action="recover-previous">Restore previous manifest…</button>' : ''}</div>` : ''}</div>`;
  return dialogFrame({ title: 'Jobs and recovery', subtitle: 'Filesystem · Folio projects on this device', body,
    footer: `<button class="button" data-action="scan-recovery">Scan recovery</button>${currentSession ? '<button class="button" data-action="rebuild-index">Rebuild summary index</button>' : ''}<button class="button" data-action="close-dialog">Close</button>`, width: 'wide' });
}
async function openJobs(id = filesystemSession?.project.id || ui.startupRecoveryId) {
  if (!id) return;
  if (ui.jobsProjectId !== id) ui.recoveryScan = null;
  ui.jobsProjectId = id;
  ui.jobs = await jobSummaries(id);
  store.state.dialog = 'jobs'; renderDialogLayer();
}
async function runSavedJob(jobOrId) {
  if (!filesystemSession || ui.ingestionControl || !workAllowed()) return;
  let job = typeof jobOrId === 'string' ? null : jobOrId;
  const projectId = store.state.project.id;
  const control = {};
  ui.ingestionControl = control;
  closeDialogs();
  setBusy('Resuming saved job', 'Loading durable checkpoints…', 0, { cancelable: true });
  try {
    await store.saveNow();
    if (!job) job = await adapters.filesystem.loadJob(projectId, jobOrId);
    if (job.kind === 'migration') {
      updateBusy('Resuming migration checkpoints…', 0);
      await resumeMigration(adapters.filesystem, adapters.indexeddb, projectId, job,
        (record) => updateBusy(`Migrated ${record.completed.length} pages`, record.completed.length / Math.max(1, record.sources.length)), control);
    } else if (job.kind === 'ocr') {
      updateBusy('Resuming OCR evidence checkpoints…', 0);
      control.onEngineProgress = ({ status, progress }) => updateBusy(status, Math.min(.95, Number(progress) || 0));
      const registry = createDefaultOcrEngineRegistry({ serverStatus: store.state.serverStatus || {} });
      await runOcrJob(job, {
        registry,
        control,
        loadPage: (pageId) => filesystemSession.loadPage(pageId),
        loadCommittedPage: (pageId) => adapters.filesystem.loadPage(projectId, pageId),
        saveJob: (record) => adapters.filesystem.saveJob(projectId, record),
        commitResult: async (result, _source, record) => {
          await commitCompletedResult(result, { index: record.completed.length, total: record.sources.length });
          return result.page;
        },
        onProgress: (record) => updateBusy(
          `${record.completed.length} OCR runs saved · ${record.failed.length} failed`,
          (record.completed.length + record.failed.length) / Math.max(1, record.sources.length)
        )
      });
    } else {
      updateBusy('Resuming durable page checkpoints…', 0);
      await runIngestionJob(job, {
        control,
        saveJob: (record) => adapters.filesystem.saveJob(projectId, record),
        findCommitted: (identity) => store.state.project.pages.find((page) => sourceIdentity(page.source) === identity),
        produce: (source, index, total) => source.kind === 'bhl'
          ? importBhlPage(source.descriptor, source.preview, index, total)
          : pageFromSavedSource(adapters.filesystem, projectId, source),
        commitPage: async (page) => { await commitCompletedResult({ kind: 'page', page }, { index: job.completed.length, total: job.sources.length }); return page; },
        onProgress: (record) => updateBusy(`${record.completed.length} pages saved · ${record.failed.length} failed`, record.completed.length / Math.max(1, record.sources.length))
      });
    }
    const unit = job.kind === 'ocr' ? 'OCR runs' : 'pages';
    showToast(`${job.kind === 'ocr' ? 'OCR' : 'Ingestion'} ${job.state}: ${job.completed.length} ${unit} saved.`, job.state === 'completed' ? 'success' : 'warning');
  } finally {
    ui.ingestionControl = null;
    try {
      if (job?.kind === 'migration') {
        const bundle = await filesystemBundle(projectId);
        await transitionBundle(async () => bundle);
      }
      ui.jobs = await jobSummaries(projectId);
    } finally { clearBusy(); renderApp(); }
  }
}
async function importFilesystemFiles(files) {
  const id = store.state.project.id;
  await store.saveNow();
  setBusy('Preparing durable sources', 'Saving source files for restart and resume…');
  let job = createIngestionJob('images', [], { requestedFiles: files.map((file) => ({ name: file.name, bytes: file.size, type: file.type })), stagingComplete: false });
  try {
    await adapters.filesystem.saveJob(id, job);
    const sources = await stageFiles(adapters.filesystem, id, files, async (count, sources) => {
      job.sources = sources; await adapters.filesystem.saveJob(id, job);
      updateBusy(`${count} source pages staged`, 0.2);
    });
    job.sources = sources; job.kind = sources.every((source) => source.kind === 'pdf') ? 'pdf' : 'images';
    job.config.stagingComplete = true;
    job.config.requestedRange = sources.filter((source) => source.kind === 'pdf').map((source) => source.pageNumber);
    await adapters.filesystem.saveJob(id, job);
  } catch (error) {
    job.state = 'paused'; job.lastError = 'Source staging was interrupted. Resume saved sources, then reselect any missing files.';
    await adapters.filesystem.saveJob(id, job).catch(() => {});
    throw error;
  } finally { clearBusy(); }
  await runSavedJob(job);
}

async function importProjectCandidate(candidate) {
  const project = normalizeProject(candidate);
  if (ui.newBackend === 'filesystem' || activeBackend === 'filesystem') {
    if (await loadProject(project.id)) project.id = createProject().id;
    await saveProject(project);
    await transitionBundle(async () => {
      const id = await migrateToFilesystem(project, adapters);
      return filesystemBundle(id);
    });
    closeDialogs(); renderApp(); showToast('Imported into filesystem storage; a browser checkpoint is retained.'); return;
  }
  await transitionToProject(async () => {
    // Keep any saved project with this import identity available for recovery.
    if (await loadProject(project.id)) project.id = createProject().id;
    return project;
  });
  closeDialogs();
  renderApp();
  showToast(`Opened project “${project.title}”.`);
}

async function importProjectZip(file) {
  await importProjectCandidate(await importProjectZipFile(file));
}

async function handleFiles(fileList) {
  if (!workAllowed()) return;
  const files = [...(fileList || [])];
  if (!files.length) return;
  const projectFiles = files.filter((file) => /\.(?:zip|json)$/i.test(file.name));
  if (projectFiles.length) {
    if (files.length !== 1) {
      showToast('Import a Folio JSON or project ZIP by itself.', 'warning');
      return;
    }
    setBusy('Opening project', `Reading ${files[0].name}…`, .2);
    try {
      if (/\.zip$/i.test(files[0].name)) await importProjectZip(files[0]);
      else await importProjectCandidate(JSON.parse(await files[0].text()));
    } catch (error) {
      showToast(error.message, 'error', 7000);
    } finally { clearBusy(); }
    return;
  }

  if (filesystemSession) { await importFilesystemFiles(files); return; }

  const controller = new AbortController();
  ui.batchAbortController = controller;
  const startingPageCount = store.state.project.pages.length;
  const requestedIdentities = new Set();
  setBusy('Importing sources', `Preparing ${files.length} file${files.length === 1 ? '' : 's'}…`, 0, { cancelable: true });
  try {
    const summary = await runDurableBatch(files, async (file, index, total, signal) => {
      updateBusy(`Reading ${file.name}`, index / total);
      const lower = file.name.toLowerCase();
      if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
        const result = await renderPdfPages(file, {
          scale: 2,
          maxPages: 50,
          signal,
          onProgress: ({ current, total: pdfTotal }) => updateBusy(`Rendering ${file.name} — page ${current} of ${pdfTotal}`, (index + current / pdfTotal) / files.length),
          onPage: async (renderedPage) => {
            const identity = `${fileIdentity(file, 'pdf')}:${renderedPage.pageNumber}`;
            if (!requestedIdentities.add(identity) || hasSourceIdentity(identity)) throw new Error(`This PDF page was already imported: ${file.name} page ${renderedPage.pageNumber}.`);
            await commitCompletedResult({
              kind: 'page',
              page: createPage({
                label: renderedPage.label, imageDataUrl: renderedPage.dataUrl, width: renderedPage.width, height: renderedPage.height,
                source: { kind: 'pdf', fileName: file.name, importIdentity: identity, pageNumber: renderedPage.pageNumber, totalPages: renderedPage.totalPages }
              })
            }, { index: renderedPage.pageNumber - 1, total: Math.min(renderedPage.totalPages, 50) });
          }
        });
        if (result.truncated) showToast(`${file.name} has ${result.totalPages} pages; the first 50 were imported.`, 'warning', 7000);
        return { kind: 'pdf', file, result };
      }
      if (imageFile(file)) {
        const identity = fileIdentity(file);
        if (!requestedIdentities.add(identity) || hasSourceIdentity(identity)) throw new Error(`This image source was already imported: ${file.name}.`);
        return {
          kind: 'page',
          page: await imagePageFromBlob(file, file.name, { kind: 'image', fileName: file.name, importIdentity: identity })
        };
      }
      throw new Error(`Unsupported file type: ${file.name}`);
    }, {
      signal: controller.signal,
      onSuccess: async (result, _file, index, batchSummary) => {
        if (result.kind === 'page') await commitCompletedResult(result, { index, total: batchSummary.total });
      },
      onProgress: (progress) => updateBusy(`Processed ${progress.processed} of ${progress.total} source files`, progress.processed / progress.total)
    });
    const pdfFailures = summary.completed.flatMap((entry) => entry.result?.kind === 'pdf' ? entry.result.result.summary.failed : []);
    rememberBatchSummary('Source import', summary, {
      completedLabel: 'page',
      completedCount: store.state.project.pages.length - startingPageCount,
      failures: [...summary.failed, ...pdfFailures]
    });
    renderApp();
  } catch (error) {
    const summary = error.batchSummary;
    if (summary) rememberBatchSummary('Source import', summary, {
      completedLabel: 'page', completedCount: store.state.project.pages.length - startingPageCount
    });
    else showToast(error.message, 'error', 7000);
    renderApp();
  } finally {
    if (ui.batchAbortController === controller) ui.batchAbortController = null;
    clearBusy();
  }
}

async function readClipboardImage() {
  if (!workAllowed()) return;
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((candidate) => candidate.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      await appendPages([await imagePageFromBlob(blob, `Clipboard capture ${new Date().toLocaleString()}`, { kind: 'clipboard' })]);
      return;
    }
    showToast('No image was found on the clipboard.', 'warning');
  } catch (error) {
    showToast(`Clipboard access failed: ${error.message}`, 'error', 7000);
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload;
}

function fetchBhlMetadata(path, apiKey) {
  return fetchJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey }) });
}


async function inspectBhlSource() {
  const reference = parseBhlReference(ui.bhlUrl);
  if (!reference) { showToast('Enter a valid BHL page or item URL.', 'warning'); return; }
  setBusy('Inspecting BHL source', `Reading ${reference.kind} ${reference.id}…`, .1);
  try {
    if (reference.kind === 'page') {
      let metadata = {};
      if (ui.bhlApiKey) {
        const payload = await fetchBhlMetadata(`/api/bhl/page/${reference.id}/metadata`, ui.bhlApiKey);
        metadata = extractBhlResult(payload) || {};
      }
      store.state.bhlItemPreview = {
        kind: 'page', id: reference.id,
        title: metadata.Title || metadata.ItemTitle || `BHL page ${reference.id}`,
        metadata,
        pages: [{ id: reference.id, label: bhlPageLabel(metadata, reference.id) }]
      };
      store.state.bhlSelectedPages = new Set([String(reference.id)]);
    } else {
      if (!ui.bhlApiKey) throw new Error('A BHL API key is required to browse an item and its page list.');
      const payload = await fetchBhlMetadata(`/api/bhl/item/${reference.id}/metadata`, ui.bhlApiKey);
      const item = extractBhlResult(payload) || {};
      const sourcePages = Array.isArray(item.Pages) ? item.Pages : [];
      const visible = sourcePages.slice(0, 80);
      store.state.bhlItemPreview = {
        kind: 'item', id: reference.id,
        title: item.Title || item.FullTitle || `BHL item ${reference.id}`,
        metadata: item,
        truncated: sourcePages.length > visible.length,
        pages: visible.map((page, index) => ({ id: String(page.PageID), label: bhlPageLabel(page, page.PageID), metadata: page }))
      };
      store.state.bhlSelectedPages = new Set(visible.slice(0, Math.min(5, visible.length)).map((page) => String(page.PageID)));
    }
    renderDialogLayer();
  } catch (error) {
    showToast(error.message, 'error', 8000);
  } finally { clearBusy(); }
}

function extractNames(metadata) {
  const names = metadata?.Names || metadata?.ScientificNames || [];
  return (Array.isArray(names) ? names : []).map((entry) => typeof entry === 'string' ? entry : entry.NameFound || entry.NameConfirmed || entry.ScientificName || '').filter(Boolean);
}

async function importBhlPage(pageDescriptor, preview, index, total) {
  const pageId = String(pageDescriptor.id);
  updateBusy(`Downloading BHL page ${index + 1} of ${total}`, index / total);
  const [imageResponse, textResponse] = await Promise.all([
    fetch(bhlImageUrl(pageId)),
    fetch(`/api/bhl/page/${encodeURIComponent(pageId)}/text`)
  ]);
  if (!imageResponse.ok) throw new Error(`Unable to retrieve BHL page image ${pageId}.`);
  const imageBlob = await imageResponse.blob();
  const bhlText = textResponse.ok ? await textResponse.text() : '';
  let metadata = pageDescriptor.metadata || {};
  if (ui.bhlApiKey && preview.kind === 'page') metadata = preview.metadata || metadata;
  if (ui.bhlApiKey && preview.kind === 'item' && (!metadata || !metadata.PageID)) {
    try {
      const payload = await fetchBhlMetadata(`/api/bhl/page/${pageId}/metadata`, ui.bhlApiKey);
      metadata = extractBhlResult(payload) || metadata;
    } catch { /* item metadata still provides enough provenance */ }
  }
  const item = preview.metadata || {};
  const page = await imagePageFromBlob(imageBlob, pageDescriptor.label || `BHL page ${pageId}`, {
    kind: 'bhl', originalUrl: bhlPageUrl(pageId), bhlPageId: pageId, importIdentity: `bhl:${pageId}`,
    bhlItemId: String(metadata.ItemID || item.ItemID || (preview.kind === 'item' ? preview.id : '')),
    title: item.Title || item.FullTitle || metadata.Title || preview.title || '',
    author: item.Authors?.map?.((author) => author.Name || author.FullName).filter(Boolean).join('; ') || item.Author || '',
    publicationYear: item.Year || item.PublicationDate || '',
    holdingInstitution: item.HoldingInstitution || item.Contributor || metadata.HoldingInstitution || '',
    rights: item.Rights || item.LicenseUrl || metadata.Rights || '',
    copyrightStatus: item.CopyrightStatus || ''
  });
  page.bhlOcrText = bhlText || metadata.OcrText || metadata.OCRText || '';
  page.bhlNames = extractNames(metadata);
  if (page.bhlOcrText) {
    const regions = regionsFromPlainText(page.bhlOcrText, page.image.width, page.image.height, 'bhl-ocr');
    const run = createOcrRun({ engine: 'bhl', engineVersion: 'BHL source text', text: page.bhlOcrText, regions }, { origin: 'bhl', imageWidth: page.image.width, imageHeight: page.image.height });
    applyOcrRun(page, run, { mode: 'compare' });
  }
  return page;
}

async function importSelectedBhlPages() {
  if (!workAllowed()) return;
  const preview = store.state.bhlItemPreview;
  if (!preview) return;
  const selected = preview.pages.filter((page) => store.state.bhlSelectedPages.has(String(page.id))).slice(0, filesystemSession ? 10000 : 25);
  if (filesystemSession && selected.length) {
    const sources = selected.map((descriptor) => ({ kind: 'bhl', identity: `bhl:${descriptor.id}`, descriptor,
      preview: { kind: preview.kind, id: preview.id, title: preview.title, metadata: preview.metadata || {} } }));
    const job = createIngestionJob('bhl', sources, { requestedPageIds: selected.map((page) => String(page.id)) });
    await adapters.filesystem.saveJob(store.state.project.id, job);
    await runSavedJob(job); return;
  }
  if (!selected.length) return;
  if (store.state.bhlSelectedPages.size > 25) showToast('Folio imports at most 25 BHL pages in one deliberate batch.', 'warning');
  const controller = new AbortController();
  ui.batchAbortController = controller;
  setBusy('Importing from BHL', `Preparing ${selected.length} page${selected.length === 1 ? '' : 's'}…`, 0, { cancelable: true });
  try {
    const requestedIds = new Set();
    const summary = await runDurableBatch(selected, async (descriptor, index, total) => {
      const pageId = String(descriptor.id);
      if (!requestedIds.add(pageId) || hasSourceIdentity(`bhl:${pageId}`)) throw new Error(`This BHL page was already imported: ${pageId}.`);
      return { kind: 'page', page: await importBhlPage(descriptor, preview, index, total) };
    }, {
      signal: controller.signal,
      onSuccess: (result, _descriptor, index, batchSummary) => commitCompletedResult(result, { index, total: batchSummary.total }),
      onProgress: (progress) => updateBusy(`Processed ${progress.processed} of ${progress.total} BHL pages`, progress.processed / progress.total)
    });
    saveLocalSettings(buildLocalSettings(loadLocalSettings(), { theme: document.documentElement.dataset.theme, rememberBhlKey: ui.rememberBhlKey, bhlApiKey: ui.bhlApiKey }));
    rememberBatchSummary('BHL import', summary, { completedLabel: 'page' });
    renderApp();
  } catch (error) {
    if (error.batchSummary) rememberBatchSummary('BHL import', error.batchSummary, { completedLabel: 'page' });
    else showToast(error.message, 'error', 9000);
    renderApp();
  } finally {
    if (ui.batchAbortController === controller) ui.batchAbortController = null;
    clearBusy();
  }
}

function ocrPagesForScope(scope) {
  if (scope === 'all') return store.state.project.pages.map((page) => ({ id: page.id, label: page.label, regions: page.regions, _unloaded: page._unloaded, _summary: page._summary }));
  if (scope === 'empty') return ocrPagesForScope('all').filter((page) => !(page._summary?.regions ?? page.regions.length));
  return currentPage() ? [currentPage()] : [];
}

async function runOcrFromDialog() {
  if (!workAllowed()) return;
  const settings = store.state.project.settings;
  const pages = ocrPagesForScope(ui.ocrScope);
  if (!pages.length) { showToast('No pages match the selected recognition scope.', 'warning'); return; }
  const languages = settings.languages || [];
  if (!languages.length) { showToast('Select at least one OCR language.', 'warning'); return; }
  const engineIds = configuredEngineIds(settings);
  if (settings.ocrApplyMode === 'replace' && engineIds.length > 1) {
    showToast('Canonical replacement requires exactly one OCR engine. Choose Preserve and compare for multi-engine recognition.', 'warning', 8000);
    return;
  }
  const registry = createDefaultOcrEngineRegistry({ serverStatus: store.state.serverStatus || {} });
  if (filesystemSession && settings.ocrApplyMode !== 'replace') {
    await store.saveNow();
    const job = await createOcrJob(pages, registry, engineIds, settings);
    await adapters.filesystem.saveJob(store.state.project.id, job);
    await runSavedJob(job);
    return;
  }
  const replacing = settings.ocrApplyMode === 'replace' && pages.some((page) => page._summary?.regions || page.regions.length);
  if (replacing && !confirm(`Recognition will replace existing canonical transcription on ${pages.length} page${pages.length === 1 ? '' : 's'}. Continue?`)) return;
  closeDialogs();
  const controller = new AbortController();
  ui.batchAbortController = controller;
  setBusy('Recognizing document', `Preparing ${pages[0].label}`, 0, { cancelable: true });
  let sessions = new Map();
  try {
    const opened = await openOcrEngineSessions(registry, engineIds, (engine) => ({
      languages,
      psm: settings.pageSegmentationMode,
      signal: controller.signal,
      onProgress: ({ status, progress }) => updateBusy(`${engine.label}: ${status}`, progress * .85 / Math.max(1, pages.length))
    }));
    sessions = opened.sessions;
    if (!sessions.size) throw new Error(opened.failures.map((failure) => `${failure.label}: ${failure.message}`).join(' ') || 'No selected OCR engine is available.');
    const items = buildOcrWorkItems(pages, sessions);
    const summary = await runDurableBatch(items, async (item, index, total) => {
      const descriptor = item.page;
      const page = filesystemSession ? await filesystemSession.loadPage(descriptor.id) : store.state.project.pages.find((candidate) => candidate.id === descriptor.id);
      const baseProgress = index / Math.max(1, total);
      updateBusy(`Preprocessing ${page.label} for ${sessions.get(item.engineId).engine.label}`, baseProgress + .02 / Math.max(1, total));
      const processed = await preprocessImage(page.image.originalDataUrl, settings.preprocessing);
      const result = await sessions.get(item.engineId).session.recognize(processed.dataUrl, processed.width, processed.height);
      const run = createOcrRun(ocrResultInSourceCoordinates(result, page, processed.rotation), {
        origin: 'local', languages, pageSegmentationMode: settings.pageSegmentationMode,
        preprocessing: settings.preprocessing, imageWidth: page.image.width, imageHeight: page.image.height
      });
      return { kind: 'ocr', page, processed, run, mode: engineIds.length > 1 ? 'compare' : (settings.ocrApplyMode || 'compare') };
    }, {
      signal: controller.signal,
      retainResults: !filesystemSession,
      onSuccess: (result, _item, index, batchSummary) => commitCompletedResult(result, { index, total: batchSummary.total }),
      onProgress: (progress) => updateBusy(`Processed ${progress.processed} of ${progress.total} OCR runs`, progress.processed / Math.max(1, progress.total))
    });
    if (summary.completed.length) store.state.showProcessed = true;
    const unavailable = opened.failures.map((failure, index) => ({ index: -(index + 1), item: { label: failure.label }, message: failure.message }));
    rememberBatchSummary('OCR', summary, { completedLabel: 'run', failures: [...unavailable, ...summary.failed] });
    renderApp();
  } catch (error) {
    if (error.batchSummary) rememberBatchSummary('OCR', error.batchSummary, { completedLabel: 'run' });
    else showToast(`Recognition failed: ${error.message}`, 'error', 10000);
  } finally {
    await closeOcrEngineSessions(sessions);
    if (ui.batchAbortController === controller) ui.batchAbortController = null;
    clearBusy();
  }
}

async function performExport(format) {
  let project = store.state.project;
  const base = defaultExportBase(project);
  try {
    if (filesystemSession && ['json', 'zip'].includes(format)) {
      downloadBlob(await filesystemSession.exportRescue(format), `${base}.${format === 'zip' ? 'zip' : 'folio.json'}`);
      showToast('Rescue copy exported with current cached edits.'); return;
    }
    if (filesystemSession) {
      const pages = [];
      for (const descriptor of project.pages) {
        const page = descriptor._unloaded ? await adapters.filesystem.loadPage(project.id, descriptor.id) : descriptor;
        // Semantic export retains text/provenance only, never a volume of images or evidence runs.
        pages.push({ id: page.id, label: page.label, regions: page.regions, source: page.source });
      }
      project = { ...project, pages };
    }
    if (format === 'markdown') downloadText(exportMarkdown(project), `${base}.md`, 'text/markdown;charset=utf-8');
    else if (format === 'text') downloadText(exportPlainText(project), `${base}.txt`);
    else if (format === 'html') downloadText(exportHtml(project), `${base}.html`, 'text/html;charset=utf-8');
    else if (format === 'json') downloadText(exportJson(project), `${base}.folio.json`, 'application/json;charset=utf-8');
    else if (format === 'clipboard') { await copyText(exportMarkdown(project)); showToast('Markdown copied to the clipboard.'); return; }
    else if (format === 'zip') {
      setBusy('Building project archive', 'Collecting sources, processed images, and exports…', .2);
      await exportProjectZip(project);
      clearBusy();
    }
    showToast(`${format === 'zip' ? 'Project archive' : format.toUpperCase()} export created.`);
  } catch (error) {
    clearBusy();
    showToast(`Export failed: ${error.message}`, 'error', 8000);
  }
}

async function saveSettingsFromDialog() {
  const get = (field) => dialogRoot.querySelector(`[data-field="${field}"]`);
  store.update((state) => {
    state.project.title = get('settings-title')?.value.trim() || 'Untitled transcription';
    state.project.metadata.author = get('settings-author')?.value.trim() || '';
    state.project.metadata.publicationYear = get('settings-year')?.value.trim() || '';
    state.project.metadata.description = get('settings-description')?.value.trim() || '';
    state.project.metadata.languageNotes = get('settings-language-notes')?.value.trim() || '';
    state.project.settings.confidenceThreshold = clamp(Number(get('settings-threshold')?.value) || 72, 1, 99);
  }, { reason: 'settings' });
  const theme = get('settings-theme')?.value || 'dark';
  document.documentElement.dataset.theme = theme;
  saveLocalSettings(buildLocalSettings(loadLocalSettings(), { theme, rememberBhlKey: ui.rememberBhlKey, bhlApiKey: ui.bhlApiKey }));
  closeDialogs();
  renderApp();
  try {
    await store.saveNow();
    if (!store.state.dirty) showToast('Project settings saved.');
  } catch { /* retain the recovery panel and in-memory settings */ }
}

async function createNewProject() {
  if (ui.newBackend === 'filesystem') {
    await transitionBundle(async () => {
      const project = createProject('Untitled transcription');
      await adapters.filesystem.createProject(project);
      return filesystemBundle(project.id);
    });
  } else await transitionToProject(createProject('Untitled transcription'));
  closeDialogs();
  renderApp();
}

async function openSavedProject(id, backend = 'indexeddb') {
  if (backend === 'filesystem') {
    await transitionBundle(() => filesystemBundle(id));
    closeDialogs(); renderApp(); return;
  }
  await transitionToProject(async () => {
    const project = await loadProject(id);
    if (!project) throw new Error('The selected local project could not be found.');
    return normalizeProject(project);
  }, { persisted: true });
  closeDialogs();
  renderApp();
}

async function duplicateSavedProject(id) {
  const source = await loadProject(id);
  if (!source) return;
  const project = normalizeProject(structuredClone(source));
  project.id = crypto.randomUUID ? `project-${crypto.randomUUID()}` : `project-${Date.now()}`;
  project.title = `${project.title} — Copy`;
  project.createdAt = nowIso(); project.updatedAt = nowIso();
  await saveProject(project);
  store.state.projects = await listProjects();
  renderDialogLayer();
  showToast('Project duplicated.');
}

async function deleteSavedProject(id, backend = 'indexeddb') {
  const project = store.state.projects.find((candidate) => candidate.id === id && candidate.backend === backend);
  if (!project || !confirm(`Delete the local project “${project.title}”? This cannot be undone.`)) return;
  await adapters[backend].deleteProject(id);
  store.state.projects = await listProjects();
  renderDialogLayer();
}

async function loadDemo() {
  setBusy('Opening structured demo', 'Preparing a historical botanical page…', .2);
  try {
    const blob = await (await fetch('/assets/demo-page.svg')).blob();
    const dataUrl = await blobToDataUrl(blob);
    const project = createProject('Flora Texana — Demo transcription');
    project.metadata = { description: 'A structured demonstration of Folio OCR Workspace.', author: 'Demonstration volume', publicationYear: '1884', languageNotes: 'English body text with botanical Latin.' };
    const page = createPage({
      label: 'Page 37', imageDataUrl: dataUrl, width: 1200, height: 1650,
      source: { kind: 'demo', fileName: 'demo-page.svg', title: 'Flora Texana', author: 'Demonstration volume', publicationYear: '1884', rights: 'Generated demonstration; not a historical source.' },
      regions: [
        { order: 1, type: 'header', text: 'THE BOTANICAL CABINET', bbox: { x: 245, y: 96, w: 710, h: 52 }, confidence: 98, verified: true },
        { order: 2, type: 'title', text: 'FLORA TEXANA', bbox: { x: 270, y: 190, w: 660, h: 92 }, confidence: 97, verified: true, style: { relativeScale: 2.4, alignment: 'center', allCaps: true } },
        { order: 3, type: 'heading-2', text: 'or, Notes on the Plants of the Southern Prairies', bbox: { x: 225, y: 286, w: 750, h: 48 }, confidence: 92, style: { relativeScale: 1.1, alignment: 'center', italic: true } },
        { order: 4, type: 'heading-1', text: 'CHAPTER IV.\nThe Native Ferns and Their Allies', bbox: { x: 245, y: 390, w: 710, h: 110 }, confidence: 96, verified: true, style: { relativeScale: 1.65, alignment: 'center' } },
        { order: 5, type: 'paragraph', text: 'The traveller who enters the shaded bottoms of the Trinity will observe several delicate species, their fronds unfolding among the limestone and fallen timber. The older authors place these plants under the name Filices, while the modern arrangement distinguishes the families with greater precision.', bbox: { x: 135, y: 535, w: 930, h: 220 }, confidence: 91, language: 'eng' },
        { order: 6, type: 'heading-2', text: 'Family POLYPODIACEÆ.', bbox: { x: 140, y: 790, w: 520, h: 52 }, confidence: 93, language: 'lat', style: { relativeScale: 1.35, bold: true } },
        { order: 7, type: 'list-item', text: '1. Polypodium polypodioides. — Frondes coriaceæ, pinnatifidæ; sori rotundi. On live-oaks and shaded sandstone.', bbox: { x: 155, y: 850, w: 900, h: 95 }, confidence: 79, language: 'lat + eng' },
        { order: 8, type: 'list-item', text: '2. Adiantum capillus-veneris. — Stipes nitidi; pinnulæ cuneatæ. Found near springs and calcareous seeps.', bbox: { x: 155, y: 955, w: 900, h: 95 }, confidence: 74, language: 'lat + eng' },
        { order: 9, type: 'caption', text: 'Plate XII. — A fern observed near a limestone spring.', bbox: { x: 280, y: 1477, w: 640, h: 50 }, confidence: 94, verified: true },
        { order: 10, type: 'page-number', text: '37', bbox: { x: 568, y: 1535, w: 64, h: 38 }, confidence: 99, verified: true }
      ]
    });
    page.regions.find((region) => region.order === 3).type = 'unknown';
    page.regions.find((region) => region.order === 8).confidence = 61;
    const firstRun = createOcrRun({ engine: 'demo-first-pass', engineVersion: '1.0', text: page.regions.map((region) => region.text).join('\n'), regions: structuredClone(page.regions) }, { origin: 'imported', languages: ['eng', 'lat'], pageSegmentationMode: '3', imageWidth: page.image.width, imageHeight: page.image.height });
    applyOcrRun(page, firstRun, { mode: 'compare' });
    const conflictingRegions = structuredClone(page.regions).map((region) => {
      if (region.order === 5) return { ...region, text: region.text.replace('Trinity', 'Trinitv'), confidence: 67 };
      if (region.order === 7) return { ...region, text: region.text.replace('live-oaks', 'line-oaks'), confidence: 69 };
      return region;
    });
    const secondRun = createOcrRun({ engine: 'demo-second-pass', engineVersion: '1.1', text: conflictingRegions.map((region) => region.text).join('\n'), regions: conflictingRegions }, { origin: 'imported', languages: ['eng', 'lat'], pageSegmentationMode: '3', imageWidth: page.image.width, imageHeight: page.image.height });
    applyOcrRun(page, secondRun, { mode: 'compare' });
    const reviewPage = createPage({
      label: 'Page 38', imageDataUrl: dataUrl, width: 1200, height: 1650,
      source: { kind: 'demo', fileName: 'demo-page.svg', title: 'Flora Texana', rights: 'Generated demonstration; not a historical source.' },
      regions: [{ order: 1, type: 'unknown', text: '', confidence: 24, source: 'demo-first-pass', bbox: { x: 180, y: 460, w: 820, h: 90 } }]
    });
    project.pages.push(page, reviewPage);
    await transitionToProject(project);
    renderApp();
    showToast('Structured demo opened. Select regions to inspect and edit them.');
  } catch (error) { showToast(error.message, 'error'); }
  finally { clearBusy(); }
}

function setSelectedRegionInDom(regionId) {
  store.state.selectedRegionId = regionId;
  root.querySelectorAll('.region-card.selected,.region-box.selected').forEach((element) => element.classList.remove('selected'));
  root.querySelector(`[data-region-card="${CSS.escape(regionId)}"]`)?.classList.add('selected');
  root.querySelector(`.region-box[data-region-id="${CSS.escape(regionId)}"]`)?.classList.add('selected');
}

function applyRegionFilterDom() {
  const page = currentPage();
  if (!page) return;
  const visible = new Set(filteredRegions(page).map((region) => region.id));
  root.querySelectorAll('[data-region-card]').forEach((card) => { card.hidden = !visible.has(card.dataset.regionCard); });
}

async function handleRootClick(event) {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const action = control.dataset.action;
  if (DURABILITY_ACTIONS.has(action) && !workAllowed()) return;
  if (store.state.transitioning && !['open-export', 'export-format', 'close-dialog'].includes(action)) return;
  if (action === 'select-region' && ['TEXTAREA', 'INPUT', 'SELECT'].includes(event.target.tagName) && control !== event.target) {
    setSelectedRegionInDom(control.dataset.regionId);
    return;
  }
  const pageId = control.dataset.pageId;
  const regionId = control.dataset.regionId;
  switch (action) {
    case 'open-import': await openDialog('import'); break;
    case 'open-ocr': await openDialog('ocr'); break;
    case 'open-export': await openDialog('export'); break;
    case 'open-settings': await openDialog('settings'); break;
    case 'open-projects': await openDialog('projects'); break;
    case 'open-jobs': await openJobs(); break;
    case 'load-demo': await loadDemo(); break;
    case 'undo': await applyHistory('undo'); renderApp({ preserveScroll: true }); break;
    case 'redo': await applyHistory('redo'); renderApp({ preserveScroll: true }); break;
    case 'select-page': await selectPage(pageId); break;
    case 'page-up': event.stopPropagation(); movePage(pageId, -1); break;
    case 'page-down': event.stopPropagation(); movePage(pageId, 1); break;
    case 'delete-page': await removeCurrentPage(); break;
    case 'select-region': selectRegion(regionId); break;
    case 'toggle-verified': event.stopPropagation(); toggleRegionFlag(regionId, 'verified'); break;
    case 'region-up': event.stopPropagation(); moveRegion(regionId, -1); break;
    case 'region-down': event.stopPropagation(); moveRegion(regionId, 1); break;
    case 'right-tab': store.state.rightTab = control.dataset.tab; ui.editorOpen = true; renderApp({ preserveScroll: true }); break;
    case 'document-mode': store.state.documentMode = control.dataset.mode; renderApp({ preserveScroll: true }); break;
    case 'toggle-overlays': store.state.showOverlays = !store.state.showOverlays; renderApp({ preserveScroll: true }); break;
    case 'toggle-processed': store.state.showProcessed = !store.state.showProcessed; store.state.fitMode = 'page'; renderApp(); break;
    case 'toggle-draw': store.state.drawMode = !store.state.drawMode; renderApp({ preserveScroll: true }); break;
    case 'zoom-in': store.state.fitMode = 'manual'; store.state.zoom = clamp(store.state.zoom * 1.2, .04, 4); applyZoom(); break;
    case 'zoom-out': store.state.fitMode = 'manual'; store.state.zoom = clamp(store.state.zoom / 1.2, .04, 4); applyZoom(); break;
    case 'fit-page': store.state.fitMode = 'page'; applyFitMode(); break;
    case 'fit-width': store.state.fitMode = 'width'; applyFitMode(); break;
    case 'previous-review': await navigateReview(-1); break;
    case 'next-review': await navigateReview(1); break;
    case 'accept-alternative': resolveAlternative(control.dataset.alternativeId, 'accept'); break;
    case 'dismiss-alternative': resolveAlternative(control.dataset.alternativeId, 'dismiss'); break;
    case 'retry-save': await retrySave(); break;
    case 'restore-canonical-revision': await restoreRevision(control.dataset.revisionId); break;
    case 'restore-ocr-run': await restoreOcrRun(control.dataset.runId); break;
    case 'replace-with-local-text': replaceRegionsFromText(currentPage()?.rawOcr?.text, 'local-ocr-draft'); break;
    case 'replace-with-bhl-text': replaceRegionsFromText(currentPage()?.bhlOcrText, 'bhl-ocr'); break;
    case 'merge-next': mergeWithNext(); break;
    case 'split-region': splitRegion(); break;
    case 'duplicate-region': duplicateRegion(); break;
    case 'delete-region': deleteRegion(); break;
    case 'toggle-pages': ui.pagesOpen = !ui.pagesOpen; renderApp({ preserveScroll: true }); break;
  }
}

function handleRootFocusIn(event) {
  const card = event.target.closest('[data-region-card]');
  if (card) {
    setSelectedRegionInDom(card.dataset.regionCard);
    if (event.target.matches('[data-field="region-text"]') && !event.target.dataset.historyRecorded) {
      const page = currentPage();
      if (page) store.recordPageHistory(page.id);
      event.target.dataset.historyRecorded = 'true';
    }
  }
}

function handleRootInput(event) {
  if (store.state.transitioning || store.state.busy) return;
  const field = event.target.dataset.field;
  if (!field) return;
  if (field === 'project-title') {
    store.state.project.title = event.target.value;
    store.markDirty();
  } else if (field === 'region-text') {
    const region = currentPage()?.regions.find((candidate) => candidate.id === event.target.dataset.regionId);
    if (region) { region.text = event.target.value; store.markDirty(); }
  } else if (field === 'page-notes') {
    const page = currentPage(); if (page) { page.notes = event.target.value; store.markDirty(); }
  } else if (field === 'region-search') {
    store.state.regionSearch = event.target.value;
    applyRegionFilterDom();
  }
}

function handleRootChange(event) {
  if (store.state.transitioning || store.state.busy) return;
  const field = event.target.dataset.field;
  if (!field) return;
  if (field === 'region-filter') { store.state.regionFilter = event.target.value; renderApp({ preserveScroll: true }); return; }
  const mapping = {
    'region-type': 'type', 'region-language': 'language', 'region-order': 'order', 'region-confidence': 'confidence',
    'region-verified': 'verified', 'region-ignored': 'ignored', 'region-scale': 'scale', 'region-alignment': 'alignment',
    'bbox-x': 'bbox-x', 'bbox-y': 'bbox-y', 'bbox-w': 'bbox-w', 'bbox-h': 'bbox-h'
  };
  if (mapping[field]) updateSelectedRegion(mapping[field], ['region-verified', 'region-ignored'].includes(field) ? event.target.checked : event.target.value);
}

async function handleDialogClick(event) {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const action = control.dataset.action;
  if (DURABILITY_ACTIONS.has(action) && !workAllowed()) return;
  if (store.state.transitioning && !['open-export', 'export-format', 'close-dialog'].includes(action)) return;
  if (action === 'dialog-backdrop' && event.target !== control) return;
  switch (action) {
    case 'dialog-backdrop':
    case 'close-dialog': closeDialogs(); break;
    case 'open-capture-bridge': await openCaptureBridge(); break;
    case 'bridge-export': await exportCaptureRequest(); break;
    case 'bridge-import': dialogRoot.querySelector('[data-bridge-result-input]')?.click(); break;
    case 'bridge-download': {
      const entry = selectedBridgeEntry();
      if (entry) { await store.saveNow(); downloadText(JSON.stringify(entry.request, null, 2), `capture-request-${entry.request.request_id}.json`, 'application/json'); }
      break;
    }
    case 'bridge-revise': await reviseCaptureRequest(); break;
    case 'bridge-new': ui.bridge.parentRequestId = null; renderDialogLayer(); break;
    case 'bridge-group-all': ui.bridge.selection.forEach((item) => { ui.bridge.assignments[item.regionId] = '1'; }); renderDialogLayer(); break;
    case 'bridge-move': {
      const index = Number(control.dataset.index), target = index + Number(control.dataset.delta);
      if (target >= 0 && target < ui.bridge.selection.length) [ui.bridge.selection[index], ui.bridge.selection[target]] = [ui.bridge.selection[target], ui.bridge.selection[index]];
      renderDialogLayer(); break;
    }
    case 'bridge-region': {
      const page = store.state.project.pages.find((item) => item.id === control.dataset.pageId);
      if (!page) { showToast('The original source page was removed; its saved evidence remains in request history.', 'warning'); break; }
      await selectPage(page.id);
      if (!currentPage()?.regions.some((item) => item.id === control.dataset.regionId)) { showToast('This region changed or was removed. Inspect its original text in the saved request.', 'warning'); break; }
      closeDialogs(); store.state.rightTab = 'document'; ui.editorOpen = true; selectRegion(control.dataset.regionId); break;
    }
    case 'import-tab': ui.importTab = control.dataset.tab; store.state.bhlItemPreview = null; store.state.bhlSelectedPages = new Set(); renderDialogLayer(); break;
    case 'choose-files': dialogRoot.querySelector('[data-file-input]')?.click(); break;
    case 'read-clipboard': await readClipboardImage(); break;
    case 'inspect-bhl': await inspectBhlSource(); break;
    case 'bhl-select-all': {
      const pages = store.state.bhlItemPreview?.pages || [];
      store.state.bhlSelectedPages = store.state.bhlSelectedPages.size === pages.length ? new Set() : new Set(pages.map((page) => String(page.id)));
      renderDialogLayer(); break;
    }
    case 'import-bhl-selected': await importSelectedBhlPages(); break;
    case 'run-ocr': collectOcrDialogSettings(); await runOcrFromDialog(); break;
    case 'export-format': await performExport(control.dataset.format); break;
    case 'save-settings': await saveSettingsFromDialog(); break;
    case 'open-about': store.state.dialog = 'about'; renderDialogLayer(); break;
    case 'new-project': await createNewProject(); break;
    case 'migrate-project': await migrateSavedProject(control.dataset.projectId); break;
    case 'open-jobs': await openJobs(); break;
    case 'recovery-project': await openJobs(control.dataset.projectId); ui.recoveryScan = await adapters.filesystem.recoveryScan(control.dataset.projectId); renderDialogLayer(); break;
    case 'resume-job': await runSavedJob(control.dataset.jobId); break;
    case 'cancel-job': {
      const job = await adapters.filesystem.loadJob(filesystemSession?.project.id || ui.startupRecoveryId, control.dataset.jobId);
      job.state = 'canceled'; job.cancellation = true;
      await adapters.filesystem.saveJob(filesystemSession?.project.id || ui.startupRecoveryId, job); await openJobs(); break;
    }
    case 'scan-recovery': ui.recoveryScan = await adapters.filesystem.recoveryScan(ui.jobsProjectId); renderDialogLayer(); break;
    case 'rebuild-index': {
      if (!filesystemSession) break;
      await store.saveNow();
      const id = store.state.project.id;
      await adapters.filesystem.rebuildIndex(id);
      await transitionBundle(() => filesystemBundle(id)); renderApp(); await openJobs(); break;
    }
    case 'recover-previous': {
      const id = ui.jobsProjectId;
      if (!confirm('Restore the previous committed manifest? Current files will be preserved for recovery.')) break;
      if (filesystemSession) await store.saveNow();
      await adapters.filesystem.recoverPrevious(id);
      await transitionBundle(() => filesystemBundle(id)); ui.startupRecoveryId = null; closeDialogs(); renderApp(); break;
    }
    case 'open-project': await openSavedProject(control.dataset.projectId, control.dataset.backend); break;
    case 'duplicate-project': await duplicateSavedProject(control.dataset.projectId); break;
    case 'delete-project': await deleteSavedProject(control.dataset.projectId, control.dataset.backend); break;
    case 'choose-project-file': {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.json,.folio.json,.zip';
      input.addEventListener('change', () => void handleFiles(input.files).catch((error) => showToast(error.message, 'error')), { once: true });
      input.click(); break;
    }
  }
}

function handleDialogInput(event) {
  const field = event.target.dataset.field;
  if (field === 'bridge-logical-note') { ui.bridge.logicalNoteId = event.target.value; return; }
  if (field === 'bridge-group') { ui.bridge.assignments[event.target.dataset.regionId] = event.target.value; return; }
  if (field === 'bhl-url') ui.bhlUrl = event.target.value;
  else if (field === 'bhl-key') ui.bhlApiKey = event.target.value;
  else if (field === 'prep-contrast') {
    const number = dialogRoot.querySelector('[data-field="prep-contrast-number"]'); if (number) number.value = event.target.value;
  } else if (field === 'prep-contrast-number') {
    const range = dialogRoot.querySelector('[data-field="prep-contrast"]'); if (range) range.value = event.target.value;
  } else if (field === 'prep-brightness') {
    const number = dialogRoot.querySelector('[data-field="prep-brightness-number"]'); if (number) number.value = event.target.value;
  } else if (field === 'prep-brightness-number') {
    const range = dialogRoot.querySelector('[data-field="prep-brightness"]'); if (range) range.value = event.target.value;
  }
}

function handleDialogChange(event) {
  const field = event.target.dataset.field;
  if (field?.startsWith('bridge-')) {
    void handleBridgeChange(event).catch((error) => { showToast(error.message, 'error', 7000); renderDialogLayer(); });
    return;
  }
  if (event.target.matches('[data-bridge-result-input]')) {
    void importCaptureResult(event.target.files?.[0]).catch((error) => showToast(error.message, 'error', 7000));
    return;
  }
  if (field === 'new-backend') ui.newBackend = event.target.value;
  else if (field === 'remember-bhl-key') ui.rememberBhlKey = event.target.checked;
  else if (field === 'bhl-page-select') {
    const id = String(event.target.value);
    if (event.target.checked) store.state.bhlSelectedPages.add(id); else store.state.bhlSelectedPages.delete(id);
    const option = event.target.closest('.bhl-page-option'); option?.classList.toggle('selected', event.target.checked);
    const button = dialogRoot.querySelector('[data-action="import-bhl-selected"]'); if (button) button.disabled = !store.state.bhlSelectedPages.size;
    const help = dialogRoot.querySelector('.dialog-foot .help-text'); if (help) help.textContent = `${store.state.bhlSelectedPages.size} page${store.state.bhlSelectedPages.size === 1 ? '' : 's'} selected`;
  } else if (field === 'ocr-scope') ui.ocrScope = event.target.value;
  else if (field?.startsWith('export-')) {
    const map = { 'export-provenance': 'includeProvenance', 'export-page-labels': 'includePageLabels', 'export-page-breaks': 'includePageBreaks', 'export-running': 'includeRunningText' };
    if (map[field]) { store.state.project.settings[map[field]] = event.target.checked; store.markDirty(); }
  }
}

function collectOcrDialogSettings() {
  const settings = store.state.project.settings;
  const selected = [...dialogRoot.querySelectorAll('[data-field="ocr-engine"]:checked')].map((input) => input.value);
  settings.ocrEngines = selected.length ? selected : ['browser'];
  settings.ocrEngine = settings.ocrEngines[0];
  settings.ocrApplyMode = dialogRoot.querySelector('[data-field="ocr-apply-mode"]:checked')?.value || 'compare';
  settings.languages = [...dialogRoot.querySelectorAll('[data-field="ocr-language"]:checked')].map((input) => input.value);
  settings.pageSegmentationMode = dialogRoot.querySelector('[data-field="ocr-psm"]')?.value || '3';
  settings.ocrCalibration = {};
  for (const scaleField of dialogRoot.querySelectorAll('[data-field="ocr-calibration-scale"]')) {
    const engine = scaleField.dataset.engine;
    const offsetField = dialogRoot.querySelector(`[data-field="ocr-calibration-offset"][data-engine="${CSS.escape(engine)}"]`);
    if (!engine) continue;
    settings.ocrCalibration[engine] = {
      scale: clamp(Number(scaleField.value) || 1, .1, 3),
      offset: clamp(Number(offsetField?.value) || 0, -100, 100),
      minimum: 0,
      maximum: 100
    };
  }
  settings.preprocessing.grayscale = Boolean(dialogRoot.querySelector('[data-field="prep-grayscale"]')?.checked);
  settings.preprocessing.thresholdEnabled = Boolean(dialogRoot.querySelector('[data-field="prep-threshold"]')?.checked);
  settings.preprocessing.invert = Boolean(dialogRoot.querySelector('[data-field="prep-invert"]')?.checked);
  settings.preprocessing.rotation = Number(dialogRoot.querySelector('[data-field="prep-rotation"]')?.value) || 0;
  settings.preprocessing.contrast = clamp(Number(dialogRoot.querySelector('[data-field="prep-contrast-number"]')?.value) || 1.15, .25, 2);
  settings.preprocessing.brightness = Number(dialogRoot.querySelector('[data-field="prep-brightness-number"]')?.value) || 1;
  store.markDirty();
}

function beginDraw(event) {
  if (!store.state.drawMode || event.button !== 0 || !workAllowed()) return;
  if (event.target.closest('.region-box')) return;
  const sheet = event.target.closest('[data-page-sheet]');
  const page = currentPage();
  if (!sheet || !page) return;
  event.preventDefault();
  const rect = sheet.getBoundingClientRect();
  const x = clamp(event.clientX - rect.left, 0, rect.width);
  const y = clamp(event.clientY - rect.top, 0, rect.height);
  const marker = document.createElement('div');
  marker.className = 'draw-rect';
  marker.style.left = `${x}px`; marker.style.top = `${y}px`; marker.style.width = '0'; marker.style.height = '0';
  sheet.append(marker);
  sheet.setPointerCapture?.(event.pointerId);
  ui.drawing = { sheet, rect, startX: x, startY: y, x, y, marker, pointerId: event.pointerId };
}

function updateDraw(event) {
  const drawing = ui.drawing;
  if (!drawing || event.pointerId !== drawing.pointerId) return;
  const x = clamp(event.clientX - drawing.rect.left, 0, drawing.rect.width);
  const y = clamp(event.clientY - drawing.rect.top, 0, drawing.rect.height);
  drawing.x = x; drawing.y = y;
  drawing.marker.style.left = `${Math.min(drawing.startX, x)}px`;
  drawing.marker.style.top = `${Math.min(drawing.startY, y)}px`;
  drawing.marker.style.width = `${Math.abs(x - drawing.startX)}px`;
  drawing.marker.style.height = `${Math.abs(y - drawing.startY)}px`;
}

function finishDraw(event) {
  const drawing = ui.drawing;
  if (!drawing || event.pointerId !== drawing.pointerId) return;
  ui.drawing = null;
  drawing.marker.remove();
  const pixelWidth = Math.abs(drawing.x - drawing.startX);
  const pixelHeight = Math.abs(drawing.y - drawing.startY);
  if (pixelWidth < 8 || pixelHeight < 8) return;
  const page = currentPage();
  if (!page) return;
  const image = selectedImage(page);
  const scaleX = image.width / drawing.rect.width;
  const scaleY = image.height / drawing.rect.height;
  const region = createRegion({
    order: page.regions.length + 1,
    type: 'unknown', text: '', rawText: '', confidence: null, source: 'manual', geometryProvenance: 'manual',
    bbox: processedBboxToSource({ x: Math.min(drawing.startX, drawing.x) * scaleX, y: Math.min(drawing.startY, drawing.y) * scaleY, w: pixelWidth * scaleX, h: pixelHeight * scaleY }, page.image.width, page.image.height, store.state.showProcessed && page.image.processedDataUrl ? page.image.processedRotation : 0)
  });
  store.recordPageHistory(page.id);
  page.regions.push(region);
  store.state.selectedRegionId = region.id;
  store.state.rightTab = 'inspector';
  store.markDirty();
  renderApp({ preserveScroll: true });
}

function handlePaste(event) {
  if (store.state.saveError || store.state.transitioning || store.state.busy) return;
  if (event.target.matches('input, textarea, [contenteditable="true"]')) return;
  const item = [...(event.clipboardData?.items || [])].find((candidate) => candidate.type.startsWith('image/'));
  if (!item) return;
  const blob = item.getAsFile();
  if (!blob) return;
  event.preventDefault();
  imagePageFromBlob(blob, `Pasted capture ${new Date().toLocaleString()}`, { kind: 'clipboard' })
    .then((page) => appendPages([page]))
    .catch((error) => showToast(error.message, 'error'));
}

function handleDragEnter(event) {
  if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
  event.preventDefault();
  ui.dragActive = true;
  if (store.state.dialog === 'import' && ui.importTab === 'files') renderDialogLayer();
}
function handleDragLeave(event) {
  if (event.relatedTarget) return;
  ui.dragActive = false;
  if (store.state.dialog === 'import' && ui.importTab === 'files') renderDialogLayer();
}
function handleDrop(event) {
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  ui.dragActive = false;
  void handleFiles(event.dataTransfer.files).catch((error) => showToast(error.message, 'error'));
}

async function handleKeyboard(event) {
  const editing = event.target.matches('input, textarea, select, [contenteditable="true"]');
  const modifier = event.ctrlKey || event.metaKey;
  if (event.key === 'Escape') {
    if (store.state.dialog) closeDialogs();
    else if (store.state.drawMode) { store.state.drawMode = false; renderApp({ preserveScroll: true }); }
    else if (ui.pagesOpen || ui.editorOpen) { ui.pagesOpen = false; ui.editorOpen = false; renderApp({ preserveScroll: true }); }
    return;
  }
  if ((store.state.saveError || store.state.transitioning || store.state.busy) && !editing && ['z', 'y', 'delete', 'backspace'].includes(event.key.toLowerCase())) { event.preventDefault(); return; }
  if (modifier && !editing && event.key.toLowerCase() === 'z') { event.preventDefault(); await applyHistory(event.shiftKey ? 'redo' : 'undo'); renderApp({ preserveScroll: true }); }
  else if (modifier && !editing && event.key.toLowerCase() === 'y') { event.preventDefault(); await applyHistory('redo'); renderApp({ preserveScroll: true }); }
  else if (modifier && event.key.toLowerCase() === 'o') { event.preventDefault(); openDialog('import'); }
  else if (modifier && event.key.toLowerCase() === 'e') { event.preventDefault(); openDialog('export'); }
  else if (modifier && event.key === 'Enter' && currentPage()) { event.preventDefault(); openDialog('ocr'); }
  else if (!editing && event.altKey && event.key === 'PageUp') { event.preventDefault(); await navigateReview(-1); }
  else if (!editing && event.altKey && event.key === 'PageDown') { event.preventDefault(); await navigateReview(1); }
  else if (!editing && (event.key === 'Delete' || event.key === 'Backspace') && currentRegion()) { event.preventDefault(); deleteRegion(); }
  else if (event.key === 'Enter' && event.target.matches('[data-action="select-page"]')) { await selectPage(event.target.dataset.pageId); }
}

function handleBusyClick(event) {
  if (ui.ingestionControl) {
    if (event.target.closest('[data-action="pause-ingestion"]')) ui.ingestionControl.pause = true;
    if (event.target.closest('[data-action="cancel-batch"]')) ui.ingestionControl.cancel = true;
    updateBusy('Finishing the current durable page before stopping…', store.state.busy?.progress || 0);
    return;
  }
  if (!event.target.closest('[data-action="cancel-batch"]')) return;
  if (!ui.batchAbortController || ui.batchAbortController.signal.aborted) return;
  ui.batchAbortController.abort();
  updateBusy('Cancellation requested. Folio will keep completed items and stop before the next item.', store.state.busy?.progress || 0);
}

function bindEvents() {
  root.addEventListener('click', (event) => void handleRootClick(event).catch((error) => showToast(error.message, 'error')));
  root.addEventListener('input', handleRootInput);
  root.addEventListener('change', handleRootChange);
  root.addEventListener('focusin', handleRootFocusIn);
  root.addEventListener('pointerdown', beginDraw);
  root.addEventListener('pointermove', updateDraw);
  root.addEventListener('pointerup', finishDraw);
  root.addEventListener('pointercancel', finishDraw);
  dialogRoot.addEventListener('click', (event) => void handleDialogClick(event).catch((error) => showToast(error.message, 'error')));
  dialogRoot.addEventListener('input', handleDialogInput);
  dialogRoot.addEventListener('change', handleDialogChange);
  dialogRoot.addEventListener('change', (event) => {
    if (event.target.matches('[data-file-input]')) void handleFiles(event.target.files).catch((error) => showToast(error.message, 'error'));
  });
  toastRoot.addEventListener('click', (event) => {
    if (event.target.closest('[data-action="dismiss-toast"]')) { store.state.toast = null; renderToast(); }
  });
  document.addEventListener('keydown', (event) => void handleKeyboard(event).catch((error) => showToast(error.message, 'error')));
  document.addEventListener('click', handleBusyClick);
  document.addEventListener('paste', handlePaste);
  document.addEventListener('dragenter', handleDragEnter);
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('dragleave', handleDragLeave);
  document.addEventListener('drop', handleDrop);
  window.addEventListener('beforeunload', (event) => { if (store.state.dirty) { event.preventDefault(); event.returnValue = ''; } });
  window.addEventListener('resize', () => { if (store.state.fitMode !== 'manual') applyFitMode(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && store.state.dirty && !store.state.saveError) store.saveNow().catch(() => {}); });
}

function refreshSaveIndicator() {
  const status = root.querySelector('.project-status');
  if (status) status.innerHTML = `<span class="status-dot ${store.state.dirty ? 'dirty' : ''}"></span>${store.state.saveError ? 'Save failed' : store.state.dirty ? 'Saving changes…' : 'Saved locally'}`;
  const slot = root.querySelector('[data-recovery-slot]');
  const html = renderRecovery();
  if (slot && slot.innerHTML !== html) slot.innerHTML = html;
  refreshWorkControls();
}

async function initialize() {
  let project;
  let persisted = false;
  try {
    const currentId = getCurrentProjectId();
    activeBackend = getCurrentBackend();
    if (currentId && activeBackend === 'filesystem') {
      const bundle = await filesystemBundle(currentId);
      filesystemSession = bundle.session;
      project = bundle.project;
      persisted = true;
    }
    const loaded = !filesystemSession && currentId && activeBackend === 'indexeddb' ? await loadProject(currentId) : null;
    if (!filesystemSession) { project = loaded ? normalizeProject(loaded) : createProject('Untitled transcription'); persisted = Boolean(loaded); }
  } catch (error) {
    console.warn('Unable to load the current local project.');
    ui.startupRecoveryId = getCurrentBackend() === 'filesystem' ? getCurrentProjectId() : null;
    filesystemSession = null; activeBackend = 'indexeddb';
    project = createProject('Untitled transcription');
  }
  store = createWorkspaceStore(project, { persisted, persistProject: persistActive, onDirty: () => filesystemSession?.markDirty(), preserveEvidence: () => Boolean(filesystemSession), historyBytes: 32 * 1024 * 1024 });
  store.subscribe((_state, reason) => {
    if (reason === 'save') settleBatchDurability(store.state.lastBatchSummary, store.isDurable);
    if (['save', 'dirty', 'save-error', 'transition'].includes(reason)) refreshSaveIndicator();
    if (reason === 'toast') renderToast();
  });
  bindEvents();
  renderApp();
  try {
    await store.saveNow();
    if (!ui.startupRecoveryId) { setCurrentProjectId(project.id); setCurrentBackend(activeBackend); }
    store.state.lastSavedAt = nowIso();
    refreshSaveIndicator();
  } catch { refreshSaveIndicator(); }
  try {
    store.state.serverStatus = await fetchJson('/api/status');
  } catch (error) {
    store.state.serverStatus = { nativeTesseract: { available: false, error: error.message } };
  }
  if (filesystemSession) ui.jobs = await jobSummaries(project.id);
  if (ui.startupRecoveryId) showToast('The filesystem project needs recovery. Open Projects, then Jobs and recovery.', 'warning', 12000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

initialize().catch((error) => {
  console.error(error);
  root.innerHTML = `<div class="stage-empty"><h2>Folio could not start</h2><p>${escapeHtml(error.message)}</p></div>`;
});

// Read-only counters for reproducible volume acceptance; no canonical data or paths.
export function workspaceDiagnostics() {
  return { backend: activeBackend, selectedPageId: store?.state.selectedPageId,
    dirty: store?.state.dirty, historyEntries: (store?.state.undoStack.length || 0) + (store?.state.redoStack.length || 0),
    ...(filesystemSession?.metrics() || { fullPages: store?.state.project.pages.length || 0 }) };
}
