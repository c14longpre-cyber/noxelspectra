// Moteur de recoloration (onglet Recolorer). Sans DOM : utilisé par l'aperçu, le worker d'export,
// les variantes en série et le traitement en lot. Espace de travail OKLab (Björn Ottosson).
//
// Chaîne de traitement d'un pixel (dans cet ordre) :
//  1. règles source → cible (tolérance, adoucissement, masque du pinceau ou de la baguette) ;
//  2. transfert d'ambiance (statistiques d'une image de référence), seulement sur ce que les règles n'ont pas touché ;
//  3. réglages TSL par famille de couleurs (8 bandes, comme Lightroom).
//
// Méthodes des règles :
//  - "shade"    : garde ombres et reflets (clarté et saturation relatives du pixel conservées) ;
//  - "hue"      : teinte seulement (clarté et saturation du pixel inchangées) ;
//  - "colorize" : colorer un objet blanc, gris ou noir (plis et ombres gardés, saturation de la cible) ;
//  - "flat"     : aplat exact (logos).

export type Methode = "shade" | "hue" | "colorize" | "flat";
export const METHODES: Methode[] = ["shade", "hue", "colorize", "flat"];
export type Regle = { src: string; dst: string; tol: number; soft: number }; // tol, soft : 0–100
/** 8 bandes (rouges, oranges, jaunes, verts, cyans, bleus, violets, magentas) : teinte en degrés (−60…60), saturation et luminance (−100…100) */
export type Bandes = { h: number[]; s: number[]; l: number[] };
export type Stats = { mu: [number, number, number]; sd: [number, number, number] };
export type Transfert = { source: Stats; ref: Stats; force: number }; // force 0–100
export type Params = { regles: Regle[]; methode: Methode; tsl?: Bandes | null; transfert?: Transfert | null };
export type Vision = "normale" | "protanopie" | "deuteranopie" | "tritanopie" | "achromatopsie";

export const BANDES_NOMS = ["Rouges", "Oranges", "Jaunes", "Verts", "Cyans", "Bleus", "Violets", "Magentas"] as const;
export const BANDES_HEX = ["#e5484d", "#f5a524", "#f5d90a", "#46a758", "#12a5a5", "#3e63dd", "#8e4ec6", "#d6409f"];
const BANDES_CENTRES = [29, 60, 105, 142, 195, 264, 305, 340]; // teintes OKLCH des familles (degrés)
export const bandesVides = (): Bandes => ({ h: Array(8).fill(0), s: Array(8).fill(0), l: Array(8).fill(0) });
export const bandesActives = (b?: Bandes | null) => !!b && [...b.h, ...b.s, ...b.l].some((v) => v !== 0);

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
function lab2rgb8(L: number, a: number, b: number, out: Uint8Array | Uint8ClampedArray, o = 0) {
  let l = L + 0.3963377774 * a + 0.2158037573 * b, m = L - 0.1055613458 * a - 0.0638541728 * b, s = L - 0.0894841775 * a - 1.291485548 * b;
  l = l * l * l; m = m * m * m; s = s * s * s;
  out[o] = enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  out[o + 1] = enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  out[o + 2] = enc(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
}

export function hexValide(h: string): string | null {
  let x = (h || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(x)) x = x.split("").map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/i.test(x) ? "#" + x.toLowerCase() : null;
}
export const rgbHex = (r: number, g: number, b: number) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
function rgbLab(r: number, g: number, b: number) { const o = new Float32Array(3); lin2lab(DEC[r], DEC[g], DEC[b], o, 0); return o; }
function hexLab(h: string) { const x = hexValide(h)!; return rgbLab(parseInt(x.slice(1, 3), 16), parseInt(x.slice(3, 5), 16), parseInt(x.slice(5, 7), 16)); }

function preparer(regles: Regle[]): RegleLab[] {
  return regles.filter((r) => hexValide(r.src) && hexValide(r.dst))
    .map((r) => ({ s: hexLab(r.src), d: hexLab(r.dst), tol: (r.tol / 100) * TOL_MAX, soft: r.soft / 100 }));
}

// Distance perçue. Méthodes « ombres » et « teinte » : l'assombrissement est neutralisé (une ombre ou un
// reflet garde à peu près la même teinte, avec une saturation proportionnelle à sa clarté).
function distance(L: number, a: number, b: number, r: RegleLab, m: Methode) {
  if (m === "shade" || m === "hue") {
    const k = L > 0.03 ? Math.min(4, r.s[0] / L) : 4;
    const dL = (L - r.s[0]) * 0.15, da = a * k - r.s[1], db = b * k - r.s[2];
    return Math.sqrt(dL * dL + da * da + db * db);
  }
  // Coloriser : un objet neutre a des ombres plus marquées, la clarté compte moins
  const dL = (L - r.s[0]) * (m === "colorize" ? 0.3 : LW), da = a - r.s[1], db = b - r.s[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}
const lisse = (t: number) => t * t * (3 - 2 * t);
function poidsRegle(d: number, r: RegleLab) {
  if (d <= r.tol) return 1;
  if (r.soft > 0) { const bord = r.tol * (1 + r.soft * 1.5) + 0.005; if (d < bord) return lisse(1 - (d - r.tol) / (bord - r.tol)); }
  return 0;
}

// Couleur cible d'un pixel (en OKLab) selon la méthode
function transformer(L: number, a: number, b: number, r: RegleLab, m: Methode, out: Float32Array) {
  if (m === "flat") { out[0] = r.d[0]; out[1] = r.d[1]; out[2] = r.d[2]; return; }
  if (m === "hue") {
    const c = Math.hypot(a, b), h = Math.atan2(r.d[2], r.d[1]);
    out[0] = L; out[1] = c * Math.cos(h); out[2] = c * Math.sin(h); return;
  }
  const nL = Math.min(1, Math.max(0, r.d[0] * (r.s[0] > 0.02 ? L / r.s[0] : 1)));
  if (m === "colorize") {
    // Saturation de la cible, réduite dans les ombres profondes et les hautes lumières (rendu naturel des plis)
    const k = Math.min(1, nL / Math.max(0.05, r.d[0])) * Math.min(1, (1 - nL) / Math.max(0.05, 1 - r.d[0]) + 0.35);
    out[0] = nL; out[1] = r.d[1] * Math.min(1.2, k); out[2] = r.d[2] * Math.min(1.2, k); return;
  }
  const cs = Math.hypot(r.s[1], r.s[2]), cd = Math.hypot(r.d[1], r.d[2]);
  const k = cs > 0.01 ? Math.hypot(a, b) / cs : 1;
  out[0] = nL;
  if (cd < 0.01) { out[1] = r.d[1]; out[2] = r.d[2]; } else { out[1] = r.d[1] * k; out[2] = r.d[2] * k; }
}

/** OKLab de chaque pixel, calculé une fois pour l'aperçu. */
export function labDePixels(d: Uint8ClampedArray): Float32Array {
  const n = d.length / 4, lab = new Float32Array(n * 3);
  for (let p = 0; p < n; p++) lin2lab(DEC[d[p * 4]], DEC[d[p * 4 + 1]], DEC[d[p * 4 + 2]], lab, p * 3);
  return lab;
}

/** Moyenne et écart-type OKLab des pixels visibles (transfert d'ambiance). */
export function statsLab(d: Uint8ClampedArray, lab?: Float32Array): Stats {
  const n = d.length / 4, t = new Float32Array(3), s = [0, 0, 0], s2 = [0, 0, 0];
  let c = 0;
  for (let p = 0; p < n; p += 1) {
    if (d[p * 4 + 3] < 128) continue;
    if (lab) { t[0] = lab[p * 3]; t[1] = lab[p * 3 + 1]; t[2] = lab[p * 3 + 2]; } else lin2lab(DEC[d[p * 4]], DEC[d[p * 4 + 1]], DEC[d[p * 4 + 2]], t, 0);
    for (let k = 0; k < 3; k++) { s[k] += t[k]; s2[k] += t[k] * t[k]; }
    c++;
  }
  if (!c) return { mu: [0.5, 0, 0], sd: [0.1, 0.05, 0.05] };
  const mu = s.map((v) => v / c) as [number, number, number];
  const sd = s2.map((v, k) => Math.max(0.005, Math.sqrt(Math.max(0, v / c - mu[k] * mu[k])))) as [number, number, number];
  return { mu, sd };
}

// Réglages TSL par famille : poids de chaque bande selon la teinte du pixel (triangulaire, normalisé)
function appliquerTsl(lab: Float32Array, t: Bandes) {
  const C = Math.hypot(lab[1], lab[2]);
  if (C < 0.004) return;
  let h = (Math.atan2(lab[2], lab[1]) * 180) / Math.PI; if (h < 0) h += 360;
  let somme = 0, dh = 0, ds = 0, dl = 0;
  for (let i = 0; i < 8; i++) {
    let e = Math.abs(h - BANDES_CENTRES[i]); if (e > 180) e = 360 - e;
    const w = Math.max(0, 1 - e / 48);
    if (!w) continue;
    somme += w; dh += w * t.h[i]; ds += w * t.s[i]; dl += w * t.l[i];
  }
  if (!somme) return;
  const presence = Math.min(1, C / 0.05); // les gris ne bougent pas, les couleurs vives à plein
  dh = (dh / somme) * presence; ds = (ds / somme) * presence; dl = (dl / somme) * presence;
  const nh = ((h + dh) * Math.PI) / 180, nC = Math.max(0, C * (1 + ds / 100));
  lab[0] = Math.min(1, Math.max(0, lab[0] + (dl / 100) * 0.25));
  lab[1] = nC * Math.cos(nh); lab[2] = nC * Math.sin(nh);
}

/** Traite src (RGBA) dans dst. lab facultatif (sinon calculé à la volée). L'alpha n'est jamais modifié.
 *  masque (0–255 par pixel) : zones permises aux règles ; poids (sortie, 0–255) : force des règles par pixel. */
export function traiter(src: Uint8ClampedArray, dst: Uint8ClampedArray, p: Params, lab?: Float32Array | null,
  masque?: Uint8Array | null, poids?: Uint8Array | null) {
  const rs = preparer(p.regles), m = p.methode;
  const tsl = bandesActives(p.tsl) ? p.tsl! : null;
  const tr = p.transfert && p.transfert.force > 0 ? p.transfert : null;
  const n = src.length / 4, cur = new Float32Array(3), cible = new Float32Array(3);
  let changes = 0, visibles = 0;
  dst.set(src);
  if (poids) poids.fill(0);
  for (let q = 0; q < n; q++) {
    const o = q * 4;
    if (src[o + 3] === 0) continue;
    visibles++;
    let L: number, a: number, b: number;
    if (lab) { L = lab[q * 3]; a = lab[q * 3 + 1]; b = lab[q * 3 + 2]; }
    else { lin2lab(DEC[src[o]], DEC[src[o + 1]], DEC[src[o + 2]], cur, 0); L = cur[0]; a = cur[1]; b = cur[2]; }
    let w = 0, best: RegleLab | null = null;
    if (!masque || masque[q] > 0) {
      for (const r of rs) { const x = poidsRegle(distance(L, a, b, r, m), r); if (x > w) { w = x; best = r; } }
      if (masque) w *= masque[q] / 255;
    }
    if ((!best || w <= 0.001) && !tsl && !tr) continue;
    cur[0] = L; cur[1] = a; cur[2] = b;
    if (best && w > 0.001) {
      transformer(L, a, b, best, m, cible);
      cur[0] += (cible[0] - L) * w; cur[1] += (cible[1] - a) * w; cur[2] += (cible[2] - b) * w;
      if (poids) poids[q] = Math.round(w * 255);
      if (w > 0.5) changes++;
    } else w = 0;
    if (tr) {
      const f = (tr.force / 100) * (1 - w), s = tr.source, rf = tr.ref, orig = [L, a, b];
      for (let k = 0; k < 3; k++) cur[k] += (((orig[k] - s.mu[k]) / s.sd[k]) * rf.sd[k] + rf.mu[k] - orig[k]) * f;
    }
    if (tsl) appliquerTsl(cur, tsl);
    lab2rgb8(cur[0], cur[1], cur[2], dst, o);
  }
  return { changes, visibles };
}

/** Compatibilité : règles seules. */
export function recolorer(src: Uint8ClampedArray, dst: Uint8ClampedArray, regles: Regle[], m: Methode, lab?: Float32Array | null,
  masque?: Uint8Array | null, poids?: Uint8Array | null) {
  return traiter(src, dst, { regles, methode: m }, lab, masque, poids);
}

/** Baguette magique : zone contiguë (4 voisins) autour du pixel cliqué. Un voisin entre dans la zone s'il est
 *  proche de la couleur cliquée (ΔE OKLab complet, clarté comprise, selon la tolérance) ET proche du pixel
 *  d'où l'on vient (pas de saut brusque) : la zone suit les dégradés et les ombres mais s'arrête aux contours.
 *  Les pixels du bord qui échouent de peu reçoivent un poids partiel (frange adoucie, sans s'étendre). */
export function baguette(lab: Float32Array, alpha: Uint8ClampedArray, w: number, h: number, x: number, y: number,
  regle: Pick<Regle, "tol" | "soft">): Uint8Array {
  const out = new Uint8Array(w * h), seed = y * w + x;
  const tol = Math.max(0.02, (regle.tol / 100) * TOL_MAX), soft = regle.soft / 100, bord = tol * (1 + soft * 1.5) + 0.005;
  const saut = 0.03 + soft * 0.03;
  const de = (i: number, j: number) => Math.hypot(lab[i * 3] - lab[j * 3], lab[i * 3 + 1] - lab[j * 3 + 1], lab[i * 3 + 2] - lab[j * 3 + 2]);
  const pile = new Int32Array(w * h); let sp = 0;
  pile[sp++] = seed; out[seed] = 255;
  while (sp) {
    const p = pile[--sp], px = p % w, py = (p - px) / w;
    const voisins = [px > 0 ? p - 1 : -1, px < w - 1 ? p + 1 : -1, py > 0 ? p - w : -1, py < h - 1 ? p + w : -1];
    for (const v of voisins) {
      if (v < 0 || out[v] === 255 || alpha[v * 4 + 3] === 0) continue;
      const ds = de(seed, v), dl = de(p, v);
      if (ds <= tol && dl <= saut) { out[v] = 255; pile[sp++] = v; continue; }
      if (ds < bord && dl <= saut * 2) out[v] = Math.max(out[v], Math.round(lisse(1 - (ds - tol) / (bord - tol)) * 255) || 1);
    }
  }
  return out;
}

// Simulation des déficiences de la vision des couleurs (Machado, Oliveira et Fernandes 2009, sévérité 1.0, en RVB linéaire)
const MATRICES: Record<Exclude<Vision, "normale" | "achromatopsie">, number[]> = {
  protanopie: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deuteranopie: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritanopie: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};
export function simulerVision(d: Uint8ClampedArray, v: Vision) {
  if (v === "normale") return;
  for (let i = 0; i < d.length; i += 4) {
    const r = DEC[d[i]], g = DEC[d[i + 1]], b = DEC[d[i + 2]];
    if (v === "achromatopsie") { const y = enc(0.2126 * r + 0.7152 * g + 0.0722 * b); d[i] = d[i + 1] = d[i + 2] = y; continue; }
    const M = MATRICES[v];
    d[i] = enc(M[0] * r + M[1] * g + M[2] * b); d[i + 1] = enc(M[3] * r + M[4] * g + M[5] * b); d[i + 2] = enc(M[6] * r + M[7] * g + M[8] * b);
  }
}

/** CMJN approximatif (formule simple, sans profil ICC) en pourcentages. */
export function cmjn(hex: string): [number, number, number, number] {
  const h = hexValide(hex)!, r = parseInt(h.slice(1, 3), 16) / 255, g = parseInt(h.slice(3, 5), 16) / 255, b = parseInt(h.slice(5, 7), 16) / 255;
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 100];
  const f = (x: number) => Math.round(((1 - x - k) / (1 - k)) * 100);
  return [f(r), f(g), f(b), Math.round(k * 100)];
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

/** Recolore un SVG : règles (couleur la plus proche dans la tolérance), puis réglages TSL. */
export function traiterSvg(texte: string, p: Params) {
  const rs = preparer(p.regles), c = new Uint8Array(3), cur = new Float32Array(3);
  const tsl = bandesActives(p.tsl) ? p.tsl! : null;
  let changes = 0;
  const out = texte.replace(SVG_RE, (s, hex, r, g, b, alpha) => {
    const h = hex ? hexValide(hex)! : rgbHex(vers255(r), vers255(g), vers255(b));
    const lab = hexLab(h);
    let best: RegleLab | null = null, bd = Infinity;
    for (const ru of rs) {
      const d = distance(lab[0], lab[1], lab[2], ru, p.methode);
      if (d <= ru.tol * (1 + ru.soft * 0.5) + 0.002 && d < bd) { bd = d; best = ru; }
    }
    if (!best && !tsl) return s;
    cur.set(lab);
    if (best) { transformer(lab[0], lab[1], lab[2], best, p.methode, cur); changes++; }
    if (tsl) appliquerTsl(cur, tsl);
    lab2rgb8(cur[0], cur[1], cur[2], c);
    const nh = rgbHex(c[0], c[1], c[2]);
    if (!best && nh === h) return s;
    return alpha !== undefined && !hex ? `rgba(${c[0]},${c[1]},${c[2]},${alpha})` : nh;
  });
  return { out, changes };
}
export function recolorerSvg(texte: string, regles: Regle[], m: Methode) { return traiterSvg(texte, { regles, methode: m }); }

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

/** Nuancier importé : lignes « nom ; #hex » (ou « nom,#hex », « #hex nom »). */
export type Nuance = { nom: string; hex: string };
export function lireNuancier(texte: string): Nuance[] {
  const out: Nuance[] = [];
  for (const ligne of texte.split(/\r?\n/)) {
    const m = ligne.match(/#?\b([0-9a-f]{6})\b/i);
    if (!m) continue;
    const hex = hexValide(m[1])!;
    const nom = ligne.replace(m[0], "").replace(/^[\s,;\t"]+|[\s,;\t"]+$/g, "").trim() || hex;
    out.push({ nom: nom.slice(0, 60), hex });
    if (out.length >= 5000) break;
  }
  return out;
}
/** Nuance la plus proche d'une couleur (ΔE OKLab). */
export function nuanceProche(hex: string, lib: Nuance[]): { nuance: Nuance; de: number } | null {
  let best: Nuance | null = null, bd = Infinity;
  for (const n of lib) { const d = ecart(hex, n.hex); if (d < bd) { bd = d; best = n; } }
  return best ? { nuance: best, de: bd } : null;
}
