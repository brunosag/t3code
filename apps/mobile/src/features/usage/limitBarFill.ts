/**
 * The lightness a colorless fill gets (colored fills sit below it), how much warm colors are dimmed
 * and how much chroma is added. Dark matches web's `LIMIT_BAR_TONE`; light is brighter and more
 * saturated than web's on the phone.
 */
const LIMIT_BAR_TONE = {
  light: { lightness: 0.72, warmDim: 0.6, chroma: 1.15 },
  dark: { lightness: 0.8, warmDim: 1, chroma: 1 },
} as const;

const toLinear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const fromLinear = (channel: number) =>
  channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;

function hexToOklch(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((channel) =>
    toLinear(channel / 255),
  ) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    c: Math.hypot(a, bb),
    h: Math.atan2(bb, a),
  };
}

function oklchToHex(lightness: number, chroma: number, hue: number) {
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return `#${[
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, fromLinear(channel))) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function fillLch(color: string, scheme: "light" | "dark") {
  const { c, h } = hexToOklch(color);
  const tone = LIMIT_BAR_TONE[scheme];
  const lightness =
    tone.lightness - tone.warmDim * c * (0.2 + 0.6 * Math.cos(h - (355 * Math.PI) / 180));
  return { l: lightness, c: c * tone.chroma, h };
}

/**
 * A provider's `#rrggbb` color at the shared bar brightness, keeping its hue, as web's
 * `limitBarFill` does in CSS. Saturated colors look brighter than a gray of equal lightness,
 * warm ones most, so they get less of it.
 */
export function limitBarFill(color: string, scheme: "light" | "dark") {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
  const { l, c, h } = fillLch(color, scheme);
  return oklchToHex(l, c, h);
}

/**
 * The fill and the brighter shade for what's to spare, as web's `paceBarColors`; the faded shade
 * for what was spent early is the fill over the screen at low opacity. `lighter` lifts fills that
 * read dim at the shared brightness.
 */
export function paceBarColors(color: string, scheme: "light" | "dark", lighter = false) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return { fill: color, base: color, spare: color };
  const { l, c, h } = fillLch(color, scheme);
  return {
    fill: oklchToHex(l, c, h),
    // Light mode keeps the shared fill: darkening it browns warm colors, lifting it fades them.
    base: oklchToHex(scheme === "dark" ? l + (lighter ? 0.05 : -0.07) : l, c, h),
    spare: oklchToHex(l + (scheme === "dark" ? 0.06 : -0.05), c * 1.25, h),
  };
}
