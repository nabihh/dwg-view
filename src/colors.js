// AutoCAD Color Index (ACI) to RGB.
const FIXED = { 1: [255, 0, 0], 2: [255, 255, 0], 3: [0, 255, 0], 4: [0, 255, 255], 5: [0, 0, 255], 6: [255, 0, 255], 7: [255, 255, 255], 8: [128, 128, 128], 9: [192, 192, 192] };
const GRAYS = [51, 91, 132, 173, 214, 255];
const VALUES = [255, 165, 127, 76, 38];

export function aciRgb(i) {
  if (FIXED[i]) return FIXED[i];
  if (i >= 250 && i <= 255) return [GRAYS[i - 250], GRAYS[i - 250], GRAYS[i - 250]];
  if (!(i >= 10 && i < 250)) return [255, 255, 255];
  const hue = Math.floor((i - 10) / 10) * 15; // 24 hues
  const value = VALUES[Math.floor((i % 10) / 2)];
  const low = i % 2 ? value / 2 : 0; // odd indices are the half-saturated tints
  const channel = (n) => {
    const k = (n + hue / 60) % 6;
    return Math.round(value - (value - low) * Math.max(0, Math.min(k, 4 - k, 1)));
  };
  return [channel(5), channel(3), channel(1)];
}
