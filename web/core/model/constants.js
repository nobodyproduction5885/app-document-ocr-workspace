export const SCHEMA_VERSION = 2;

export const REGION_TYPES = [
  ['title', 'Document title'],
  ['heading-1', 'Heading 1'],
  ['heading-2', 'Heading 2'],
  ['heading-3', 'Heading 3'],
  ['paragraph', 'Paragraph'],
  ['list-item', 'List item'],
  ['caption', 'Caption'],
  ['blockquote', 'Block quote'],
  ['table', 'Table / tabular text'],
  ['footnote', 'Footnote'],
  ['header', 'Running header'],
  ['footer', 'Running footer'],
  ['page-number', 'Page number'],
  ['unknown', 'Unknown']
];

export const DEFAULT_SETTINGS = Object.freeze({
  ocrEngine: 'browser',
  ocrEngines: ['browser'],
  ocrCalibration: {},
  ocrApplyMode: 'compare',
  languages: ['eng'],
  pageSegmentationMode: '3',
  confidenceThreshold: 72,
  preserveLineBreaks: false,
  includeProvenance: true,
  includePageBreaks: true,
  includePageLabels: true,
  includeRunningText: false,
  preprocessing: {
    grayscale: true,
    contrast: 1.15,
    brightness: 1,
    thresholdEnabled: false,
    threshold: 165,
    invert: false,
    rotation: 0
  }
});

export const REGION_TYPE_VALUES = new Set(REGION_TYPES.map(([value]) => value));
export const ALIGNMENTS = new Set(['left', 'center', 'right', 'justify']);
export const OCR_ENGINES = new Set(['browser', 'native', 'kraken']);
export const OCR_APPLY_MODES = new Set(['compare', 'replace']);
export const OCR_RUN_ORIGINS = new Set(['local', 'bhl', 'imported']);
export const ALTERNATIVE_STATUSES = new Set(['open', 'accepted', 'dismissed', 'superseded', 'invalidated']);
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
export const LANGUAGE_RE = /^[A-Za-z0-9_]+$/;
export const IMAGE_DATA_HEADER_RE = /^data:image\/(?:png|jpe?g|webp|bmp|tiff?|svg\+xml);base64$/i;
export const MAX_PAGES = 1000;
export const MAX_REGIONS_PER_PAGE = 100000;
export const MAX_OCR_RUNS_PER_PAGE = 30;
export const MAX_OCR_RUN_REGIONS = 100000;
export const MAX_ALTERNATIVES_PER_REGION = 100;
export const MAX_EVIDENCE_RUN_IDS = 30;
export const MAX_CANONICAL_REVISIONS_PER_PAGE = 20;

export const GEOMETRY_PROVENANCE = new Set(['ocr', 'manual', 'estimated', 'unknown']);
