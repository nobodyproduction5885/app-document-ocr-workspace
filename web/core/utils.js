export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function uid(prefix = 'id') {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${random}`;
}

export function nowIso() { return new Date().toISOString(); }

export function escapeHtml(value = '') {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function escapeMarkdown(value = '') {
  return String(value).replace(/([\\`*_{}\[\]<>#+.!|~-])/g, '\\$1');
}

export function slugify(value, fallback = 'document') {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || fallback;
}

export function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    for (const key of [...url.searchParams.keys()]) {
      if (/(?:api[_-]?key|token|secret|password)/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

export function debounce(fn, wait = 350) {
  let timeout;
  return (...args) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn(...args), wait);
  };
}

export function average(values) {
  const finite = values.filter(Number.isFinite);
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : 0;
}

export function median(values) {
  const finite = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (!finite.length) return 0;
  const middle = Math.floor(finite.length / 2);
  return finite.length % 2 ? finite[middle] : (finite[middle - 1] + finite[middle]) / 2;
}

export function unionBbox(boxes) {
  const valid = boxes.filter((box) => box && Number.isFinite(box.x) && Number.isFinite(box.y));
  if (!valid.length) return { x: 0, y: 0, w: 0, h: 0 };
  const left = Math.min(...valid.map((box) => box.x));
  const top = Math.min(...valid.map((box) => box.y));
  const right = Math.max(...valid.map((box) => box.x + Math.max(0, box.w || 0)));
  const bottom = Math.max(...valid.map((box) => box.y + Math.max(0, box.h || 0)));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

export function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function downloadText(text, fileName, mime = 'text/plain;charset=utf-8') {
  downloadBlob(new Blob([text], { type: mime }), fileName);
}

export function dataUrlToBlob(dataUrl) {
  const [header, payload = ''] = String(dataUrl).split(',', 2);
  const mime = header.match(/^data:([^;]+)/)?.[1] ?? 'application/octet-stream';
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read file.'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}

export function copyText(text) {
  return navigator.clipboard.writeText(text);
}

export function parseJsonSafely(value, fallback = null) {
  try { return JSON.parse(value); } catch { return fallback; }
}

export function formatPercent(value) { return `${Math.round(Number(value) || 0)}%`; }

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

export function waitForImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('The image could not be decoded.'));
    image.src = dataUrl;
  });
}

export function imageFile(file) {
  return /^image\/(?:png|jpeg|webp|bmp|tiff?)$/i.test(file?.type || '') || /\.(?:png|jpe?g|webp|bmp|tiff?)$/i.test(file?.name || '');
}
