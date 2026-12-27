const PAGE_PATTERNS = [
  /biodiversitylibrary\.org\/(?:page|pageimage|pagethumb|pagetext)\/(\d+)/i,
  /(?:^|[?&])pageid=(\d+)/i,
  /^\s*(\d+)\s*$/
];
const ITEM_PATTERNS = [
  /biodiversitylibrary\.org\/(?:item|itemtext|itempdf|itemimages)\/(\d+)/i,
  /(?:^|[?&])(?:itemid|id)=(\d+)/i
];

export function parseBhlReference(value) {
  const input = String(value ?? '').trim();
  for (const pattern of ITEM_PATTERNS) {
    const match = input.match(pattern);
    if (match) return { kind: 'item', id: match[1] };
  }
  for (const pattern of PAGE_PATTERNS) {
    const match = input.match(pattern);
    if (match) return { kind: 'page', id: match[1] };
  }
  return null;
}

export function bhlPageUrl(pageId) { return `https://www.biodiversitylibrary.org/page/${pageId}`; }
export function bhlImageUrl(pageId) { return `/api/bhl/page/${encodeURIComponent(pageId)}/image`; }

export function extractBhlResult(payload) {
  if (!payload || String(payload.Status).toLowerCase() !== 'ok') {
    throw new Error(payload?.ErrorMessage || 'BHL returned an unsuccessful response.');
  }
  return Array.isArray(payload.Result) ? payload.Result[0] : payload.Result;
}

export function bhlPageLabel(page = {}, fallbackId = '') {
  const number = page.PageNumber || page.PagePrefix || page.PageTypeName || page.PageType || '';
  return number ? `Page ${number}` : `BHL page ${page.PageID || page.id || fallbackId}`;
}
