// Recolorer : remplacer une ou plusieurs couleurs d'une image par un code HEX, aperçu avant / après.
// Tout se passe dans le navigateur (aucun envoi au serveur, aucun quota), sauf la recoloration IA
// (forfaits Silver à Diamond). SVG : remplacement exact dans le code, le fichier reste vectoriel.
// PNG / JPG / WebP : moteur recolorEngine.ts, export pleine résolution dans un Web Worker.
// Options : 4 méthodes, baguette magique, pinceau inclure / exclure, vue de la sélection, simulation du
// daltonisme, TSL par famille, ambiance d'une référence, palette de marque, variantes en série, lot,
// nuancier importé + CMJN, contraste WCAG, jetons de design, annuler / rétablir, préréglages, formats d'export.
import { useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n";
import { HudButton } from "../hud/HudButton";
import { contraste, hexEnRgb } from "./colorMath";
import {
  baguette, bandesActives, bandesVides, chroma, cmjn, couleursDominantes, couleursSvg, ecart, hexValide, labDePixels,
  lireCodesHex, METHODES, nuanceProche, simulerVision, statsLab, traiter, traiterSvg,
  type Bandes, type Methode, type Nuance, type Params, type Regle, type Stats, type Vision,
} from "./recolorEngine";
import { chargerFichier, chargerImage, EXT, masquePleineTaille, MIME, nomDeBase, svgEnBlob, svgEnImage, telecharger, traiterPleineResolution, type Format } from "./recolorIO";
import { AmbiancePanel, Bloc, IaPanel, JetonsPanel, LotPanel, NuancierPanel, TslPanel, VariantesPanel } from "./RecolorPanels";
import { st } from "./recolorStyles";
import { API_URL } from "../spectra-account/account";
import { couleursOrdonnees, entrepriseActive, fusionnerDansProfil, openBrandProfile, useNoxelBrand } from "../brand/noxelBrandClient";

const APERCU_MAX = 1400; // côté maximal de l'aperçu (l'export, lui, est en pleine résolution)
const PRESETS_KEY = "spectra-recolor-presets";
const NUANCIER_KEY = "spectra-recolor-nuancier";
const nouvelleRegle = (src = "#e11d48", dst = "#3ddc84"): Regle => ({ src, dst, tol: 30, soft: 40 });
type Outil = "pipette" | "baguette" | "inclure" | "exclure";
type Preset = { nom: string; regles: Regle[]; methode: Methode; tsl?: Bandes };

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
function nettoyerBandes(v: unknown): Bandes {
  const o = v as Partial<Bandes> | null, b = bandesVides();
  const lire = (x: unknown, lim: number) => (Array.isArray(x) && x.length === 8 ? x.map((n) => (typeof n === "number" && Number.isFinite(n) ? Math.max(-lim, Math.min(lim, Math.round(n))) : 0)) : null);
  return { h: lire(o?.h, 60) ?? b.h, s: lire(o?.s, 100) ?? b.s, l: lire(o?.l, 100) ?? b.l };
}
const methodeValide = (m: unknown): Methode => (METHODES.includes(m as Methode) ? (m as Methode) : "shade");
function lirePresets(): Preset[] {
  try {
    const v = JSON.parse(localStorage.getItem(PRESETS_KEY) || "[]");
    return Array.isArray(v) ? v.flatMap((p) => {
      const regles = nettoyerRegles(p?.regles);
      return typeof p?.nom === "string" && regles.length ? [{ nom: p.nom.slice(0, 40), regles, methode: methodeValide(p.methode), tsl: nettoyerBandes(p.tsl) }] : [];
    }) : [];
  } catch { return []; }
}
function lireNuancierStocke(): Nuance[] {
  try {
    const v = JSON.parse(localStorage.getItem(NUANCIER_KEY) || "[]");
    return Array.isArray(v) ? v.filter((n) => typeof n?.nom === "string" && hexValide(n?.hex)).slice(0, 5000) : [];
  } catch { return []; }
}

// Champ HEX : on garde la saisie en cours, la couleur n'est appliquée que lorsqu'elle est valide
function ChampHex({ valeur, onValide, label }: { valeur: string; onValide: (h: string) => void; label: string }) {
  const [txt, setTxt] = useState(valeur);
  const [vue, setVue] = useState(valeur);
  // Valeur changée de l'extérieur (pipette, palette) : on l'affiche, sauf si c'est la saisie en cours
  if (vue !== valeur) { setVue(valeur); if (hexValide(txt) !== valeur) setTxt(valeur); }
  const ok = !!hexValide(txt);
  return <input aria-label={label} aria-invalid={!ok} value={txt} spellCheck={false}
    onChange={(e) => { setTxt(e.target.value); const h = hexValide(e.target.value); if (h) onValide(h); }}
    onBlur={() => { if (!ok) setTxt(valeur); }}
    style={{ ...st.champ, width: 84, fontFamily: "monospace", borderColor: ok ? "#ddd" : "#e5484d" }} />;
}

export function RecolorTool({ file, src, onUseImage }: { file: File | null; src: string | null; onUseImage?: (f: File) => void }) {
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
  const [bandes, setBandes] = useState<Bandes>(bandesVides);
  const [split, setSplit] = useState(50);
  const [stat, setStat] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);
  const [avis, setAvis] = useState<string | null>(null);
  const [exportEnCours, setExportEnCours] = useState(false);
  // Sélection : pinceau, baguette, vue
  const [outil, setOutil] = useState<Outil>("pipette");
  const [taille, setTaille] = useState(40);
  const [ajouter, setAjouter] = useState(false);
  const [voirSel, setVoirSel] = useState(false);
  const [vision, setVision] = useState<Vision>("normale");
  const [masqueVersion, setMasqueVersion] = useState(0);
  const masqueCanvas = useRef<HTMLCanvasElement | null>(null);
  const masqueRef = useRef<Uint8Array | null>(null); // null = toute l'image
  const poidsRef = useRef<Uint8Array | null>(null);
  const dernierPoint = useRef<{ x: number; y: number } | null>(null);
  const lectureMasque = useRef(0);
  // Ambiance d'une référence
  const [refUrl, setRefUrl] = useState<string | null>(null);
  const [refStats, setRefStats] = useState<Stats | null>(null);
  const [force, setForce] = useState(70);
  const [srcStats, setSrcStats] = useState<Stats | null>(null);
  // Export, palette, préréglages, nuancier, IA
  const [format, setFormat] = useState<Format>("png");
  const [qualite, setQualite] = useState(92);
  const [marque, setMarque] = useState("");
  const [presets, setPresets] = useState<Preset[]>(lirePresets);
  const [nomPreset, setNomPreset] = useState("");
  const [nuancier, setNuancierEtat] = useState<Nuance[]>(lireNuancierStocke);
  const [ia, setIa] = useState<{ url: string; blob: Blob } | null>(null);
  // Annuler / rétablir (instantanés des règles, de la méthode et des réglages TSL)
  const hist = useRef<string[]>([JSON.stringify({ regles: [nouvelleRegle()], methode: "shade", bandes: bandesVides() })]);
  const idxRef = useRef(0);
  const [idx, setIdx] = useState(0);
  const [nbHist, setNbHist] = useState(1);

  // Profil de marque NOXEL (commun aux modules) : couleurs et nuancier proposés, jamais appliqués sans clic
  const marqueNoxel = useNoxelBrand(API_URL);
  const profil = marqueNoxel.status === "ready" ? entrepriseActive(marqueNoxel.companies) : null;
  const profilActif = !!profil && profil.sharing?.spectra !== false;
  const couleursProfil = profilActif ? couleursOrdonnees(profil) : [];

  const labRef = useRef<Float32Array | null>(null);
  const svgSortieRef = useRef("");
  const glisse = useRef<{ x: number } | null>(null);

  const estSvg = !!file && (file.type === "image/svg+xml" || /\.svg$/i.test(file.name));

  const params: Params = useMemo(() => ({
    regles, methode, tsl: bandesActives(bandes) ? bandes : null,
    transfert: refStats && srcStats && !svg ? { source: srcStats, ref: refStats, force } : null,
  }), [regles, methode, bandes, refStats, srcStats, force, svg]);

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
        setSrcStats(statsLab(d.data, labRef.current));
        poidsRef.current = new Uint8Array(w * h);
        const mc = document.createElement("canvas"); mc.width = w; mc.height = h;
        const mx = mc.getContext("2d", { willReadFrequently: true })!; mx.fillStyle = "#fff"; mx.fillRect(0, 0, w, h);
        masqueCanvas.current = mc; masqueRef.current = null;
        setImg(im); setDonnees(d);
      } catch { setErreur(tr("Cette image ne peut pas être lue par le navigateur.")); }
    })();
    return () => { annule = true; };
  }, [src, file, estSvg]);

  useEffect(() => () => { if (refUrl) URL.revokeObjectURL(refUrl); }, [refUrl]);
  useEffect(() => () => { if (ia) URL.revokeObjectURL(ia.url); }, [ia]);

  const palette = useMemo(() => {
    if (svg) return couleursSvg(svg).slice(0, 24);
    // Nuances presque identiques regroupées : une pastille par couleur réelle
    const uniques: string[] = [];
    for (const h of donnees ? couleursDominantes(donnees.data, 32) : []) if (!uniques.some((u) => ecart(u, h) < 0.06)) uniques.push(h);
    return uniques.slice(0, 12);
  }, [svg, donnees]);
  const fond = palette[0] ?? null; // couleur la plus présente : le fond, le plus souvent
  const cibles = useMemo(() => [...new Set(regles.map((r) => r.dst))], [regles]);

  // Rendu de l'aperçu à chaque changement (regroupé sur une image d'animation)
  useEffect(() => {
    if (!donnees) return;
    let annule = false;
    const id = requestAnimationFrame(async () => {
      const c = apresRef.current, ctx = c?.getContext("2d"), av = avantRef.current?.getContext("2d");
      if (!c || !ctx || !av) return;
      // L'image d'origine est redessinée pour que la simulation de vision s'applique aux deux côtés
      const avant = new ImageData(new Uint8ClampedArray(donnees.data), donnees.width, donnees.height);
      simulerVision(avant.data, vision);
      av.putImageData(avant, 0, 0);
      if (svg) {
        const { out, changes } = traiterSvg(svg, params);
        svgSortieRef.current = out;
        try {
          const im = await svgEnImage(out); if (annule) return;
          ctx.clearRect(0, 0, c.width, c.height); ctx.drawImage(im, 0, 0, c.width, c.height);
          if (vision !== "normale") { const d = ctx.getImageData(0, 0, c.width, c.height); simulerVision(d.data, vision); ctx.putImageData(d, 0, 0); }
        } catch { /* SVG invalide : aperçu inchangé */ }
        setStat(changes === 1 ? tr("1 couleur remplacée dans le SVG") : tr("{n} couleurs remplacées dans le SVG", { n: changes }));
        return;
      }
      const sortie = ctx.createImageData(donnees.width, donnees.height);
      const poids = poidsRef.current;
      const { changes, visibles } = traiter(donnees.data, sortie.data, params, labRef.current, masqueRef.current, poids);
      if (voirSel && poids) {
        // Vue de la sélection : zones touchées teintées en violet, le reste assombri
        const o = sortie.data;
        for (let p = 0; p < poids.length; p++) {
          const i = p * 4, w = poids[p] / 255;
          if (w > 0) { const k = 0.55 * w; o[i] += (168 - o[i]) * k; o[i + 1] += (85 - o[i + 1]) * k; o[i + 2] += (247 - o[i + 2]) * k; }
          else { o[i] *= 0.3; o[i + 1] *= 0.3; o[i + 2] *= 0.3; }
        }
      }
      simulerVision(sortie.data, vision);
      ctx.putImageData(sortie, 0, 0);
      const pct = visibles ? (changes / visibles) * 100 : 0;
      setStat(tr("{p} % des pixels visibles recolorés", { p: pct.toFixed(1) }) + (pct > 60 ? " · " + tr("tolérance peut-être trop large") : ""));
    });
    return () => { annule = true; cancelAnimationFrame(id); };
  }, [donnees, svg, params, masqueVersion, voirSel, vision]);

  // Historique : un instantané 400 ms après le dernier changement
  useEffect(() => {
    const snap = JSON.stringify({ regles, methode, bandes });
    if (snap === hist.current[idxRef.current]) return;
    const t = setTimeout(() => {
      hist.current = hist.current.slice(0, idxRef.current + 1).concat(snap).slice(-50);
      idxRef.current = hist.current.length - 1;
      setIdx(idxRef.current); setNbHist(hist.current.length);
    }, 400);
    return () => clearTimeout(t);
  }, [regles, methode, bandes]);
  function allerA(i: number) {
    const s = JSON.parse(hist.current[i]);
    idxRef.current = i; setIdx(i);
    setRegles(s.regles); setMethode(s.methode); setBandes(s.bandes); setActive(0);
  }

  function maj(i: number, p: Partial<Regle>) { setRegles((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r))); }
  function prendreSource(hex: string) { maj(active, { src: hex }); }

  // ── Masque (pinceau, baguette) à la taille de l'aperçu ──
  function lireMasque() {
    lectureMasque.current = 0;
    const mc = masqueCanvas.current; if (!mc) return;
    const d = mc.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, mc.width, mc.height).data;
    const m = new Uint8Array(mc.width * mc.height);
    for (let p = 0; p < m.length; p++) m[p] = d[p * 4];
    masqueRef.current = m; setMasqueVersion((v) => v + 1);
  }
  function ecrireMasque(m: Uint8Array) {
    const mc = masqueCanvas.current; if (!mc) return;
    const ctx = mc.getContext("2d", { willReadFrequently: true })!, d = ctx.createImageData(mc.width, mc.height);
    for (let p = 0; p < m.length; p++) { const i = p * 4; d.data[i] = d.data[i + 1] = d.data[i + 2] = m[p]; d.data[i + 3] = 255; }
    ctx.putImageData(d, 0, 0);
    masqueRef.current = m; setMasqueVersion((v) => v + 1);
  }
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

  // Baguette magique : zone contiguë de la couleur cliquée ; elle devient aussi la source de la règle active
  function cliquerBaguette(x: number, y: number) {
    if (!donnees || !labRef.current) return;
    const d = donnees.data, i = (y * donnees.width + x) * 4;
    if (d[i + 3] === 0) return;
    const hex = "#" + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join("");
    const r = regles[active] ?? nouvelleRegle();
    const zone = baguette(labRef.current, d, donnees.width, donnees.height, x, y, r);
    const avant = masqueRef.current;
    if (ajouter && avant) for (let p = 0; p < zone.length; p++) zone[p] = Math.max(zone[p], avant[p]);
    ecrireMasque(zone);
    prendreSource(hex);
    setVoirSel(true);
    let n = 0; for (let p = 0; p < zone.length; p++) if (zone[p] > 127) n++;
    setAvis(tr("Zone sélectionnée : {p} % de l'image. Ajustez la tolérance de la règle active, puis cliquez de nouveau pour l'agrandir ou la réduire.", { p: ((n / zone.length) * 100).toFixed(1) }));
  }

  // Pointeur sur l'aperçu : pipette (clic court) ou comparateur (glisser), baguette (clic), pinceau (glisser)
  function posPct(e: React.PointerEvent) { const r = zoneRef.current!.getBoundingClientRect(); return Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)); }
  const pinceau = (outil === "inclure" || outil === "exclure") && !svg;
  function appuyer(e: React.PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    if (pinceau) { dernierPoint.current = null; peindre(e); return; }
    glisse.current = { x: e.clientX };
  }
  function bouger(e: React.PointerEvent) {
    if (pinceau) { if (e.buttons) peindre(e); return; }
    if (glisse.current && Math.abs(e.clientX - glisse.current.x) > 4) setSplit(posPct(e));
  }
  function relacher(e: React.PointerEvent) {
    dernierPoint.current = null;
    const g = glisse.current; glisse.current = null;
    if (!g || Math.abs(e.clientX - g.x) > 4 || !donnees) return;
    const r = zoneRef.current!.getBoundingClientRect();
    const x = Math.min(donnees.width - 1, Math.floor(((e.clientX - r.left) / r.width) * donnees.width));
    const y = Math.min(donnees.height - 1, Math.floor(((e.clientY - r.top) / r.height) * donnees.height));
    if (outil === "baguette" && !svg) { cliquerBaguette(x, y); return; }
    const i = (y * donnees.width + x) * 4, d = donnees.data;
    if (d[i + 3] > 0) prendreSource("#" + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join(""));
  }

  // ── Ambiance d'une référence ──
  async function choisirReference(f: File | null) {
    if (refUrl) URL.revokeObjectURL(refUrl);
    if (!f) { setRefUrl(null); setRefStats(null); return; }
    try {
      const im = await chargerFichier(f);
      const k = Math.min(1, 400 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(im.naturalWidth * k)); c.height = Math.max(1, Math.round(im.naturalHeight * k));
      const x = c.getContext("2d", { willReadFrequently: true })!; x.drawImage(im, 0, 0, c.width, c.height);
      setRefStats(statsLab(x.getImageData(0, 0, c.width, c.height).data));
      setRefUrl(URL.createObjectURL(f));
    } catch { setAvis(tr("Cette image de référence ne peut pas être lue.")); }
  }

  // ── Palette de marque : couleurs de l'image (par ordre d'importance) → couleurs de la marque (dans l'ordre collé) ──
  function associerMarque() {
    const codes = lireCodesHex(marque);
    if (!codes.length) { setAvis(tr("Collez au moins un code HEX de votre marque.")); return; }
    const sources: string[] = [];
    for (const h of (svg ? couleursSvg(svg) : donnees ? couleursDominantes(donnees.data, 24) : [])) {
      if (chroma(h) < 0.04) continue;                        // blancs, noirs et gris gardés tels quels
      if (sources.some((s) => ecart(s, h) < 0.08)) continue; // deux nuances de la même couleur = une seule règle
      sources.push(h);
      if (sources.length >= codes.length) break;
    }
    if (!sources.length) { setAvis(tr("Aucune couleur vive trouvée dans l'image : ajoutez les règles à la main.")); return; }
    setRegles(sources.map((s, i) => ({ src: s, dst: codes[i], tol: 22, soft: 40 })));
    setActive(0);
    setAvis(tr("{n} couleur(s) de l'image associée(s) à votre palette, dans l'ordre. Ajustez au besoin.", { n: sources.length }));
  }

  // ── Préréglages ──
  function sauverPresets(p: Preset[]) { setPresets(p); try { localStorage.setItem(PRESETS_KEY, JSON.stringify(p)); } catch { /* stockage indisponible */ } }
  function enregistrerPreset() {
    const nom = nomPreset.trim() || tr("Préréglage {n}", { n: presets.length + 1 });
    sauverPresets([{ nom, regles, methode, tsl: bandes }, ...presets.filter((p) => p.nom !== nom)].slice(0, 20));
    setNomPreset(""); setAvis(tr("Préréglage « {nom} » enregistré dans ce navigateur.", { nom }));
  }
  function appliquerPreset(p: Preset) { setRegles(p.regles); setMethode(p.methode); setBandes(p.tsl ?? bandesVides()); setActive(0); }
  async function importerPreset(f: File | undefined) {
    if (!f) return;
    try {
      const v = JSON.parse(await f.text());
      const r = nettoyerRegles(v?.regles);
      if (!r.length) throw new Error("vide");
      setRegles(r); setMethode(methodeValide(v.methode)); setBandes(nettoyerBandes(v.tsl)); setActive(0);
      setAvis(tr("Préréglage importé."));
    } catch { setAvis(tr("Ce fichier n'est pas un préréglage de recoloration valide.")); }
  }
  function setNuancier(l: Nuance[]) { setNuancierEtat(l); try { localStorage.setItem(NUANCIER_KEY, JSON.stringify(l)); } catch { /* trop gros ou stockage indisponible */ } }

  // ── Export ──
  const masquePlein = (W: number, H: number) => (masqueRef.current && masqueCanvas.current ? masquePleineTaille(masqueCanvas.current, W, H) : null);
  async function exporter() {
    if (!img || !file) return;
    const base = nomDeBase(file);
    if (svg && format === "svg") { telecharger(new Blob([svgSortieRef.current], { type: MIME.svg }), `${base}-recolore.svg`); return; }
    setExportEnCours(true);
    try {
      const f = format === "svg" ? "png" : format;
      const blob = svg ? await svgEnBlob(svgSortieRef.current, f, qualite)
        : await traiterPleineResolution(img, params, masquePlein(img.naturalWidth, img.naturalHeight), f, qualite);
      telecharger(blob, `${base}-recolore.${EXT[f]}`);
    } catch { setErreur(tr("L'export a échoué. Essayez avec une image plus petite.")); }
    finally { setExportEnCours(false); }
  }

  const methodeTxt: Record<Methode, string> = {
    shade: tr("La teinte change, mais chaque pixel garde sa clarté : dégradés, ombres et reflets suivent."),
    hue: tr("Seule la teinte tourne : la clarté et la saturation de chaque pixel restent celles de l'original. Le plus naturel sur les photos."),
    colorize: tr("Pour colorer un objet blanc, gris ou noir (vêtement, carrosserie, mur) : plis et ombres sont gardés. Sélectionnez l'objet avec la baguette ou le pinceau."),
    flat: tr("Chaque pixel visé prend exactement la nouvelle couleur. Idéal pour les logos et les aplats."),
  };
  const methodeNom: Record<Methode, string> = { shade: tr("Ombres et reflets"), hue: tr("Teinte seulement"), colorize: tr("Coloriser"), flat: tr("Couleur unie") };
  const seg = <T extends string>(val: T, cour: T, set: (v: T) => void, txt: string) => (
    <button key={val} type="button" aria-pressed={cour === val} onClick={() => set(val)}
      style={{ flex: 1, padding: "8px 10px", border: "none", cursor: "pointer", fontSize: 13, background: cour === val ? "#A855F7" : "transparent", color: cour === val ? "#fff" : "inherit" }}>{txt}</button>
  );
  const badge = (ok: boolean, txt: string) => (
    <span style={{ fontSize: 11, padding: "1px 6px", borderRadius: 4, marginLeft: 4, background: ok ? "rgba(61,220,132,.15)" : "rgba(229,72,77,.15)", color: ok ? "#3ddc84" : "#e5484d" }}>{ok ? "✓" : "✗"} {txt}</span>
  );
  const visions: [Vision, string][] = [["normale", tr("Vision normale")], ["protanopie", tr("Protanopie (rouge)")], ["deuteranopie", tr("Deutéranopie (vert)")], ["tritanopie", tr("Tritanopie (bleu)")], ["achromatopsie", tr("Achromatopsie (gris)")]];

  return (
    <div>
      {!src && <p style={{ color: "#888", fontSize: 14 }}>{tr("Choisissez une image ci-dessus (PNG, JPG, WebP ou SVG), puis cliquez dans l'image sur la couleur à remplacer.")}</p>}
      {erreur && <p style={{ color: "red", fontSize: 14 }}>{erreur}</p>}

      <div style={{ display: src ? "flex" : "none", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
        {/* Réglages */}
        <div style={{ flex: "0 1 360px", minWidth: 260, display: "grid", gap: 12 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <HudButton action="undo" compact disabled={idx <= 0} onClick={() => allerA(idx - 1)} title={tr("Annuler le dernier changement")} />
            <HudButton action="redo" compact disabled={idx >= nbHist - 1} onClick={() => allerA(idx + 1)} title={tr("Rétablir")} />
          </div>

          <Bloc titre={tr("Couleurs à remplacer")} ouvert>
            {regles.map((r, i) => {
              const ratio = fond && hexValide(r.dst) && ecart(fond, r.src) > 0.05 ? contraste(hexEnRgb(r.dst), hexEnRgb(fond)) : null;
              const proche = nuancier.length && hexValide(r.dst) ? nuanceProche(r.dst, nuancier) : null;
              const k = hexValide(r.dst) ? cmjn(r.dst) : null;
              return (
                <div key={i} onFocus={() => setActive(i)} onClick={() => setActive(i)}
                  style={{ padding: 12, borderRadius: 8, border: i === active ? "2px solid #A855F7" : "1px solid #ddd" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span title={tr("Couleur à remplacer")} style={{ width: 26, height: 26, borderRadius: 6, background: hexValide(r.src) ?? "#000", border: "1px solid rgba(0,0,0,.2)" }} />
                    <ChampHex label={tr("Couleur à remplacer (HEX)")} valeur={r.src} onValide={(h) => maj(i, { src: h })} />
                    <span aria-hidden style={{ color: "#888" }}>→</span>
                    <input type="color" aria-label={tr("Choisir la nouvelle couleur")} value={hexValide(r.dst) ?? "#000000"} onChange={(e) => maj(i, { dst: e.target.value })}
                      style={{ width: 30, height: 30, border: "none", padding: 0, background: "none", cursor: "pointer" }} />
                    <ChampHex label={tr("Nouvelle couleur (HEX)")} valeur={r.dst} onValide={(h) => maj(i, { dst: h })} />
                  </div>
                  <div style={{ marginTop: 10, display: "grid", gap: 6 }}>
                    <label style={{ display: "block", fontSize: 12, color: "#888" }}>
                      {tr("Tolérance")} : {r.tol} %
                      <input type="range" min={0} max={100} value={r.tol} onChange={(e) => maj(i, { tol: +e.target.value })} style={{ width: "100%", accentColor: "#3ddc84" }} />
                    </label>
                    <label style={{ display: "block", fontSize: 12, color: "#888" }}>
                      {tr("Adoucissement des bords")} : {r.soft} %
                      <input type="range" min={0} max={100} value={r.soft} onChange={(e) => maj(i, { soft: +e.target.value })} style={{ width: "100%", accentColor: "#3ddc84" }} />
                    </label>
                  </div>
                  {ratio !== null && (
                    <p style={{ ...st.petit, marginTop: 6 }}>
                      {tr("Contraste avec le fond {hex} : {r}:1", { hex: fond!, r: ratio.toFixed(2) })}
                      {badge(ratio >= 4.5, tr("texte AA"))}{badge(ratio >= 3, tr("UI / grand texte"))}
                    </p>
                  )}
                  {k && <p style={{ ...st.petit, marginTop: 4 }}>{tr("CMJN approx. : C{c} M{m} J{j} N{n}", { c: k[0], m: k[1], j: k[2], n: k[3] })}</p>}
                  {proche && (
                    <p style={{ ...st.petit, marginTop: 4, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ width: 12, height: 12, borderRadius: 3, background: proche.nuance.hex }} />
                      {tr("Nuancier : {nom} ({hex}), ΔE {de}", { nom: proche.nuance.nom, hex: proche.nuance.hex, de: (proche.de * 100).toFixed(1) })}
                      {proche.de > 0.002 && <button type="button" style={st.lien} onClick={(e) => { e.stopPropagation(); maj(i, { dst: proche.nuance.hex }); }}>{tr("Utiliser cette nuance")}</button>}
                    </p>
                  )}
                  <p style={{ margin: "8px 0 0", fontSize: 12, color: i === active ? "#A855F7" : "#888" }}>
                    {i === active ? tr("● Un clic dans l'image prend la couleur à remplacer") : tr("Cliquez ici pour activer cette couleur")}
                    {regles.length > 1 && (
                      <button type="button" onClick={(e) => { e.stopPropagation(); setRegles((rs) => rs.filter((_, j) => j !== i)); setActive(0); }}
                        style={{ ...st.lien, marginLeft: 10 }}>{tr("Retirer")}</button>
                    )}
                  </p>
                </div>
              );
            })}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <HudButton action="add-color" compact label={tr("Ajouter une couleur")} onClick={() => { setRegles((rs) => [...rs, nouvelleRegle("#2563eb", "#a855f7")]); setActive(regles.length); }} />
              <HudButton action="reset-colors" compact label={tr("Réinitialiser")} onClick={() => { setRegles([nouvelleRegle()]); setActive(0); setMethode("shade"); setBandes(bandesVides()); masqueTout("#fff"); setVoirSel(false); }} />
            </div>
            {palette.length > 0 && (
              <div>
                <p style={{ ...st.petit, marginBottom: 6 }}>{svg ? tr("Couleurs du SVG (clic = à remplacer)") : tr("Couleurs dominantes (clic = à remplacer)")}</p>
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
            <div role="group" aria-label={tr("Méthode")} style={{ ...st.groupe, flexWrap: "wrap" }}>
              {METHODES.map((m) => seg(m, methode, setMethode, methodeNom[m]))}
            </div>
            <p style={st.petit}>{methodeTxt[methode]}</p>
          </Bloc>

          <Bloc titre={tr("Recoloration IA par description")} badge="Silver → Diamond">
            <IaPanel file={file} couleurs={cibles} onResultat={(blob) => { if (ia) URL.revokeObjectURL(ia.url); setIa({ blob, url: URL.createObjectURL(blob) }); }} />
          </Bloc>

          <Bloc titre={tr("Réglages par couleur (TSL)")} badge={bandesActives(bandes) ? tr("actif") : undefined}>
            <TslPanel bandes={bandes} setBandes={setBandes} />
          </Bloc>

          {!svg && (
            <Bloc titre={tr("Ambiance d'une image de référence")} badge={refStats ? tr("actif") : undefined}>
              <AmbiancePanel refUrl={refUrl} force={force} setForce={setForce} onRef={choisirReference} />
            </Bloc>
          )}

          <Bloc titre={tr("Palette de marque")}>
            <p style={st.petit}>{tr("Collez les codes HEX de votre marque, du plus important au moins important. Les couleurs vives de l'image sont associées dans le même ordre (blancs, noirs et gris gardés).")}</p>
            {couleursProfil.length > 0 && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span style={st.petit}>{tr("Profil de marque « {nom} » :", { nom: profil!.name })}</span>
                {couleursProfil.map((h) => <span key={h} title={h} style={{ width: 18, height: 18, borderRadius: 4, background: h, border: "1px solid rgba(0,0,0,.2)" }} />)}
                <button type="button" style={st.lien} onClick={() => setMarque(couleursProfil.join(", "))}>{tr("Utiliser mes couleurs de marque")}</button>
              </div>
            )}
            {marqueNoxel.status === "ready" && !profil && <button type="button" style={{ ...st.lien, justifySelf: "start" }} onClick={openBrandProfile}>{tr("Créer mon profil de marque (couleurs, logos, polices) pour tous les modules NOXEL")}</button>}
            <textarea value={marque} onChange={(e) => setMarque(e.target.value)} rows={2} placeholder="#3ddc84, #a855f7, #0b5d63" aria-label={tr("Codes HEX de la marque")}
              style={{ ...st.champ, width: "100%", fontFamily: "monospace", resize: "vertical" }} />
            {lireCodesHex(marque).length > 0 && (
              <div style={{ display: "flex", gap: 4 }}>{lireCodesHex(marque).map((h) => <span key={h} title={h} style={{ width: 20, height: 20, borderRadius: 4, background: h, border: "1px solid rgba(0,0,0,.2)" }} />)}</div>
            )}
            <HudButton action="use-recommendation" compact label={tr("Associer à l'image")} onClick={associerMarque} disabled={!donnees} />
          </Bloc>

          <Bloc titre={tr("Variantes en série (coloris)")}>
            <VariantesPanel params={params} regleActive={active} donnees={donnees} lab={() => labRef.current} masque={() => masqueRef.current}
              masquePlein={masquePlein} svg={svg} img={img} file={file} format={format} qualite={qualite} />
          </Bloc>

          <Bloc titre={tr("Recolorer plusieurs images (lot)")}>
            <LotPanel params={{ ...params, transfert: null }} format={format} qualite={qualite} />
          </Bloc>

          <Bloc titre={tr("Nuancier (imprimeur, client)")} badge={nuancier.length ? String(nuancier.length) : undefined}>
            {profilActif && (profil!.kit?.swatches?.length ?? 0) > 0 && (
              <button type="button" style={{ ...st.lien, justifySelf: "start" }} onClick={() => setNuancier(profil!.kit!.swatches.map((x) => ({ nom: x.name, hex: x.hex })))}>{tr("Utiliser le nuancier de mon profil de marque ({n} couleurs)", { n: profil!.kit!.swatches.length })}</button>
            )}
            <NuancierPanel lib={nuancier} setLib={setNuancier} />
          </Bloc>

          <Bloc titre={tr("Jetons de design (CSS, JSON, Tailwind)")}>
            <JetonsPanel couleurs={cibles} />
            {marqueNoxel.status === "ready" && (profil
              ? <button type="button" style={{ ...st.lien, justifySelf: "start" }} disabled={profil.role === "viewer"} onClick={async () => setAvis(await fusionnerDansProfil(API_URL, profil.id, { kit: { colors: cibles.map((hex) => ({ role: "other", hex })) } }) ? tr("Couleurs ajoutées à votre profil de marque « {nom} ».", { nom: profil.name }) : tr("Le profil de marque est indisponible pour le moment."))}>{tr("Enregistrer ces couleurs dans mon profil de marque")}</button>
              : <button type="button" style={{ ...st.lien, justifySelf: "start" }} onClick={openBrandProfile}>{tr("Créer mon profil de marque")}</button>)}
          </Bloc>

          <Bloc titre={tr("Préréglages")}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input value={nomPreset} onChange={(e) => setNomPreset(e.target.value)} placeholder={tr("Nom (ex. : Client A)")} aria-label={tr("Nom du préréglage")} maxLength={40}
                style={{ ...st.champ, width: 150 }} />
              <HudButton action="save-recipe" compact label={tr("Enregistrer")} onClick={enregistrerPreset} />
            </div>
            {presets.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {presets.map((p) => (
                  <span key={p.nom} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 8px", border: "1px solid #ddd", borderRadius: 6, fontSize: 13 }}>
                    <button type="button" onClick={() => appliquerPreset(p)} style={{ ...st.lien, color: "inherit", textDecoration: "none", display: "inline-flex", gap: 4, alignItems: "center" }}>
                      {p.regles.slice(0, 4).map((r, j) => <span key={j} style={{ width: 10, height: 10, borderRadius: 2, background: r.dst }} />)}
                      {p.nom}
                    </button>
                    <button type="button" aria-label={tr("Supprimer {nom}", { nom: p.nom })} onClick={() => sauverPresets(presets.filter((x) => x !== p))} style={{ ...st.lien, textDecoration: "none" }}>×</button>
                  </span>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              <button type="button" style={st.lien} onClick={() => telecharger(new Blob([JSON.stringify({ app: "noxel-spectra-recolor", version: 2, regles, methode, tsl: bandes }, null, 2)], { type: "application/json" }), "recolor-preset.json")}>{tr("Exporter en .json")}</button>
              <button type="button" style={st.lien} onClick={() => importRef.current?.click()}>{tr("Importer un .json")}</button>
              <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={(e) => { importerPreset(e.target.files?.[0]); e.target.value = ""; }} />
            </div>
            <p style={st.petit}>{tr("Les préréglages restent dans ce navigateur. Le fichier .json se partage avec votre équipe.")}</p>
          </Bloc>

          <Bloc titre={tr("Export")} ouvert>
            <div role="group" aria-label={tr("Format")} style={st.groupe}>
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
              <p style={{ ...st.petit, marginTop: 6 }}>
                {format === "svg" ? tr("Export SVG : le fichier reste vectoriel.")
                  : img ? tr("Export en pleine résolution ({w} × {h} px).", { w: img.naturalWidth, h: img.naturalHeight }) : ""}
                {format === "jpeg" ? " " + tr("Le JPG n'a pas de transparence : fond blanc.") : ""}
              </p>
            </div>
          </Bloc>
          {avis && <p role="status" style={{ ...st.petit, color: "#3ddc84" }}>{avis}</p>}
        </div>

        {/* Aperçu avant / après */}
        <div style={{ flex: "1 1 420px", maxWidth: 760 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
            {!svg && (
              <div role="group" aria-label={tr("Outil")} style={{ ...st.groupe, flex: "1 1 340px", flexWrap: "wrap" }}>
                {seg("pipette", outil, choisirOutil, tr("Pipette / comparer"))}
                {seg("baguette", outil, choisirOutil, tr("Baguette magique"))}
                {seg("inclure", outil, choisirOutil, tr("Pinceau : inclure"))}
                {seg("exclure", outil, choisirOutil, tr("Pinceau : exclure"))}
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
            {!svg && (
              <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
                <input type="checkbox" checked={voirSel} onChange={(e) => setVoirSel(e.target.checked)} style={{ accentColor: "#A855F7" }} />
                {tr("Voir la sélection")}
              </label>
            )}
            {outil === "baguette" && !svg && (
              <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
                <input type="checkbox" checked={ajouter} onChange={(e) => setAjouter(e.target.checked)} style={{ accentColor: "#A855F7" }} />
                {tr("Ajouter à la zone")}
              </label>
            )}
            <label style={{ fontSize: 13, display: "flex", gap: 6, alignItems: "center" }}>
              {tr("Vision")}
              <select value={vision} onChange={(e) => setVision(e.target.value as Vision)} aria-label={tr("Simulation de la vision des couleurs")} style={{ ...st.champ, padding: "4px 6px" }}>
                {visions.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
              </select>
            </label>
            {!svg && (
              <span style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <button type="button" style={st.lien} onClick={() => masqueTout("#fff")}>{tr("Toute l'image")}</button>
                <button type="button" style={st.lien} onClick={() => { masqueTout("#000"); choisirOutil("inclure"); }}>{tr("Rien (peindre ce qu'il faut inclure)")}</button>
                <button type="button" style={st.lien} onClick={() => masqueTout("inverser")}>{tr("Inverser la zone")}</button>
              </span>
            )}
          </div>
          {pinceau && (
            <label style={{ display: "block", fontSize: 12, color: "#888", marginBottom: 8 }}>
              {tr("Taille du pinceau")} : {taille} px
              <input type="range" min={6} max={200} value={taille} onChange={(e) => setTaille(+e.target.value)} style={{ width: "100%", accentColor: "#A855F7" }} />
            </label>
          )}
          <p style={{ fontSize: 13, color: "#888", margin: "0 0 8px" }} aria-live="polite">{stat}{vision !== "normale" ? " · " + tr("simulation : {v}", { v: visions.find((x) => x[0] === vision)![1] }) : ""}</p>
          <div ref={zoneRef} onPointerDown={appuyer} onPointerMove={bouger} onPointerUp={relacher}
            style={{ position: "relative", lineHeight: 0, cursor: pinceau ? "cell" : "crosshair", touchAction: "none", borderRadius: 8, overflow: "hidden", background: "repeating-conic-gradient(#ccc 0% 25%, #eee 0% 50%) 50% / 16px 16px" }}>
            <canvas ref={apresRef} style={{ width: "100%", height: "auto", display: "block" }} />
            <canvas ref={avantRef} aria-hidden style={{ position: "absolute", inset: 0, width: "100%", height: "100%", clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            <div aria-hidden style={{ position: "absolute", top: 0, bottom: 0, left: `${split}%`, width: 2, background: "#fff", boxShadow: "0 0 0 1px rgba(0,0,0,.4)", pointerEvents: "none" }} />
            <span style={{ position: "absolute", top: 8, left: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{tr("Avant")}</span>
            <span style={{ position: "absolute", top: 8, right: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{voirSel && !svg ? tr("Sélection") : tr("Après")}</span>
          </div>
          <input type="range" min={0} max={100} value={split} onChange={(e) => setSplit(+e.target.value)} aria-label={tr("Comparateur avant / après")} style={{ width: "100%", marginTop: 8, accentColor: "#3ddc84" }} />
          <p style={{ color: "#888", fontSize: 12, marginTop: 4 }}>
            {pinceau ? tr("Peignez sur l'image. Le curseur ci-dessus sert à comparer.")
              : outil === "baguette" && !svg ? tr("Cliquez sur une zone : seule la partie touchée par le clic est sélectionnée. Le curseur ci-dessus sert à comparer.")
                : tr("Glissez sur l'image pour comparer, cliquez pour prendre une couleur.")}
            {" · "}{tr("L'image reste dans votre navigateur.")}
          </p>

          {ia && (
            <div style={{ marginTop: 16, padding: 12, border: "1px solid #A855F7", borderRadius: 8 }}>
              <p style={{ margin: "0 0 8px", fontSize: 14, fontWeight: 600 }}>{tr("Résultat de l'IA")}</p>
              <img src={ia.url} alt={tr("Image recolorée par l'IA")} style={{ width: "100%", borderRadius: 6 }} />
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                <HudButton action="download-result" compact onClick={() => telecharger(ia.blob, `${nomDeBase(file)}-recolore-ia.${ia.blob.type.includes("png") ? "png" : "jpg"}`)} />
                {onUseImage && <HudButton action="continue" compact label={tr("Continuer avec ce résultat")} onClick={() => onUseImage(new File([ia.blob], `${nomDeBase(file)}-ia.${ia.blob.type.includes("png") ? "png" : "jpg"}`, { type: ia.blob.type }))} />}
              </div>
              <p style={{ ...st.petit, marginTop: 6 }}>{tr("« Continuer » charge ce résultat comme image de travail : vous pouvez ensuite ajuster les couleurs exactes avec les règles.")}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
