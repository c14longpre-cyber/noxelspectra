// Entrées / sorties de l'onglet Recolorer : chargement d'images et de SVG, traitement pleine résolution
// dans un Web Worker, téléchargement. Partagé par l'export, les variantes en série et le lot.
import type { Params } from "./recolorEngine";

export type Format = "png" | "jpeg" | "webp" | "svg";
export const MIME: Record<Format, string> = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" };
export const EXT: Record<Format, string> = { png: "png", jpeg: "jpg", webp: "webp", svg: "svg" };

export function chargerImage(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
}
export async function chargerFichier(f: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(f);
  try { return await chargerImage(url); } finally { URL.revokeObjectURL(url); }
}
// Un SVG sans largeur ni hauteur se dessine mal sur un canvas : on lui donne la taille de son viewBox.
export function svgDimensionne(texte: string): string {
  try {
    const doc = new DOMParser().parseFromString(texte, "image/svg+xml");
    const r = doc.documentElement;
    if (r.nodeName.toLowerCase() !== "svg") return texte;
    const w = r.getAttribute("width");
    if (w && !/%/.test(w)) return texte;
    const vb = (r.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
    const vw = vb[2] || 1024, vh = vb[3] || 1024, k = Math.max(1, 1024 / Math.max(vw, vh));
    r.setAttribute("width", String(Math.round(vw * k))); r.setAttribute("height", String(Math.round(vh * k)));
    return new XMLSerializer().serializeToString(r);
  } catch { return texte; }
}
export async function svgEnImage(texte: string) {
  const url = URL.createObjectURL(new Blob([svgDimensionne(texte)], { type: "image/svg+xml" }));
  try { return await chargerImage(url); } finally { URL.revokeObjectURL(url); }
}
export function telecharger(blob: Blob, nom: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = nom;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
export const nomDeBase = (f: File | null) => (f?.name.replace(/\.[^.]+$/, "") || "image").replace(/[^\p{L}\p{N} ._-]+/gu, "-");

/** Masque de l'aperçu (canvas gris) agrandi à W × H (bords lissés), canal rouge. */
export function masquePleineTaille(mc: HTMLCanvasElement, W: number, H: number): Uint8Array {
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const x = c.getContext("2d", { willReadFrequently: true })!;
  x.imageSmoothingQuality = "high"; x.drawImage(mc, 0, 0, W, H);
  const d = x.getImageData(0, 0, W, H).data, m = new Uint8Array(W * H);
  for (let p = 0; p < m.length; p++) m[p] = d[p * 4];
  return m;
}

/** Traite une image en pleine résolution dans un Web Worker et renvoie le fichier dans le format voulu. */
export async function traiterPleineResolution(img: HTMLImageElement, params: Params, masque: Uint8Array | null,
  format: Exclude<Format, "svg">, qualite: number): Promise<Blob> {
  const W = img.naturalWidth, H = img.naturalHeight;
  let c = document.createElement("canvas"); c.width = W; c.height = H;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, W, H);
  const worker = new Worker(new URL("./recolor.worker.ts", import.meta.url), { type: "module" });
  try {
    const m = masque ? masque.slice().buffer : null;
    const buf: ArrayBuffer = await new Promise((res, rej) => {
      worker.onmessage = (e) => res(e.data.buf);
      worker.onerror = rej;
      worker.postMessage({ buf: d.data.buffer, params, masque: m }, m ? [d.data.buffer, m] : [d.data.buffer]);
    });
    ctx.putImageData(new ImageData(new Uint8ClampedArray(buf), W, H), 0, 0);
  } finally { worker.terminate(); }
  if (format === "jpeg") c = surFondBlanc(c);
  return canvasEnBlob(c, format, qualite);
}
export function surFondBlanc(c: HTMLCanvasElement): HTMLCanvasElement {
  const f = document.createElement("canvas"); f.width = c.width; f.height = c.height;
  const x = f.getContext("2d")!; x.fillStyle = "#fff"; x.fillRect(0, 0, f.width, f.height); x.drawImage(c, 0, 0);
  return f;
}
export async function canvasEnBlob(c: HTMLCanvasElement, format: Exclude<Format, "svg">, qualite: number): Promise<Blob> {
  const blob: Blob | null = await new Promise((res) => c.toBlob(res, MIME[format], format === "png" ? undefined : qualite / 100));
  if (!blob) throw new Error("toBlob");
  return blob;
}
/** SVG (texte) rendu en image matricielle. */
export async function svgEnBlob(texte: string, format: Exclude<Format, "svg">, qualite: number): Promise<Blob> {
  const im = await svgEnImage(texte);
  let c = document.createElement("canvas"); c.width = im.naturalWidth; c.height = im.naturalHeight;
  c.getContext("2d")!.drawImage(im, 0, 0);
  if (format === "jpeg") c = surFondBlanc(c);
  return canvasEnBlob(c, format, qualite);
}
