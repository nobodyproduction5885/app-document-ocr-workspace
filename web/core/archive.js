import { exportHtml, exportMarkdown, exportPlainText, defaultExportBase } from './exporters.js';
import { downloadBlob } from './utils.js';

async function apiError(response, fallback) {
  try {
    const payload = await response.json();
    return payload?.error || fallback;
  } catch {
    return fallback;
  }
}

export async function exportProjectZip(project, options = {}) {
  const base = defaultExportBase(project);
  const response = await fetch('/api/project/archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      project,
      baseName: base,
      markdown: exportMarkdown(project, options),
      text: exportPlainText(project, options),
      html: exportHtml(project, options)
    })
  });
  if (!response.ok) throw new Error(await apiError(response, `Project ZIP creation failed with HTTP ${response.status}.`));
  downloadBlob(await response.blob(), `${base}-project.zip`);
}

export async function importProjectZipFile(file) {
  const response = await fetch('/api/project/unpack', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file
  });
  if (!response.ok) throw new Error(await apiError(response, `Project ZIP import failed with HTTP ${response.status}.`));
  const payload = await response.json();
  if (!payload?.project || typeof payload.project !== 'object') throw new Error('The ZIP response did not contain a Folio project.');
  return payload.project;
}
