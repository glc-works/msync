/**
 * Pure reader UX preference helpers (color filter, night dim, margin crop, custom tap zones).
 * Stored strictly per profile so private vaults never leak settings.
 */

export const DEFAULT_READER_PREFS = {
  dimPercent: 0,
  tint: "none", // "none" | "sepia" | "warm" | "cool"
  autoCropMargins: false,
  tapZone: "default", // "default" | "l_shaped" | "kindle" | "edge" | "disabled"
  preloadNextChapter: true,
};

export function normalizeReaderPrefs(raw = {}) {
  const dim = Math.max(0, Math.min(75, Math.round(Number(raw?.dimPercent) || 0)));
  const validTints = new Set(["none", "sepia", "warm", "cool"]);
  const tint = validTints.has(raw?.tint) ? raw.tint : "none";
  const validZones = new Set(["default", "l_shaped", "kindle", "edge", "disabled"]);
  const tapZone = validZones.has(raw?.tapZone) ? raw.tapZone : "default";
  return {
    dimPercent: dim,
    tint,
    autoCropMargins: Boolean(raw?.autoCropMargins),
    tapZone,
    preloadNextChapter: raw?.preloadNextChapter !== false,
  };
}

/**
 * Resolves a normalized click/tap coordinate (`relX` and `relY` in `[0, 1]`) into a
 * `"next" | "prev" | "none"` navigation command according to the active tap-zone preset
 * and reading direction (`"ltr"` vs `"rtl"` / `"double"`).
 */
export function resolveTapAction({ tapZone = "default", mode = "rtl", relX = 0.5, relY = 0.5 }) {
  if (tapZone === "disabled") return "none";
  const isLtr = mode === "ltr";

  if (tapZone === "edge") {
    if (relX < 0.28) return isLtr ? "prev" : "next";
    if (relX > 0.72) return isLtr ? "next" : "prev";
    return "none";
  }

  if (tapZone === "kindle") {
    // Top third or left strip = prev; rest = next (regardless of manga RTL)
    if (relX < 0.25) return "prev";
    return "next";
  }

  if (tapZone === "l_shaped") {
    // Top band = prev, bottom band = next, middle left/right follows direction
    if (relY < 0.25) return "prev";
    if (relY > 0.75) return "next";
    if (relX < 0.35) return isLtr ? "prev" : "next";
    if (relX > 0.65) return isLtr ? "next" : "prev";
    return "none";
  }

  // "default": left/right halves follow reading direction
  const clickedLeft = relX < 0.5;
  return (isLtr ? !clickedLeft : clickedLeft) ? "next" : "prev";
}

export function computeReaderOverlayStyle(prefs) {
  const p = normalizeReaderPrefs(prefs);
  const alpha = p.dimPercent / 100;
  const tintMap = {
    none: alpha > 0 ? `rgba(0, 0, 0, ${alpha.toFixed(2)})` : "transparent",
    sepia: `rgba(112, 66, 20, ${Math.min(0.65, 0.16 + alpha * 0.65).toFixed(2)})`,
    warm: `rgba(255, 168, 76, ${Math.min(0.55, 0.12 + alpha * 0.55).toFixed(2)})`,
    cool: `rgba(30, 58, 110, ${Math.min(0.55, 0.12 + alpha * 0.55).toFixed(2)})`,
  };
  return {
    background: tintMap[p.tint] || "transparent",
    mixBlendMode: p.tint === "none" ? "normal" : "multiply",
    visible: p.dimPercent > 0 || p.tint !== "none",
  };
}
