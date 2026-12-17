/**
 * Dynamic Cover Theme accent extractor.
 * Samples a tiny 24x24 downscaled canvas from a cover image to extract a vivid accent hex
 * for `--detail-accent`, safely falling back to `null` if the image is cross-origin tainted.
 */

function toHex(n) {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

export function pickAccentColorFromRgba(rgbaBytes) {
  if (!rgbaBytes || rgbaBytes.length < 4) return null;
  const buckets = new Map();

  for (let i = 0; i + 3 < rgbaBytes.length; i += 4) {
    const a = rgbaBytes[i + 3];
    if (a < 180) continue;
    const r = rgbaBytes[i];
    const g = rgbaBytes[i + 1];
    const b = rgbaBytes[i + 2];
    const { s, l } = rgbToHsl(r, g, b);
    // Skip near-black, near-white, and dull grays so accents remain legible and vibrant
    if (l < 0.2 || l > 0.82 || s < 0.22) continue;

    const qr = Math.floor(r / 32);
    const qg = Math.floor(g / 32);
    const qb = Math.floor(b / 32);
    const key = `${qr}:${qg}:${qb}`;
    const weight = 1 + s * 2.5 - Math.abs(l - 0.55);
    const prev = buckets.get(key) || { score: 0, rSum: 0, gSum: 0, bSum: 0, count: 0 };
    prev.score += weight;
    prev.rSum += r;
    prev.gSum += g;
    prev.bSum += b;
    prev.count += 1;
    buckets.set(key, prev);
  }

  let best = null;
  for (const b of buckets.values()) {
    if (!best || b.score > best.score) best = b;
  }
  if (!best || best.count === 0) return null;

  const avgR = best.rSum / best.count;
  const avgG = best.gSum / best.count;
  const avgB = best.bSum / best.count;
  return `#${toHex(avgR)}${toHex(avgG)}${toHex(avgB)}`;
}

export function extractCoverAccentColor(imgEl) {
  if (typeof document === "undefined" || !imgEl || !imgEl.complete || !imgEl.naturalWidth) {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 24;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(imgEl, 0, 0, 24, 24);
    const data = ctx.getImageData(0, 0, 24, 24).data;
    return pickAccentColorFromRgba(data);
  } catch {
    // Cross-origin cover without CORS headers: fail silently and keep default theme accent
    return null;
  }
}
