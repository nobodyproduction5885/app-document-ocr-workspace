export function buildLocalSettings(current, { theme, rememberBhlKey, bhlApiKey } = {}) {
  const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  if (typeof theme === 'string' && theme) next.theme = theme;
  const apiKey = typeof bhlApiKey === 'string' ? bhlApiKey.trim() : '';
  if (rememberBhlKey && apiKey) next.bhlApiKey = apiKey;
  else delete next.bhlApiKey;
  return next;
}
