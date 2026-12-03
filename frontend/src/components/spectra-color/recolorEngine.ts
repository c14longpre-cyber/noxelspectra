// Moteur de recoloration (remplacer une couleur par une autre, code HEX).
// Sans DOM : utilisé par l'onglet Recolorer (aperçu) et par recolor.worker.ts (export pleine résolution).
// Espace de travail OKLab (Björn Ottosson). Trois méthodes :
//  - "shade" : garde ombres et reflets (clarté et saturation relatives du pixel conservées) ;
//  - "hue"   : teinte seulement (clarté et saturation du pixel inchangées, seule la teinte tourne) ;
//  - "flat"  : aplat exact (logos).

export type Methode = "shade" | "hue" | "flat";
export type Regle = { src: string; dst: string; tol: number; soft: number }; // tol, soft : 0–100
type RegleLab = { s: Float32Array; d: Float32Array; tol: number; soft: number };

const TOL_MAX = 0.3;  // tolérance 100 % = ΔE OKLab 0,30
const LW = 0.5;       // poids de la clarté en mode aplat

const DEC = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; DEC[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function enc(v: number) { if (v <= 0) return 0; if (v >= 1) return 255; return Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255); }

function lin2lab(r: number, g: number, b: number, out: Float32Array, o: number) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[o] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[o + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
}
function lab2rgb8(L: number, a: number, b: number, out: Uint8Array) {
  let l = L + 0.3963377774 * a + 0.2158037573 * b, m = L - 0.1055613458 * a - 0.0638541728 * b, s = L - 0.0894841775 * a - 1.291485548 * b;
  l = l * l * l; m = m * m * m; s = s * s * s;
  out[0] = enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  out[1] = enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  out[2] = enc(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
}

export function hexValide(h: string): string | null {
  let x = (h || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(x)) x = x.split("").map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/i.test(x) ? "#" + x.toLowerCase() : null;
}
const rgbHex = (r: number, g: number, b: number) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
function rgbLab(r: number, g: number, b: number) { const o = new Float32Array(3); lin2lab(DEC[r], DEC[g], DEC[b], o, 0); return o; }
function hexLab(h: string) { const x = hexValide(h)!; return rgbLab(parseInt(x.slice(1, 3), 16), parseInt(x.slice(3, 5), 16), parseInt(x.slice(5, 7), 16)); }

function preparer(regles: Regle[]): RegleLab[] {
  return regles.filter((r) => hexValide(r.src) && hexValide(r.dst))
    .map((r) => ({ s: hexLab(r.src), d: hexLab(r.dst), tol: (r.tol / 100) * TOL_MAX, soft: r.soft / 100 }));
}

// Distance perçue. En mode « ombres », l'assombrissement est neutralisé : une ombre ou un reflet
// garde à peu près la même teinte, avec une saturation proportionnelle à sa clarté.
function distance(L: number, a: number, b: number, r: RegleLab, m: Methode) {
  if (m !== "flat") {
    const k = L > 0.03 ? Math.min(4, r.s[0] / L) : 4;
    const dL = (L - r.s[0]) * 0.15, da = a * k - r.s[1], db = b * k - r.s[2];
    return Math.sqrt(dL * dL + da * da + db * db);
  }
  const dL = (L - r.s[0]) * LW, da = a - r.s[1], db = b - r.s[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}
const lisse = (t: number) => t * t * (3 - 2 * t);

function transformer(L: number, a: number, b: number, r: RegleLab, m: Methode, out: Uint8Array) {
  if (m === "flat") { lab2rgb8(r.d[0], r.d[1], r.d[2], out); return; }
  if (m === "hue") {
    const c = Math.hypot(a, b), h = Math.atan2(r.d[2], r.d[1]);
    lab2rgb8(L, c * Math.cos(h), c * Math.sin(h), out); return;
  }
  const nL = Math.min(1, Math.max(0, r.d[0] * (r.s[0] > 0.02 ? L / r.s[0] : 1)));
  const cs = Math.hypot(r.s[1], r.s[2]), cd = Math.hypot(r.d[1], r.d[2]);
  const k = cs > 0.01 ? Math.hypot(a, b) / cs : 1;
  if (cd < 0.01) lab2rgb8(nL, r.d[1], r.d[2], out);
  else lab2rgb8(nL, r.d[1] * k, r.d[2] * k, out);
}

/** OKLab de chaque pixel, calculé une fois pour l'aperçu. */
export function labDePixels(d: Uint8ClampedArray): Float32Array {
  const n = d.length / 4, lab = new Float32Array(n * 3);
  for (let p = 0; p < n; p++) lin2lab(DEC[d[p * 4]], DEC[d[p * 4 + 1]], DEC[d[p * 4 + 2]], lab, p * 3);
  return lab;
}

/** Recolore src (RGBA) dans dst. lab facultatif (sinon calculé à la volée). L'alpha n'est jamais modifié.
 *  masque (0–255 par pixel) : zones permises au pinceau ; poids (sortie, 0–255) : force appliquée à chaque pixel. */
export function recolorer(src: Uint8ClampedArray, dst: Uint8ClampedArray, regles: Regle[], m: Methode, lab?: Float32Array | null,
  masque?: Uint8Array | null, poids?: Uint8Array | null) {
  const rs = preparer(regles);
  const n = src.length / 4, tmp = new Float32Array(3), c = new Uint8Array(3);
  let changes = 0, visibles = 0;
  dst.set(src);
  if (poids) poids.fill(0);
  if (!rs.length) return { changes, visibles: n };
  for (let p = 0; p < n; p++) {
    const o = p * 4;
    if (src[o + 3] === 0) continue;
    visibles++;
    if (masque && masque[p] === 0) continue;
    let L: number, a: number, b: number;
    if (lab) { L = lab[p * 3]; a = lab[p * 3 + 1]; b = lab[p * 3 + 2]; }
    else { lin2lab(DEC[src[o]], DEC[src[o + 1]], DEC[src[o + 2]], tmp, 0); L = tmp[0]; a = tmp[1]; b = tmp[2]; }
    let w = 0, best: RegleLab | null = null;
    for (const r of rs) {
      const d = distance(L, a, b, r, m);
      let x = 0;
      if (d <= r.tol) x = 1;
      else if (r.soft > 0) { const bord = r.tol * (1 + r.soft * 1.5) + 0.005; if (d < bord) x = lisse(1 - (d - r.tol) / (bord - r.tol)); }
      if (x > w) { w = x; best = r; }
    }
    if (masque) w *= masque[p] / 255;
    if (!best || w <= 0.001) continue;
    if (poids) poids[p] = Math.round(w * 255);
    transformer(L, a, b, best, m, c);
    dst[o] = Math.round(src[o] + (c[0] - src[o]) * w);
    dst[o + 1] = Math.round(src[o + 1] + (c[1] - src[o + 1]) * w);
    dst[o + 2] = Math.round(src[o + 2] + (c[2] - src[o + 2]) * w);
    if (w > 0.5) changes++;
  }
  return { changes, visibles };
}

/** Couleurs dominantes (quantification 4 bits par canal, pixels opaques seulement). */
export function couleursDominantes(d: Uint8ClampedArray, k = 8): string[] {
  const bins = new Map<number, number>();
  for (let i = 0; i < d.length; i += 16) {
    if (d[i + 3] < 128) continue;
    const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    bins.set(key, (bins.get(key) || 0) + 1);
  }
  return [...bins.entries()].sort((x, y) => y[1] - x[1]).slice(0, k)
    .map(([key]) => rgbHex(((key >> 8) & 15) * 17, ((key >> 4) & 15) * 17, (key & 15) * 17));
}

// ── SVG : remplacement exact dans le texte (fill, stroke, stop-color, style) ──
const SVG_RE = /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b|rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+%?)\s*)?\)/g;
const vers255 = (v: string) => Math.min(255, +v);

export function couleursSvg(texte: string): string[] {
  const vues = new Map<string, number>();
  texte.replace(SVG_RE, (m, hex, r, g, b) => {
    const h = hex ? hexValide(hex)! : rgbHex(vers255(r), vers255(g), vers255(b));
    vues.set(h, (vues.get(h) || 0) + 1);
    return m;
  });
  return [...vues.entries()].sort((x, y) => y[1] - x[1]).map(([h]) => h);
}

export function recolorerSvg(texte: string, regles: Regle[], m: Methode) {
  const rs = preparer(regles), c = new Uint8Array(3);
  let changes = 0;
  const out = texte.replace(SVG_RE, (s, hex, r, g, b, alpha) => {
    const h = hex ? hexValide(hex)! : rgbHex(vers255(r), vers255(g), vers255(b));
    const lab = hexLab(h);
    let best: RegleLab | null = null, bd = Infinity;
    for (const ru of rs) {
      const d = distance(lab[0], lab[1], lab[2], ru, m);
      if (d <= ru.tol * (1 + ru.soft * 0.5) + 0.002 && d < bd) { bd = d; best = ru; }
    }
    if (!best) return s;
    changes++;
    transformer(lab[0], lab[1], lab[2], best, m, c);
    return alpha !== undefined && !hex ? `rgba(${c[0]},${c[1]},${c[2]},${alpha})` : rgbHex(c[0], c[1], c[2]);
  });
  return { out, changes };
}

/** Chroma OKLab d'une couleur HEX (0 = gris). */
export function chroma(hex: string): number { const l = hexLab(hex); return Math.hypot(l[1], l[2]); }

/** Écart perçu entre deux couleurs HEX (ΔE OKLab). */
export function ecart(x: string, y: string): number { const a = hexLab(x), b = hexLab(y); return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }

/** Codes HEX trouvés dans un texte collé (virgules, espaces, retours à la ligne, avec ou sans #). */
export function lireCodesHex(texte: string): string[] {
  const vus: string[] = [];
  for (const m of texte.matchAll(/#?\b([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) { const h = hexValide(m[1]); if (h && !vus.includes(h)) vus.push(h); }
  return vus;
}
