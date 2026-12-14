import { SURFACES, type Surface } from "./leaks.js";

/** Splits a comma- or newline-separated list, dropping blanks. */
export function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseBoolean(value: string | undefined, name: string, fallback = false): boolean {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return fallback;
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  throw new Error(`${name} must be true or false, got "${value}"`);
}

export function parseCount(value: string | undefined, name: string, min = 0): number | undefined {
  const text = (value ?? "").trim();
  if (!text) return;
  const number = Number(text);
  if (!Number.isInteger(number) || number < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${value}"`);
  return number;
}

export function parseSurfaces(value: string | undefined): Surface[] {
  const lookup = new Map(SURFACES.map((surface) => [surface.toLowerCase(), surface]));
  return splitList(value).map((item) => {
    const surface = lookup.get(item.toLowerCase());
    if (!surface) throw new Error(`Unknown surface "${item}". Use one of: ${SURFACES.join(", ")}`);
    return surface;
  });
}
