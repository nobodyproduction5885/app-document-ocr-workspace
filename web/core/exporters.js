import { escapeHtml, escapeMarkdown, slugify } from './utils.js';

function activeRegions(page, options = {}) {
  return page.regions.filter((region) => options.includeIgnored || !region.ignored).toSorted((a, b) => a.order - b.order);
}

function safeMarkdownText(value) {
  return escapeHtml(String(value ?? ''));
}

function adaptiveCodeFence(value) {
  const runs = String(value).match(/`+/g) || [];
  return '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
}

function markdownForRegion(region, options) {
  const rawText = String(region.text ?? '').trim();
  if (region.type === 'table') {
    if (!rawText) return '';
    const fence = adaptiveCodeFence(rawText);
    return `${fence}text\n${safeMarkdownText(rawText)}\n${fence}`;
  }
  const text = safeMarkdownText(options.preserveLineBreaks ? rawText.replace(/\n/g, '  \n') : rawText.replace(/\s*\n\s*/g, ' '));
  if (!text) return '';
  switch (region.type) {
    case 'title': return `# ${text}`;
    case 'heading-1': return `## ${text}`;
    case 'heading-2': return `### ${text}`;
    case 'heading-3': return `#### ${text}`;
    case 'list-item': return `- ${text.replace(/^\s*(?:[-–—•*]|\d+[.)])\s*/, '')}`;
    case 'blockquote': return text.split('\n').map((line) => `> ${line}`).join('\n');
    case 'caption': return `*${text.replaceAll('*', '\\*')}*`;
    case 'footnote': return `*Note: ${text.replaceAll('*', '\\*')}*`;
    case 'header':
    case 'footer':
    case 'page-number': return options.includeRunningText ? `<!-- ${region.type}: ${text.replaceAll('--', '—')} -->` : '';
    default: return text;
  }
}

export function exportMarkdown(project, options = {}) {
  const settings = { ...project.settings, ...options };
  const chunks = [];
  if (settings.includeProvenance) {
    chunks.push('---');
    chunks.push(`title: "${String(project.title).replaceAll('"', '\\"')}"`);
    if (project.metadata?.author) chunks.push(`author: "${String(project.metadata.author).replaceAll('"', '\\"')}"`);
    if (project.metadata?.publicationYear) chunks.push(`year: "${String(project.metadata.publicationYear).replaceAll('"', '\\"')}"`);
    chunks.push(`generated: "${new Date().toISOString()}"`);
    chunks.push('generator: "Folio OCR Workspace"');
    chunks.push('---', '');
  }
  project.pages.forEach((page, pageIndex) => {
    if (settings.includePageBreaks && pageIndex > 0) chunks.push('\n---\n');
    if (settings.includePageLabels) chunks.push(`<!-- ${escapeMarkdown(page.label).replaceAll('--', '—')} -->`, '');
    for (const region of activeRegions(page, settings)) {
      const rendered = markdownForRegion(region, settings);
      if (rendered) chunks.push(rendered, '');
      if (settings.includeConfidence && Number.isFinite(region.confidence)) {
        chunks.push(`<!-- confidence: ${region.confidence.toFixed(1)}%; source: ${region.source} -->`, '');
      }
    }
  });
  return chunks.join('\n').replace(/\n{4,}/g, '\n\n\n').trim() + '\n';
}

export function exportPlainText(project, options = {}) {
  const settings = { ...project.settings, ...options };
  const chunks = [];
  project.pages.forEach((page, pageIndex) => {
    if (settings.includePageLabels) chunks.push(`[${page.label}]`);
    for (const region of activeRegions(page, settings)) {
      if (!settings.includeRunningText && ['header', 'footer', 'page-number'].includes(region.type)) continue;
      const text = settings.preserveLineBreaks ? region.text.trim() : region.text.trim().replace(/\s*\n\s*/g, ' ');
      if (text) chunks.push(text);
    }
    if (settings.includePageBreaks && pageIndex < project.pages.length - 1) chunks.push('\f');
  });
  return chunks.join('\n\n').trim() + '\n';
}

function htmlForRegion(region, options) {
  const text = escapeHtml(region.text.trim()).replace(/\n/g, options.preserveLineBreaks ? '<br>' : ' ');
  if (!text) return '';
  const attrs = ` data-region-id="${escapeHtml(region.id)}" data-source="${escapeHtml(region.source)}"`;
  switch (region.type) {
    case 'title': return `<h1${attrs}>${text}</h1>`;
    case 'heading-1': return `<h2${attrs}>${text}</h2>`;
    case 'heading-2': return `<h3${attrs}>${text}</h3>`;
    case 'heading-3': return `<h4${attrs}>${text}</h4>`;
    case 'list-item': return `<li${attrs}>${text.replace(/^\s*(?:[-–—•*]|\d+[.)])\s*/, '')}</li>`;
    case 'blockquote': return `<blockquote${attrs}>${text}</blockquote>`;
    case 'caption': return `<figcaption${attrs}>${text}</figcaption>`;
    case 'footnote': return `<aside class="footnote"${attrs}>${text}</aside>`;
    case 'table': return `<pre class="table-text"${attrs}>${text}</pre>`;
    case 'header': return options.includeRunningText ? `<header${attrs}>${text}</header>` : '';
    case 'footer': return options.includeRunningText ? `<footer${attrs}>${text}</footer>` : '';
    case 'page-number': return options.includeRunningText ? `<div class="page-number"${attrs}>${text}</div>` : '';
    default: return `<p${attrs}>${text}</p>`;
  }
}

export function exportHtml(project, options = {}) {
  const settings = { ...project.settings, ...options };
  const pages = project.pages.map((page, index) => {
    const chunks = [];
    let listItems = [];
    const flushList = () => {
      if (listItems.length) chunks.push(`<ul>\n${listItems.join('\n')}\n</ul>`);
      listItems = [];
    };
    for (const region of activeRegions(page, settings)) {
      const rendered = htmlForRegion(region, settings);
      if (!rendered) continue;
      if (region.type === 'list-item') listItems.push(rendered);
      else { flushList(); chunks.push(rendered); }
    }
    flushList();
    const label = settings.includePageLabels ? `<h2 class="page-label">${escapeHtml(page.label || `Page ${index + 1}`)}</h2>\n` : '';
    return `<section class="transcribed-page" data-page-id="${escapeHtml(page.id)}">
${label}${chunks.join('\n')}
</section>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(project.title)}</title><style>
body{max-width:52rem;margin:3rem auto;padding:0 1.25rem;font:18px/1.65 Georgia,serif;color:#1f2328;background:#fff}h1,h2,h3,h4{line-height:1.2}.transcribed-page{margin:0 0 4rem}.page-label{font:600 12px/1.2 system-ui;color:#667085;text-transform:uppercase;letter-spacing:.12em;border-bottom:1px solid #ddd;padding-bottom:.6rem}.footnote,figcaption{font-size:.86em;color:#4b5563}.table-text{white-space:pre-wrap;background:#f6f8fa;padding:1rem}.page-number{text-align:center;color:#667085}blockquote{border-left:3px solid #bbb;margin-left:0;padding-left:1rem;color:#4b5563}
</style></head><body><main><h1>${escapeHtml(project.title)}</h1>${pages}</main></body></html>`;
}

export function exportJson(project) { return JSON.stringify(project, null, 2) + '\n'; }
export function defaultExportBase(project) { return slugify(project.title, 'transcription'); }
