import { clamp, waitForImage } from './utils.js';

const MAX_CONTRAST = 2;

export function normalizeQuarterTurn(value) {
  return ((Math.round((Number(value) || 0) / 90) * 90) % 360 + 360) % 360;
}

export function adjustToneChannel(value, brightness = 1, contrast = 1) {
  const scaled = Number(value) * clamp(Number(brightness) || 1, 0.25, 3);
  const contrastValue = 255 * (clamp(Number(contrast) || 1, 0.25, MAX_CONTRAST) - 1);
  const factor = (259 * (contrastValue + 255)) / (255 * (259 - contrastValue) || 1);
  return clamp(factor * (scaled - 128) + 128, 0, 255);
}

export async function preprocessImage(dataUrl, settings = {}) {
  const image = await waitForImage(dataUrl);
  const rotation = normalizeQuarterTurn(settings.rotation);
  const swap = rotation === 90 || rotation === 270;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? image.naturalHeight : image.naturalWidth;
  canvas.height = swap ? image.naturalWidth : image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.save();
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((rotation * Math.PI) / 180);
  context.drawImage(image, -image.naturalWidth / 2, -image.naturalHeight / 2);
  context.restore();

  const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  const contrast = clamp(Number(settings.contrast) || 1, 0.25, MAX_CONTRAST);
  const brightness = clamp(Number(settings.brightness) || 1, 0.25, 3);
  const thresholdEnabled = Boolean(settings.thresholdEnabled);
  const threshold = clamp(Number(settings.threshold) || 165, 0, 255);

  for (let index = 0; index < data.length; index += 4) {
    let red = data[index];
    let green = data[index + 1];
    let blue = data[index + 2];
    if (settings.grayscale || thresholdEnabled) {
      const gray = red * 0.299 + green * 0.587 + blue * 0.114;
      red = green = blue = gray;
    }
    red = adjustToneChannel(red, brightness, contrast);
    green = adjustToneChannel(green, brightness, contrast);
    blue = adjustToneChannel(blue, brightness, contrast);
    if (thresholdEnabled) {
      const value = red >= threshold ? 255 : 0;
      red = green = blue = value;
    }
    if (settings.invert) { red = 255 - red; green = 255 - green; blue = 255 - blue; }
    data[index] = red; data[index + 1] = green; data[index + 2] = blue;
  }
  context.putImageData(imageData, 0, 0);
  return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height, rotation };
}
