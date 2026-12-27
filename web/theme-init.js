(() => {
  try {
    const saved = JSON.parse(localStorage.getItem('folio.localSettings') || '{}');
    document.documentElement.dataset.theme =
      saved.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  } catch {
    document.documentElement.dataset.theme = 'dark';
  }
})();
