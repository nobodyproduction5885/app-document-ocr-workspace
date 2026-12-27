const DB_NAME = 'folio-ocr-workspace';
const DB_VERSION = 1;
const PROJECTS = 'projects';
const CURRENT_KEY = 'folio.currentProjectId';
const SETTINGS_KEY = 'folio.localSettings';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PROJECTS)) {
        const store = db.createObjectStore(PROJECTS, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact(mode, callback) {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(PROJECTS, mode);
    const store = transaction.objectStore(PROJECTS);
    const result = await callback(store);
    await new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('Storage transaction aborted.'));
    });
    return result;
  } finally { db.close(); }
}

export async function saveProject(project) {
  await transact('readwrite', (store) => requestPromise(store.put(structuredClone(project))));
}
export async function loadProject(id) { return id ? transact('readonly', (store) => requestPromise(store.get(id))) : null; }
export async function listProjects() {
  const projects = await transact('readonly', (store) => requestPromise(store.getAll()));
  return projects.toSorted((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
export async function deleteProject(id) {
  await transact('readwrite', (store) => requestPromise(store.delete(id)));
  if (localStorage.getItem(CURRENT_KEY) === id) localStorage.removeItem(CURRENT_KEY);
}
export function getCurrentProjectId() { return localStorage.getItem(CURRENT_KEY); }
export function setCurrentProjectId(id) { if (id) localStorage.setItem(CURRENT_KEY, id); else localStorage.removeItem(CURRENT_KEY); }
export function loadLocalSettings() { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch { return {}; } }
export function saveLocalSettings(settings) { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

// Backend identity belongs to local UI metadata, never canonical project JSON.
export function getCurrentBackend() { return localStorage.getItem('folio.currentBackend') === 'filesystem' ? 'filesystem' : 'indexeddb'; }
export function setCurrentBackend(backend) { localStorage.setItem('folio.currentBackend', backend === 'filesystem' ? 'filesystem' : 'indexeddb'); }
