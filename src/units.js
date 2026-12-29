// Drawing units (the $INSUNITS header value) and distance formatting.
export const UNITS = [
  { id: 'mm', label: 'mm', metres: 0.001, insunits: 4 },
  { id: 'cm', label: 'cm', metres: 0.01, insunits: 5 },
  { id: 'm', label: 'm', metres: 1, insunits: 6 },
  { id: 'in', label: 'inches', metres: 0.0254, insunits: 1 },
  { id: 'ft', label: 'feet', metres: 0.3048, insunits: 2 },
];

export const unitFromHeader = (code) => UNITS.find((u) => u.insunits === code)?.id ?? null;

const n = (v, d) => v.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 });

function feetInches(inches) {
  let sixteenths = Math.round(inches * 16);
  const feet = Math.floor(sixteenths / 192);
  sixteenths -= feet * 192;
  const whole = Math.floor(sixteenths / 16);
  let num = sixteenths - whole * 16, den = 16;
  while (num && num % 2 === 0) (num /= 2), (den /= 2);
  const inch = `${whole}${num ? ` ${num}/${den}` : ''}″`;
  return feet ? `${feet}′ ${inch}` : inch;
}

/** `value` is in drawing units; `unit` is one of the ids above, or null when unknown. */
export function formatLength(value, unit) {
  if (unit === 'mm') return value >= 1000 ? `${n(value / 1000, 3)} m` : `${n(value, 1)} mm`;
  if (unit === 'cm') return value >= 100 ? `${n(value / 100, 3)} m` : `${n(value, 1)} cm`;
  if (unit === 'm') return value < 1 ? `${n(value * 100, 1)} cm` : `${n(value, 3)} m`;
  if (unit === 'in') return feetInches(value);
  if (unit === 'ft') return feetInches(value * 12);
  return `${n(value, value < 10 ? 4 : 2)} units`;
}
