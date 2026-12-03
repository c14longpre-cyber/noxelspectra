// Recolorer : remplacer une ou plusieurs couleurs d'une image par un code HEX, aperçu avant / après.
// Tout se passe dans le navigateur (aucun envoi au serveur, aucun quota). SVG : remplacement exact dans le code,
// le fichier reste vectoriel. PNG / JPG / WebP : recoloration pixel par pixel (moteur recolorEngine.ts),
// export pleine résolution dans un Web Worker.
// Options pro : pinceau inclure / exclure (masque), vue de la sélection, méthode « teinte seulement »,
// palette de marque associée automatiquement, contraste WCAG avec le fond, annuler / rétablir,
// préréglages (navigateur + fichier .json), format et qualité d'export.
import { useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n";
import { HudButton } from "../hud/HudButton";
import { contraste, hexEnRgb } from "./colorMath";
import {
  chroma, couleursDominantes, couleursSvg, ecart, hexValide, labDePixels, lireCodesHex, recolorer, recolorerSvg,
  type Methode, type Regle,
} from "./recolorEngine";

const APERCU_MAX = 1400; // côté maximal de l'aperçu (l'export, lui, est en pleine résolution)
const PRESETS_KEY = "spectra-recolor-presets";
const nouvelleRegle = (src = "#e11d48", dst = "#3ddc84"): Regle => ({ src, dst, tol: 30, soft: 40 });
type Outil = "pipette" | "inclure" | "exclure";
type Format = "png" | "jpeg" | "webp" | "svg";
type Preset = { nom: string; regles: Regle[]; methode: Methode };
const METHODES: Methode[] = ["shade", "hue", "flat"];

function chargerImage(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
}
// Un SVG sans largeur ni hauteur se dessine mal sur un canvas : on lui donne la taille de son viewBox.
function svgDimensionne(texte: string): string {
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
async function svgEnImage(texte: string) {
  const url = URL.createObjectURL(new Blob([svgDimensionne(texte)], { type: "image/svg+xml" }));
  try { return await chargerImage(url); } finally { URL.revokeObjectURL(url); }
}
function telecharger(blob: Blob, nom: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = nom;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
// Préréglage lu d'un fichier ou du stockage : on ne garde que des valeurs valides
function nettoyerRegles(v: unknown): Regle[] {
  if (!Array.isArray(v)) return [];
  const borne = (x: unknown, d: number) => (typeof x === "number" && Number.isFinite(x) ? Math.min(100, Math.max(0, Math.round(x))) : d);
  return v.flatMap((r) => {
    const o = r as Record<string, unknown>;
    const src = hexValide(String(o?.src ?? "")), dst = hexValide(String(o?.dst ?? ""));
    return src && dst ? [{ src, dst, tol: borne(o.tol, 30), soft: borne(o.soft, 40) }] : [];
  }).slice(0, 24);
}
function lirePresets(): Preset[] {
  try {
    const v = JSON.parse(localStorage.getItem(PRESETS_KEY) || "[]");
    return Array.isArray(v) ? v.flatMap((p) => {
      const regles = nettoyerRegles(p?.regles);
      return typeof p?.nom === "string" && regles.length ? [{ nom: p.nom.slice(0, 40), regles, methode: METHODES.includes(p.methode) ? p.methode : "shade" }] : [];
    }) : [];
  } catch { return []; }
}

// Champ HEX : on garde la saisie en cours, la couleur n'est appliquée que lorsqu'elle est valide
function ChampHex({ valeur, onValide, label, style }: { valeur: string; onValide: (h: string) => void; label: string; style: React.CSSProperties }) {
  const [txt, setTxt] = useState(valeur);
  const [vue, setVue] = useState(valeur);
  // Valeur changée de l'extérieur (pipette, palette) : on l'affiche, sauf si c'est la saisie en cours
  if (vue !== valeur) { setVue(valeur); if (hexValide(txt) !== valeur) setTxt(valeur); }
  const ok = !!hexValide(txt);
  return <input aria-label={label} aria-invalid={!ok} value={txt} spellCheck={false}
    onChange={(e) => { setTxt(e.target.value); const h = hexValide(e.target.value); if (h) onValide(h); }}
    onBlur={() => { if (!ok) setTxt(valeur); }}
    style={{ ...style, borderColor: ok ? "#ddd" : "#e5484d" }} />;
}

// Bloc repliable des réglages
function Bloc({ titre, ouvert = false, children }: { titre: string; ouvert?: boolean; children: React.ReactNode }) {
  return (
    <details open={ouvert} style={{ border: "1px solid #ddd", borderRadius: 8, padding: "8px 12px" }}>
      <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 600, padding: "4px 0" }}>{titre}</summary>
      <div style={{ marginTop: 8, display: "grid", gap: 10 }}>{children}</div>
    </details>
  );
}

export function RecolorTool({ file, src }: { file: File | null; src: string | null }) {
  const avantRef = useRef<HTMLCanvasElement>(null);
  const apresRef = useRef<HTMLCanvasElement>(null);
  const zoneRef = useRef<HTMLDivElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [donnees, setDonnees] = useState<ImageData | null>(null);
  const [regles, setRegles] = useState<Regle[]>([nouvelleRegle()]);
  const [active, setActive] = useState(0);
  const [methode, setMethode] = useState<Methode>("shade");
  const [split, setSplit] = useState(50);
  const [stat, setStat] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);
  const [avis, setAvis] = useState<string | null>(null);
  const [exportEnCours, setExportEnCours] = useState(false);
  // Pinceau et sélection
  const [outil, setOutil] = useState<Outil>("pipette");
  const [taille, setTaille] = useState(40);
  const [voirSel, setVoirSel] = useState(false);
  const [masqueVersion, setMasqueVersion] = useState(0);
  const masqueCanvas = useRef<HTMLCanvasElement | null>(null);
  const masqueRef = useRef<Uint8Array | null>(null); // null = toute l'image
  const poidsRef = useRef<Uint8Array | null>(null);
  const dernierPoint = useRef<{ x: number; y: number } | null>(null);
  const lectureMasque = useRef(0);
  // Export
  const [format, setFormat] = useState<Format>("png");
  const [qualite, setQualite] = useState(92);
  // Palette de marque, préréglages
  const [marque, setMarque] = useState("");
  const [presets, setPresets] = useState<Preset[]>(lirePresets);
  const [nomPreset, setNomPreset] = useState("");
  // Annuler / rétablir (instantanés des règles et de la méthode)
  const hist = useRef<string[]>([JSON.stringify({ regles: [nouvelleRegle()], methode: "shade" })]);
  const idxRef = useRef(0);
  const [idx, setIdx] = useState(0);
  const [nbHist, setNbHist] = useState(1);

  const labRef = useRef<Float32Array | null>(null);
  const svgSortieRef = useRef("");
  const glisse = useRef<{ x: number } | null>(null);

  const estSvg = !!file && (file.type === "image/svg+xml" || /\.svg$/i.test(file.name));

  // Chargement de l'image choisie en haut de l'app (le parent passe key={src})
  useEffect(() => {
    if (!src) return;
    let annule = false;
    (async () => {
      try {
        let im: HTMLImageElement;
        if (estSvg && file) { const t = await file.text(); if (annule) return; setSvg(t); setFormat("svg"); im = await svgEnImage(t); }
        else { im = await chargerImage(src); setFormat(file && /jpe?g/i.test(file.type) ? "jpeg" : file && /webp/i.test(file.type) ? "webp" : "png"); }
        if (annule) return;
        const W = im.naturalWidth, H = im.naturalHeight, k = Math.min(1, APERCU_MAX / Math.max(W, H));
        const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
        for (const c of [avantRef.current, apresRef.current]) if (c) { c.width = w; c.height = h; }
        const ctx = avantRef.current?.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h); ctx.drawImage(im, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h);
        labRef.current = labDePixels(d.data);
        poidsRef.current = new Uint8Array(w * h);
        const mc = document.createElement("canvas"); mc.width = w; mc.height = h;
        const mx = mc.getContext("2d", { willReadFrequently: true })!; mx.fillStyle = "#fff"; mx.fillRect(0, 0, w, h);
        masqueCanvas.current = mc; masqueRef.current = null;
        setImg(im); setDonnees(d);
      } catch { setErreur(tr("Cette image ne peut pas être lue par le navigateur.")); }
    })();
    return () => { annule = true; };
  }, [src, file, estSvg]);

  const palette = useMemo(() => {
    if (svg) return couleursSvg(svg).slice(0, 24);
    // Nuances presque identiques regroupées : une pastille par couleur réelle
    const uniques: string[] = [];
    for (const h of donnees ? couleursDominantes(donnees.data, 32) : []) if (!uniques.some((u) => ecart(u, h) < 0.06)) uniques.push(h);
    return uniques.slice(0, 12);
  }, [svg, donnees]);
  const fond = palette[0] ?? null; // couleur la plus présente : le fond, le plus souvent

  // Rendu de l'aperçu à chaque changement (regroupé sur une image d'animation)
  useEffect(() => {
    if (!donnees) return;
    let annule = false;
    const id = requestAnimationFrame(async () => {
      const c = apresRef.current, ctx = c?.getContext("2d");
      if (!c || !ctx) return;
      if (svg) {
        const { out, changes } = recolorerSvg(svg, regles, methode);
        svgSortieRef.current = out;
        try { const im = await svgEnImage(out); if (annule) return; ctx.clearRect(0, 0, c.width, c.height); ctx.drawImage(im, 0, 0, c.width, c.height); } catch { /* SVG invalide : aperçu inchangé */ }
        setStat(changes === 1 ? tr("1 couleur remplacée dans le SVG") : tr("{n} couleurs remplacées dans le SVG", { n: changes }));
        return;
      }
      const sortie = ctx.createImageData(donnees.width, donnees.height);
      const poids = poidsRef.current;
      const { changes, visibles } = recolorer(donnees.data, sortie.data, regles, methode, labRef.current, masqueRef.current, poids);
      if (voirSel && poids) {
        // Vue de la sélection : zones touchées teintées en violet, le reste assombri
        const o = sortie.data;
        for (let p = 0; p < poids.length; p++) {
          const i = p * 4, w = poids[p] / 255;
          if (w > 0) { const k = 0.55 * w; o[i] += (168 - o[i]) * k; o[i + 1] += (85 - o[i + 1]) * k; o[i + 2] += (247 - o[i + 2]) * k; }
          else { o[i] *= 0.3; o[i + 1] *= 0.3; o[i + 2] *= 0.3; }
        }
      }
      ctx.putImageData(sortie, 0, 0);
      const pct = visibles ? (changes / visibles) * 100 : 0;
      setStat(tr("{p} % des pixels visibles recolorés", { p: pct.toFixed(1) }) + (pct > 60 ? " · " + tr("tolérance peut-être trop large") : ""));
    });
    return () => { annule = true; cancelAnimationFrame(id); };
  }, [donnees, svg, regles, methode, masqueVersion, voirSel]);

  // Historique : un instantané 400 ms après le dernier changement
  useEffect(() => {
    const snap = JSON.stringify({ regles, methode });
    if (snap === hist.current[idxRef.current]) return;
    const t = setTimeout(() => {
      hist.current = hist.current.slice(0, idxRef.current + 1).concat(snap).slice(-50);
      idxRef.current = hist.current.length - 1;
      setIdx(idxRef.current); setNbHist(hist.current.length);
    }, 400);
    return () => clearTimeout(t);
  }, [regles, methode]);
  function allerA(i: number) {
    const s = JSON.parse(hist.current[i]);
    idxRef.current = i; setIdx(i);
    setRegles(s.regles); setMethode(s.methode); setActive(0);
  }

  function maj(i: number, p: Partial<Regle>) { setRegles((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r))); }
  function prendreSource(hex: string) { maj(active, { src: hex }); }

  // ── Pinceau (masque à la taille de l'aperçu) ──
  function pointImage(e: React.PointerEvent) {
    const r = zoneRef.current!.getBoundingClientRect(), mc = masqueCanvas.current!;
    return { x: ((e.clientX - r.left) / r.width) * mc.width, y: ((e.clientY - r.top) / r.height) * mc.height, k: mc.width / r.width };
  }
  function peindre(e: React.PointerEvent) {
    const mc = masqueCanvas.current; if (!mc) return;
    const ctx = mc.getContext("2d", { willReadFrequently: true })!;
    const { x, y, k } = pointImage(e), rayon = (taille / 2) * k, coul = outil === "inclure" ? "255,255,255" : "0,0,0";
    const de = dernierPoint.current ?? { x, y };
    const pas = Math.max(1, rayon / 3), n = Math.max(1, Math.ceil(Math.hypot(x - de.x, y - de.y) / pas));
    for (let s = 1; s <= n; s++) {
      const px = de.x + ((x - de.x) * s) / n, py = de.y + ((y - de.y) * s) / n;
      const g = ctx.createRadialGradient(px, py, rayon * 0.55, px, py, rayon);
      g.addColorStop(0, `rgba(${coul},1)`); g.addColorStop(1, `rgba(${coul},0)`);
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(px, py, rayon, 0, Math.PI * 2); ctx.fill();
    }
    dernierPoint.current = { x, y };
    if (!lectureMasque.current) lectureMasque.current = requestAnimationFrame(lireMasque);
  }
  function lireMasque() {
    lectureMasque.current = 0;
    const mc = masqueCanvas.current; if (!mc) return;
    const d = mc.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, mc.width, mc.height).data;
    const m = new Uint8Array(mc.width * mc.height);
    for (let p = 0; p < m.length; p++) m[p] = d[p * 4];
    masqueRef.current = m; setMasqueVersion((v) => v + 1);
  }
  function masqueTout(valeur: "#fff" | "#000" | "inverser") {
    const mc = masqueCanvas.current; if (!mc) return;
    const ctx = mc.getContext("2d", { willReadFrequently: true })!;
    if (valeur === "inverser") {
      const d = ctx.getImageData(0, 0, mc.width, mc.height);
      for (let i = 0; i < d.data.length; i += 4) { const v = 255 - d.data[i]; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; }
      ctx.putImageData(d, 0, 0); lireMasque();
    } else {
      ctx.fillStyle = valeur; ctx.fillRect(0, 0, mc.width, mc.height);
      if (valeur === "#fff") { masqueRef.current = null; setMasqueVersion((v) => v + 1); } else lireMasque();
    }
    setVoirSel(true);
  }
  function choisirOutil(o: Outil) { setOutil(o); if (o !== "pipette") setVoirSel(true); }

  // Pipette (clic court) ou comparateur (glisser) ; pinceau si un outil de masque est actif
  function posPct(e: React.PointerEvent) { const r = zoneRef.current!.getBoundingClientRect(); return Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)); }
  function appuyer(e: React.PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    if (outil !== "pipette" && !svg) { dernierPoint.current = null; peindre(e); return; }
    glisse.current = { x: e.clientX };
  }
  function bouger(e: React.PointerEvent) {
    if (outil !== "pipette" && !svg) { if (e.buttons) peindre(e); return; }
    if (glisse.current && Math.abs(e.clientX - glisse.current.x) > 4) setSplit(posPct(e));
  }
  function relacher(e: React.PointerEvent) {
    dernierPoint.current = null;
    const g = glisse.current; glisse.current = null;
    if (!g || Math.abs(e.clientX - g.x) > 4 || !donnees) return;
    const r = zoneRef.current!.getBoundingClientRect();
    const x = Math.min(donnees.width - 1, Math.floor(((e.clientX - r.left) / r.width) * donnees.width));
    const y = Math.min(donnees.height - 1, Math.floor(((e.clientY - r.top) / r.height) * donnees.height));
    const i = (y * donnees.width + x) * 4, d = donnees.data;
    if (d[i + 3] > 0) prendreSource("#" + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join(""));
  }

  // ── Palette de marque : couleurs de l'image (par ordre d'importance) → couleurs de la marque (dans l'ordre collé) ──
  function associerMarque() {
    const cibles = lireCodesHex(marque);
    if (!cibles.length) { setAvis(tr("Collez au moins un code HEX de votre marque.")); return; }
    const sources: string[] = [];
    for (const h of (svg ? couleursSvg(svg) : donnees ? couleursDominantes(donnees.data, 24) : [])) {
      if (chroma(h) < 0.04) continue;                        // blancs, noirs et gris gardés tels quels
      if (sources.some((s) => ecart(s, h) < 0.08)) continue; // deux nuances de la même couleur = une seule règle
      sources.push(h);
      if (sources.length >= cibles.length) break;
    }
    if (!sources.length) { setAvis(tr("Aucune couleur vive trouvée dans l'image : ajoutez les règles à la main.")); return; }
    setRegles(sources.map((s, i) => ({ src: s, dst: cibles[i], tol: 22, soft: 40 })));
    setActive(0);
    setAvis(tr("{n} couleur(s) de l'image associée(s) à votre palette, dans l'ordre. Ajustez au besoin.", { n: sources.length }));
  }

  // ── Préréglages ──
  function sauverPresets(p: Preset[]) { setPresets(p); try { localStorage.setItem(PRESETS_KEY, JSON.stringify(p)); } catch { /* stockage indisponible */ } }
  function enregistrerPreset() {
    const nom = nomPreset.trim() || tr("Préréglage {n}", { n: presets.length + 1 });
    sauverPresets([{ nom, regles, methode }, ...presets.filter((p) => p.nom !== nom)].slice(0, 20));
    setNomPreset(""); setAvis(tr("Préréglage « {nom} » enregistré dans ce navigateur.", { nom }));
  }
  function appliquerPreset(p: Preset) { setRegles(p.regles); setMethode(p.methode); setActive(0); }
  async function importerPreset(f: File | undefined) {
    if (!f) return;
    try {
      const v = JSON.parse(await f.text());
      const r = nettoyerRegles(v?.regles);
      if (!r.length) throw new Error("vide");
      setRegles(r); setMethode(METHODES.includes(v.methode) ? v.methode : "shade"); setActive(0);
      setAvis(tr("Préréglage importé."));
    } catch { setAvis(tr("Ce fichier n'est pas un préréglage de recoloration valide.")); }
  }

  // ── Export ──
  async function exporter() {
    if (!img || !file) return;
    const base = file.name.replace(/\.[^.]+$/, "") || "image";
    const mime = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" }[format];
    const ext = format === "jpeg" ? "jpg" : format;
    const q = format === "png" ? undefined : qualite / 100;
    if (svg && format === "svg") { telecharger(new Blob([svgSortieRef.current], { type: mime }), `${base}-recolore.svg`); return; }
    setExportEnCours(true);
    try {
      let c: HTMLCanvasElement;
      if (svg) {
        // SVG exporté en image : rendu du SVG recoloré à sa taille (au moins 1024 px de côté)
        const im = await svgEnImage(svgSortieRef.current);
        c = document.createElement("canvas"); c.width = im.naturalWidth; c.height = im.naturalHeight;
        const ctx = c.getContext("2d")!;
        if (format === "jpeg") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); }
        ctx.drawImage(im, 0, 0);
      } else {
        const W = img.naturalWidth, H = img.naturalHeight;
        c = document.createElement("canvas"); c.width = W; c.height = H;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, W, H);
        // Masque du pinceau agrandi à la pleine résolution (bords lissés)
        let masque: ArrayBuffer | null = null;
        if (masqueRef.current && masqueCanvas.current) {
          const mc = document.createElement("canvas"); mc.width = W; mc.height = H;
          const mx = mc.getContext("2d", { willReadFrequently: true })!;
          mx.imageSmoothingQuality = "high"; mx.drawImage(masqueCanvas.current, 0, 0, W, H);
          const md = mx.getImageData(0, 0, W, H).data, m = new Uint8Array(W * H);
          for (let p = 0; p < m.length; p++) m[p] = md[p * 4];
          masque = m.buffer;
        }
        const worker = new Worker(new URL("./recolor.worker.ts", import.meta.url), { type: "module" });
        const buf: ArrayBuffer = await new Promise((res, rej) => {
          worker.onmessage = (e) => res(e.data.buf);
          worker.onerror = rej;
          worker.postMessage({ buf: d.data.buffer, regles, methode, masque }, masque ? [d.data.buffer, masque] : [d.data.buffer]);
        });
        worker.terminate();
        ctx.putImageData(new ImageData(new Uint8ClampedArray(buf), W, H), 0, 0);
        if (format === "jpeg") { // le JPG n'a pas de transparence : fond blanc
          const f = document.createElement("canvas"); f.width = W; f.height = H;
          const fx = f.getContext("2d")!; fx.fillStyle = "#fff"; fx.fillRect(0, 0, W, H); fx.drawImage(c, 0, 0); c = f;
        }
      }
      const blob: Blob | null = await new Promise((res) => c.toBlob(res, mime, q));
      if (!blob) throw new Error("toBlob");
      telecharger(blob, `${base}-recolore.${ext}`);
    } catch { setErreur(tr("L'export a échoué. Essayez avec une image plus petite.")); }
    finally { setExportEnCours(false); }
  }

  const champ: React.CSSProperties = { width: 84, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", fontFamily: "monospace", fontSize: 13, background: "#fff", color: "#111" };
  const petit: React.CSSProperties = { fontSize: 12, color: "#888", margin: 0 };
  const lien: React.CSSProperties = { background: "none", border: "none", color: "#A855F7", cursor: "pointer", fontSize: 12, textDecoration: "underline", padding: 0 };
  const seg = <T extends string>(val: T, cour: T, set: (v: T) => void, txt: string) => (
    <button key={val} type="button" aria-pressed={cour === val} onClick={() => set(val)}
      style={{ flex: 1, padding: "8px 10px", border: "none", cursor: "pointer", fontSize: 13, background: cour === val ? "#A855F7" : "transparent", color: cour === val ? "#fff" : "inherit" }}>{txt}</button>
  );
  const groupe: React.CSSProperties = { display: "flex", border: "1px solid #ddd", borderRadius: 8, overflow: "hidden" };
  const methodeTxt: Record<Methode, string> = {
    shade: tr("La teinte change, mais chaque pixel garde sa clarté : dégradés, ombres et reflets suivent."),
    hue: tr("Seule la teinte tourne : la clarté et la saturation de chaque pixel restent celles de l'original. Le plus naturel sur les photos."),
    flat: tr("Chaque pixel visé prend exactement la nouvelle couleur. Idéal pour les logos et les aplats."),
  };
  const badge = (ok: boolean, txt: string) => (
    <span style={{ fontSize: 11, padding: "1px 6px", borderRadius: 4, marginLeft: 4, background: ok ? "rgba(61,220,132,.15)" : "rgba(229,72,77,.15)", color: ok ? "#3ddc84" : "#e5484d" }}>{ok ? "✓" : "✗"} {txt}</span>
  );

  return (
    <div>
      {!src && <p style={{ color: "#888", fontSize: 14 }}>{tr("Choisissez une image ci-dessus (PNG, JPG, WebP ou SVG), puis cliquez dans l'image sur la couleur à remplacer.")}</p>}
      {erreur && <p style={{ color: "red", fontSize: 14 }}>{erreur}</p>}

      <div style={{ display: src ? "flex" : "none", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
        {/* Réglages */}
        <div style={{ flex: "0 1 340px", minWidth: 260, display: "grid", gap: 12 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <HudButton action="undo" compact disabled={idx <= 0} onClick={() => allerA(idx - 1)} title={tr("Annuler le dernier changement")} />
            <HudButton action="redo" compact disabled={idx >= nbHist - 1} onClick={() => allerA(idx + 1)} title={tr("Rétablir")} />
          </div>

          <Bloc titre={tr("Couleurs à remplacer")} ouvert>
            {regles.map((r, i) => {
              const ratio = fond && hexValide(r.dst) && ecart(fond, r.src) > 0.05 ? contraste(hexEnRgb(r.dst), hexEnRgb(fond)) : null;
              return (
                <div key={i} onFocus={() => setActive(i)} onClick={() => setActive(i)}
                  style={{ padding: 12, borderRadius: 8, border: i === active ? "2px solid #A855F7" : "1px solid #ddd" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span title={tr("Couleur à remplacer")} style={{ width: 26, height: 26, borderRadius: 6, background: hexValide(r.src) ?? "#000", border: "1px solid rgba(0,0,0,.2)" }} />
                    <ChampHex label={tr("Couleur à remplacer (HEX)")} valeur={r.src} style={champ} onValide={(h) => maj(i, { src: h })} />
                    <span aria-hidden style={{ color: "#888" }}>→</span>
                    <input type="color" aria-label={tr("Choisir la nouvelle couleur")} value={hexValide(r.dst) ?? "#000000"} onChange={(e) => maj(i, { dst: e.target.value })}
                      style={{ width: 30, height: 30, border: "none", padding: 0, background: "none", cursor: "pointer" }} />
                    <ChampHex label={tr("Nouvelle couleur (HEX)")} valeur={r.dst} style={champ} onValide={(h) => maj(i, { dst: h })} />
                  </div>
                  <label style={{ display: "block", marginTop: 10, fontSize: 12, color: "#888" }}>
                    {tr("Tolérance")} : {r.tol} %
                    <input type="range" min={0} max={100} value={r.tol} onChange={(e) => maj(i, { tol: +e.target.value })} style={{ width: "100%", accentColor: "#3ddc84" }} />
                  </label>
                  <label style={{ display: "block", marginTop: 6, fontSize: 12, color: "#888" }}>
                    {tr("Adoucissement des bords")} : {r.soft} %
                    <input type="range" min={0} max={100} value={r.soft} onChange={(e) => maj(i, { soft: +e.target.value })} style={{ width: "100%", accentColor: "#3ddc84" }} />
                  </label>
                  {ratio !== null && (
                    <p style={{ ...petit, marginTop: 6 }}>
                      {tr("Contraste avec le fond {hex} : {r}:1", { hex: fond!, r: ratio.toFixed(2) })}
                      {badge(ratio >= 4.5, tr("texte AA"))}{badge(ratio >= 3, tr("UI / grand texte"))}
                    </p>
                  )}
                  <p style={{ margin: "8px 0 0", fontSize: 12, color: i === active ? "#A855F7" : "#888" }}>
                    {i === active ? tr("● Un clic dans l'image prend la couleur à remplacer") : tr("Cliquez ici pour activer cette couleur")}
                    {regles.length > 1 && (
                      <button type="button" onClick={(e) => { e.stopPropagation(); setRegles((rs) => rs.filter((_, j) => j !== i)); setActive(0); }}
                        style={{ ...lien, marginLeft: 10 }}>{tr("Retirer")}</button>
                    )}
                  </p>
                </div>
              );
            })}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <HudButton action="add-color" compact label={tr("Ajouter une couleur")} onClick={() => { setRegles((rs) => [...rs, nouvelleRegle("#2563eb", "#a855f7")]); setActive(regles.length); }} />
              <HudButton action="reset-colors" compact label={tr("Réinitialiser")} onClick={() => { setRegles([nouvelleRegle()]); setActive(0); setMethode("shade"); }} />
            </div>
            {palette.length > 0 && (
              <div>
                <p style={{ ...petit, marginBottom: 6 }}>{svg ? tr("Couleurs du SVG (clic = à remplacer)") : tr("Couleurs dominantes (clic = à remplacer)")}</p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {palette.map((h) => (
                    <button key={h} type="button" title={h} aria-label={tr("Remplacer {hex}", { hex: h })} onClick={() => prendreSource(h)}
                      style={{ width: 26, height: 26, borderRadius: 6, background: h, border: "1px solid rgba(0,0,0,.2)", cursor: "pointer", padding: 0 }} />
                  ))}
                </div>
              </div>
            )}
          </Bloc>

          <Bloc titre={tr("Méthode")} ouvert>
            <div role="group" aria-label={tr("Méthode")} style={groupe}>
              {seg("shade", methode, setMethode, tr("Ombres et reflets"))}
              {seg("hue", methode, setMethode, tr("Teinte seulement"))}
              {seg("flat", methode, setMethode, tr("Couleur unie"))}
            </div>
            <p style={petit}>{methodeTxt[methode]}</p>
          </Bloc>

          {!svg && (
            <Bloc titre={tr("Zone à recolorer (pinceau)")}>
              <p style={petit}>{tr("Limitez la recoloration à une partie de l'image : peignez ce qu'il faut garder ou exclure, directement sur l'aperçu.")}</p>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <button type="button" style={lien} onClick={() => masqueTout("#fff")}>{tr("Toute l'image")}</button>
                <button type="button" style={lien} onClick={() => { masqueTout("#000"); choisirOutil("inclure"); }}>{tr("Rien (peindre ce qu'il faut inclure)")}</button>
                <button type="button" style={lien} onClick={() => masqueTout("inverser")}>{tr("Inverser la zone")}</button>
              </div>
            </Bloc>
          )}

          <Bloc titre={tr("Palette de marque")}>
            <p style={petit}>{tr("Collez les codes HEX de votre marque, du plus important au moins important. Les couleurs vives de l'image sont associées dans le même ordre (blancs, noirs et gris gardés).")}</p>
            <textarea value={marque} onChange={(e) => setMarque(e.target.value)} rows={2} placeholder="#3ddc84, #a855f7, #0b5d63" aria-label={tr("Codes HEX de la marque")}
              style={{ width: "100%", padding: 8, borderRadius: 6, border: "1px solid #ddd", fontFamily: "monospace", fontSize: 13, background: "#fff", color: "#111", resize: "vertical" }} />
            {lireCodesHex(marque).length > 0 && (
              <div style={{ display: "flex", gap: 4 }}>{lireCodesHex(marque).map((h) => <span key={h} title={h} style={{ width: 20, height: 20, borderRadius: 4, background: h, border: "1px solid rgba(0,0,0,.2)" }} />)}</div>
            )}
            <HudButton action="use-recommendation" compact label={tr("Associer à l'image")} onClick={associerMarque} disabled={!donnees} />
          </Bloc>

          <Bloc titre={tr("Préréglages")}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input value={nomPreset} onChange={(e) => setNomPreset(e.target.value)} placeholder={tr("Nom (ex. : Client A)")} aria-label={tr("Nom du préréglage")} maxLength={40}
                style={{ ...champ, width: 150, fontFamily: "inherit" }} />
              <HudButton action="save-recipe" compact label={tr("Enregistrer")} onClick={enregistrerPreset} />
            </div>
            {presets.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {presets.map((p) => (
                  <span key={p.nom} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 8px", border: "1px solid #ddd", borderRadius: 6, fontSize: 13 }}>
                    <button type="button" onClick={() => appliquerPreset(p)} style={{ ...lien, color: "inherit", textDecoration: "none", display: "inline-flex", gap: 4, alignItems: "center" }}>
                      {p.regles.slice(0, 4).map((r, j) => <span key={j} style={{ width: 10, height: 10, borderRadius: 2, background: r.dst }} />)}
                      {p.nom}
                    </button>
                    <button type="button" aria-label={tr("Supprimer {nom}", { nom: p.nom })} onClick={() => sauverPresets(presets.filter((x) => x !== p))} style={{ ...lien, textDecoration: "none" }}>×</button>
                  </span>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              <button type="button" style={lien} onClick={() => telecharger(new Blob([JSON.stringify({ app: "noxel-spectra-recolor", version: 1, regles, methode }, null, 2)], { type: "application/json" }), "recolor-preset.json")}>{tr("Exporter en .json")}</button>
              <button type="button" style={lien} onClick={() => importRef.current?.click()}>{tr("Importer un .json")}</button>
              <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={(e) => { importerPreset(e.target.files?.[0]); e.target.value = ""; }} />
            </div>
            <p style={petit}>{tr("Les préréglages restent dans ce navigateur. Le fichier .json se partage avec votre équipe.")}</p>
          </Bloc>

          <Bloc titre={tr("Export")} ouvert>
            <div role="group" aria-label={tr("Format")} style={groupe}>
              {(svg ? (["svg", "png"] as Format[]) : (["png", "jpeg", "webp"] as Format[])).map((f) => seg(f, format, setFormat, f === "jpeg" ? "JPG" : f.toUpperCase()))}
            </div>
            {(format === "jpeg" || format === "webp") && (
              <label style={{ display: "block", fontSize: 12, color: "#888" }}>
                {tr("Qualité")} : {qualite}
                <input type="range" min={50} max={100} value={qualite} onChange={(e) => setQualite(+e.target.value)} style={{ width: "100%", accentColor: "#3ddc84" }} />
              </label>
            )}
            <div>
              <HudButton action="download-result" compact busy={exportEnCours} disabled={!donnees} onClick={exporter} />
              <p style={{ ...petit, marginTop: 6 }}>
                {format === "svg" ? tr("Export SVG : le fichier reste vectoriel.")
                  : img ? tr("Export en pleine résolution ({w} × {h} px).", { w: img.naturalWidth, h: img.naturalHeight }) : ""}
                {format === "jpeg" ? " " + tr("Le JPG n'a pas de transparence : fond blanc.") : ""}
              </p>
            </div>
          </Bloc>
          {avis && <p role="status" style={{ ...petit, color: "#3ddc84" }}>{avis}</p>}
        </div>

        {/* Aperçu avant / après */}
        <div style={{ flex: "1 1 420px", maxWidth: 760 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
            {!svg && (
              <div role="group" aria-label={tr("Outil")} style={{ ...groupe, flex: "1 1 300px" }}>
                {seg("pipette", outil, choisirOutil, tr("Pipette / comparer"))}
                {seg("inclure", outil, choisirOutil, tr("Pinceau : inclure"))}
                {seg("exclure", outil, choisirOutil, tr("Pinceau : exclure"))}
              </div>
            )}
            {!svg && (
              <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
                <input type="checkbox" checked={voirSel} onChange={(e) => setVoirSel(e.target.checked)} style={{ accentColor: "#A855F7" }} />
                {tr("Voir la sélection")}
              </label>
            )}
          </div>
          {!svg && outil !== "pipette" && (
            <label style={{ display: "block", fontSize: 12, color: "#888", marginBottom: 8 }}>
              {tr("Taille du pinceau")} : {taille} px
              <input type="range" min={6} max={200} value={taille} onChange={(e) => setTaille(+e.target.value)} style={{ width: "100%", accentColor: "#A855F7" }} />
            </label>
          )}
          <p style={{ fontSize: 13, color: "#888", margin: "0 0 8px" }} aria-live="polite">{stat}</p>
          <div ref={zoneRef} onPointerDown={appuyer} onPointerMove={bouger} onPointerUp={relacher}
            style={{ position: "relative", lineHeight: 0, cursor: outil === "pipette" || svg ? "crosshair" : "cell", touchAction: "none", borderRadius: 8, overflow: "hidden", background: "repeating-conic-gradient(#ccc 0% 25%, #eee 0% 50%) 50% / 16px 16px" }}>
            <canvas ref={apresRef} style={{ width: "100%", height: "auto", display: "block" }} />
            <canvas ref={avantRef} aria-hidden style={{ position: "absolute", inset: 0, width: "100%", height: "100%", clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            <div aria-hidden style={{ position: "absolute", top: 0, bottom: 0, left: `${split}%`, width: 2, background: "#fff", boxShadow: "0 0 0 1px rgba(0,0,0,.4)", pointerEvents: "none" }} />
            <span style={{ position: "absolute", top: 8, left: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{tr("Avant")}</span>
            <span style={{ position: "absolute", top: 8, right: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{voirSel && !svg ? tr("Sélection") : tr("Après")}</span>
          </div>
          <input type="range" min={0} max={100} value={split} onChange={(e) => setSplit(+e.target.value)} aria-label={tr("Comparateur avant / après")} style={{ width: "100%", marginTop: 8, accentColor: "#3ddc84" }} />
          <p style={{ color: "#888", fontSize: 12, marginTop: 4 }}>
            {outil === "pipette" || svg ? tr("Glissez sur l'image pour comparer, cliquez pour prendre une couleur.") : tr("Peignez sur l'image. Le curseur ci-dessus sert à comparer.")}
            {" · "}{tr("L'image reste dans votre navigateur.")}
          </p>
        </div>
      </div>
    </div>
  );
}
