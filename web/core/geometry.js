import { normalizeQuarterTurn } from './preprocess.js';

// Stored boxes always use immutable source-image pixels. Canvas rotates
// clockwise about the center; rectangles transform by their outer edges.
export function sourceBboxToProcessed(box, width, height, rotation = 0) {
  const { x, y, w, h } = box;
  switch (normalizeQuarterTurn(rotation)) {
    case 90: return { x: height - y - h, y: x, w: h, h: w };
    case 180: return { x: width - x - w, y: height - y - h, w, h };
    case 270: return { x: y, y: width - x - w, w: h, h: w };
    default: return { x, y, w, h };
  }
}

export function processedBboxToSource(box, width, height, rotation = 0) {
  const { x, y, w, h } = box;
  switch (normalizeQuarterTurn(rotation)) {
    case 90: return { x: y, y: height - x - w, w: h, h: w };
    case 180: return { x: width - x - w, y: height - y - h, w, h };
    case 270: return { x: width - y - h, y: x, w: h, h: w };
    default: return { x, y, w, h };
  }
}

export function ocrResultInSourceCoordinates(result, page, rotation) {
  return { ...result, regions: (result.regions || []).map((region) => ({
    ...region, bbox: processedBboxToSource(region.bbox, page.image.width, page.image.height, rotation)
  })) };
}
