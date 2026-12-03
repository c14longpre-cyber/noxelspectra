// Recolorer : remplacer une ou plusieurs couleurs d'une image par un code HEX, aperçu avant / après.
// Tout se passe dans le navigateur (aucun envoi au serveur, aucun quota). SVG : remplacement exact dans le code,
// le fichier reste vectoriel. PNG / JPG / WebP : recoloration pixel par pixel (moteur recolorEngine.ts),
// export pleine résolution dans un Web Worker.
import { useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n";
import { HudButton } from "../hud/HudButton";
import { couleursDominantes, couleursSvg, hexValide, labDePixels, recolorer, recolorerSvg, type Methode, type Regle } from "./recolorEngine";

const APERCU_MAX = 1400; // côté maximal de l'aperçu (l'export, lui, est en pleine résolution)
const nouvelleRegle = (src = "#e11d48", dst = "#3ddc84"): Regle => ({ src, dst, tol: 30, soft: 40 });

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

export function RecolorTool({ file, src }: { file: File | null; src: string | null }) {
  const avantRef = useRef<HTMLCanvasElement>(null);
  const apresRef = useRef<HTMLCanvasElement>(null);
  const zoneRef = useRef<HTMLDivElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [donnees, setDonnees] = useState<ImageData | null>(null);
  const [regles, setRegles] = useState<Regle[]>([nouvelleRegle()]);
  const [active, setActive] = useState(0);
  const [methode, setMethode] = useState<Methode>("shade");
  const [split, setSplit] = useState(50);
  const [stat, setStat] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);
  const [exportEnCours, setExportEnCours] = useState(false);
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
        if (estSvg && file) { const t = await file.text(); if (annule) return; setSvg(t); im = await svgEnImage(t); }
        else im = await chargerImage(src);
        if (annule) return;
        const W = im.naturalWidth, H = im.naturalHeight, k = Math.min(1, APERCU_MAX / Math.max(W, H));
        const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
        for (const c of [avantRef.current, apresRef.current]) if (c) { c.width = w; c.height = h; }
        const ctx = avantRef.current?.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h); ctx.drawImage(im, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h);
        labRef.current = labDePixels(d.data);
        setImg(im); setDonnees(d);
      } catch { setErreur(tr("Cette image ne peut pas être lue par le navigateur.")); }
    })();
    return () => { annule = true; };
  }, [src, file, estSvg]);

  const palette = useMemo(() => {
    if (svg) return couleursSvg(svg).slice(0, 24);
    return donnees ? couleursDominantes(donnees.data) : [];
  }, [svg, donnees]);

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
      const { changes, visibles } = recolorer(donnees.data, sortie.data, regles, methode, labRef.current);
      ctx.putImageData(sortie, 0, 0);
      const pct = visibles ? (changes / visibles) * 100 : 0;
      setStat(tr("{p} % des pixels visibles recolorés", { p: pct.toFixed(1) }) + (pct > 60 ? " · " + tr("tolérance peut-être trop large") : ""));
    });
    return () => { annule = true; cancelAnimationFrame(id); };
  }, [donnees, svg, regles, methode]);

  function maj(i: number, p: Partial<Regle>) { setRegles((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r))); }
  function prendreSource(hex: string) { maj(active, { src: hex }); }

  // Clic court dans l'image = pipette (couleur de l'original) ; glisser = comparateur
  function posPct(e: React.PointerEvent) { const r = zoneRef.current!.getBoundingClientRect(); return Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)); }
  function relacher(e: React.PointerEvent) {
    const g = glisse.current; glisse.current = null;
    if (!g || Math.abs(e.clientX - g.x) > 4 || !donnees) return;
    const r = zoneRef.current!.getBoundingClientRect();
    const x = Math.min(donnees.width - 1, Math.floor(((e.clientX - r.left) / r.width) * donnees.width));
    const y = Math.min(donnees.height - 1, Math.floor(((e.clientY - r.top) / r.height) * donnees.height));
    const i = (y * donnees.width + x) * 4, d = donnees.data;
    if (d[i + 3] > 0) prendreSource("#" + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join(""));
  }

  async function exporter() {
    if (!img || !file) return;
    const base = file.name.replace(/\.[^.]+$/, "") || "image";
    if (svg) { telecharger(new Blob([svgSortieRef.current], { type: "image/svg+xml" }), `${base}-recolore.svg`); return; }
    setExportEnCours(true);
    try {
      const W = img.naturalWidth, H = img.naturalHeight;
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, W, H);
      const worker = new Worker(new URL("./recolor.worker.ts", import.meta.url), { type: "module" });
      const buf: ArrayBuffer = await new Promise((res, rej) => {
        worker.onmessage = (e) => res(e.data.buf);
        worker.onerror = rej;
        worker.postMessage({ buf: d.data.buffer, regles, methode }, [d.data.buffer]);
      });
      worker.terminate();
      ctx.putImageData(new ImageData(new Uint8ClampedArray(buf), W, H), 0, 0);
      const jpg = /jpe?g/i.test(file.type);
      const blob: Blob | null = await new Promise((res) => c.toBlob(res, jpg ? "image/jpeg" : "image/png", 0.95));
      if (!blob) throw new Error("toBlob");
      telecharger(blob, `${base}-recolore.${jpg ? "jpg" : "png"}`);
    } catch { setErreur(tr("L'export a échoué. Essayez avec une image plus petite.")); }
    finally { setExportEnCours(false); }
  }

  const champ: React.CSSProperties = { width: 84, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", fontFamily: "monospace", fontSize: 13, background: "#fff", color: "#111" };
  const segBtn = (m: Methode, txt: string) => (
    <button type="button" aria-pressed={methode === m} onClick={() => setMethode(m)}
      style={{ flex: 1, padding: "8px 10px", border: "none", cursor: "pointer", fontSize: 13, background: methode === m ? "#A855F7" : "transparent", color: methode === m ? "#fff" : "inherit" }}>{txt}</button>
  );

  return (
    <div>
      {!src && <p style={{ color: "#888", fontSize: 14 }}>{tr("Choisissez une image ci-dessus (PNG, JPG, WebP ou SVG), puis cliquez dans l'image sur la couleur à remplacer.")}</p>}
      {erreur && <p style={{ color: "red", fontSize: 14 }}>{erreur}</p>}

      <div style={{ display: src ? "flex" : "none", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
        {/* Réglages */}
        <div style={{ flex: "0 1 320px", minWidth: 260, display: "grid", gap: 12 }}>
          {regles.map((r, i) => (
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
              <p style={{ margin: "8px 0 0", fontSize: 12, color: i === active ? "#A855F7" : "#888" }}>
                {i === active ? tr("● Un clic dans l'image prend la couleur à remplacer") : tr("Cliquez ici pour activer cette couleur")}
                {regles.length > 1 && (
                  <button type="button" onClick={(e) => { e.stopPropagation(); setRegles((rs) => rs.filter((_, j) => j !== i)); setActive(0); }}
                    style={{ marginLeft: 10, background: "none", border: "none", color: "#A855F7", cursor: "pointer", fontSize: 12, textDecoration: "underline" }}>{tr("Retirer")}</button>
                )}
              </p>
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <HudButton action="add-color" compact label={tr("Ajouter une couleur")} onClick={() => { setRegles((rs) => [...rs, nouvelleRegle("#2563eb", "#a855f7")]); setActive(regles.length); }} />
            <HudButton action="reset-colors" compact label={tr("Réinitialiser")} onClick={() => { setRegles([nouvelleRegle()]); setActive(0); setMethode("shade"); }} />
          </div>

          {palette.length > 0 && (
            <div>
              <p style={{ fontSize: 12, color: "#888", margin: "0 0 6px" }}>{svg ? tr("Couleurs du SVG (clic = à remplacer)") : tr("Couleurs dominantes (clic = à remplacer)")}</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {palette.map((h) => (
                  <button key={h} type="button" title={h} aria-label={tr("Remplacer {hex}", { hex: h })} onClick={() => prendreSource(h)}
                    style={{ width: 26, height: 26, borderRadius: 6, background: h, border: "1px solid rgba(0,0,0,.2)", cursor: "pointer", padding: 0 }} />
                ))}
              </div>
            </div>
          )}

          <div>
            <div role="group" aria-label={tr("Méthode")} style={{ display: "flex", border: "1px solid #ddd", borderRadius: 8, overflow: "hidden" }}>
              {segBtn("shade", tr("Garder ombres et reflets"))}
              {segBtn("flat", tr("Couleur unie"))}
            </div>
            <p style={{ fontSize: 12, color: "#888", margin: "6px 0 0" }}>
              {methode === "shade"
                ? tr("La teinte change, mais chaque pixel garde sa clarté : dégradés, ombres et reflets suivent.")
                : tr("Chaque pixel visé prend exactement la nouvelle couleur. Idéal pour les logos et les aplats.")}
            </p>
          </div>

          <div>
            <HudButton action="download-result" compact busy={exportEnCours} disabled={!donnees} onClick={exporter} />
            <p style={{ fontSize: 12, color: "#888", margin: "6px 0 0" }}>
              {svg ? tr("Export SVG : le fichier reste vectoriel.") : img ? tr("Export en pleine résolution ({w} × {h} px).", { w: img.naturalWidth, h: img.naturalHeight }) : ""}
            </p>
          </div>
        </div>

        {/* Aperçu avant / après */}
        <div style={{ flex: "1 1 420px", maxWidth: 760 }}>
          <p style={{ fontSize: 13, color: "#888", margin: "0 0 8px" }} aria-live="polite">{stat}</p>
          <div ref={zoneRef}
            onPointerDown={(e) => { glisse.current = { x: e.clientX }; (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId); }}
            onPointerMove={(e) => { if (glisse.current && Math.abs(e.clientX - glisse.current.x) > 4) setSplit(posPct(e)); }}
            onPointerUp={relacher}
            style={{ position: "relative", lineHeight: 0, cursor: "crosshair", touchAction: "none", borderRadius: 8, overflow: "hidden", background: "repeating-conic-gradient(#ccc 0% 25%, #eee 0% 50%) 50% / 16px 16px" }}>
            <canvas ref={apresRef} style={{ width: "100%", height: "auto", display: "block" }} />
            <canvas ref={avantRef} aria-hidden style={{ position: "absolute", inset: 0, width: "100%", height: "100%", clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            <div aria-hidden style={{ position: "absolute", top: 0, bottom: 0, left: `${split}%`, width: 2, background: "#fff", boxShadow: "0 0 0 1px rgba(0,0,0,.4)", pointerEvents: "none" }} />
            <span style={{ position: "absolute", top: 8, left: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{tr("Avant")}</span>
            <span style={{ position: "absolute", top: 8, right: 8, fontSize: 12, lineHeight: 1.3, background: "rgba(0,0,0,.65)", color: "#fff", padding: "2px 8px", borderRadius: 6, pointerEvents: "none" }}>{tr("Après")}</span>
          </div>
          <input type="range" min={0} max={100} value={split} onChange={(e) => setSplit(+e.target.value)} aria-label={tr("Comparateur avant / après")} style={{ width: "100%", marginTop: 8, accentColor: "#3ddc84" }} />
          <p style={{ color: "#888", fontSize: 12, marginTop: 4 }}>{tr("Glissez sur l'image pour comparer, cliquez pour prendre une couleur.")}{" · "}{tr("L'image reste dans votre navigateur.")}</p>
        </div>
      </div>
    </div>
  );
}
