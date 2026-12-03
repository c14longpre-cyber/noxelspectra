// Panneaux avancés de l'onglet Recolorer : TSL par couleur, ambiance d'une référence, variantes en série,
// lot, nuancier importé, jetons de design, recoloration IA (forfaits Silver à Diamond).
import { useEffect, useRef, useState } from "react";
import JSZip from "jszip";
import { tr } from "../../i18n";
import { HudButton } from "../hud/HudButton";
import { API_URL, apiFetch, lireErreur, openLogin, openPricing, rafraichirCompte, useAccount } from "../spectra-account/account";
import { BANDES_HEX, BANDES_NOMS, bandesVides, lireCodesHex, lireNuancier, traiter, traiterSvg, type Bandes, type Nuance, type Params } from "./recolorEngine";
import { st } from "./recolorStyles";
import { chargerFichier, EXT, nomDeBase, svgEnBlob, telecharger, traiterPleineResolution, type Format } from "./recolorIO";


export function Bloc({ titre, ouvert = false, badge, children }: { titre: string; ouvert?: boolean; badge?: string; children: React.ReactNode }) {
  return (
    <details open={ouvert} style={{ border: "1px solid #ddd", borderRadius: 8, padding: "8px 12px" }}>
      <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 600, padding: "4px 0" }}>
        {titre}
        {badge && <span style={{ marginLeft: 8, fontSize: 11, padding: "1px 6px", borderRadius: 4, background: "rgba(168,85,247,.15)", color: "#A855F7", fontWeight: 500 }}>{badge}</span>}
      </summary>
      <div style={{ marginTop: 8, display: "grid", gap: 10 }}>{children}</div>
    </details>
  );
}

export function Curseur({ label, valeur, min, max, unite = "", onChange, couleur = "#3ddc84" }: { label: string; valeur: number; min: number; max: number; unite?: string; onChange: (v: number) => void; couleur?: string }) {
  return (
    <label style={{ display: "block", fontSize: 12, color: "#888" }}>
      {label} : {valeur > 0 && min < 0 ? "+" : ""}{valeur}{unite}
      <input type="range" min={min} max={max} value={valeur} onChange={(e) => onChange(+e.target.value)} onDoubleClick={() => onChange(min < 0 ? 0 : valeur)}
        style={{ width: "100%", accentColor: couleur }} />
    </label>
  );
}

// ── TSL par famille de couleurs ──
export function TslPanel({ bandes, setBandes }: { bandes: Bandes; setBandes: (b: Bandes) => void }) {
  const [bande, setBande] = useState(0);
  const maj = (k: keyof Bandes, v: number) => setBandes({ ...bandes, [k]: bandes[k].map((x, i) => (i === bande ? v : x)) });
  return (
    <>
      <p style={st.petit}>{tr("Ajustez chaque famille de couleurs sans rien sélectionner : teinte, saturation et luminance. Les gris ne bougent pas. Double-clic sur un curseur = remise à zéro.")}</p>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="group" aria-label={tr("Famille de couleurs")}>
        {BANDES_NOMS.map((n, i) => {
          const modif = bandes.h[i] || bandes.s[i] || bandes.l[i];
          return (
            <button key={n} type="button" aria-pressed={bande === i} onClick={() => setBande(i)} title={tr(n)}
              style={{ width: 30, height: 30, borderRadius: "50%", background: BANDES_HEX[i], cursor: "pointer", border: bande === i ? "3px solid #fff" : "1px solid rgba(0,0,0,.2)", boxShadow: bande === i ? "0 0 0 2px #A855F7" : "none", position: "relative" }}>
              {modif ? <span aria-hidden style={{ position: "absolute", top: -3, right: -3, width: 9, height: 9, borderRadius: "50%", background: "#A855F7" }} /> : null}
            </button>
          );
        })}
      </div>
      <p style={{ ...st.petit, color: "inherit", fontWeight: 600 }}>{tr(BANDES_NOMS[bande])}</p>
      <Curseur label={tr("Teinte")} valeur={bandes.h[bande]} min={-60} max={60} unite="°" onChange={(v) => maj("h", v)} />
      <Curseur label={tr("Saturation")} valeur={bandes.s[bande]} min={-100} max={100} unite=" %" onChange={(v) => maj("s", v)} />
      <Curseur label={tr("Luminance")} valeur={bandes.l[bande]} min={-100} max={100} unite=" %" onChange={(v) => maj("l", v)} />
      <button type="button" style={st.lien} onClick={() => setBandes(bandesVides())}>{tr("Remettre les 8 familles à zéro")}</button>
    </>
  );
}

// ── Ambiance d'une image de référence ──
export function AmbiancePanel({ refUrl, force, setForce, onRef }: { refUrl: string | null; force: number; setForce: (v: number) => void; onRef: (f: File | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <p style={st.petit}>{tr("Donnez une image de référence (photo, campagne, palette) : l'image prend son ambiance de couleurs et de lumière. Les couleurs remplacées par vos règles restent exactes.")}</p>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        {refUrl && <img src={refUrl} alt={tr("Image de référence")} style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6, border: "1px solid #ddd" }} />}
        <HudButton action="choose-file" compact label={refUrl ? tr("Changer la référence") : tr("Choisir une référence")} onClick={() => input.current?.click()} />
        {refUrl && <button type="button" style={st.lien} onClick={() => onRef(null)}>{tr("Retirer")}</button>}
        <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { onRef(e.target.files?.[0] ?? null); e.target.value = ""; }} />
      </div>
      {refUrl && <Curseur label={tr("Intensité")} valeur={force} min={0} max={100} unite=" %" onChange={setForce} />}
    </>
  );
}

// ── Variantes en série (coloris) ──
type Apercu = { hex: string; url: string };
export function VariantesPanel(p: {
  params: Params; regleActive: number; donnees: ImageData | null; lab: () => Float32Array | null; masque: () => Uint8Array | null;
  masquePlein: (W: number, H: number) => Uint8Array | null; svg: string | null; img: HTMLImageElement | null; file: File | null; format: Format; qualite: number;
}) {
  const [liste, setListe] = useState("#1e3a8a, #b91c1c, #15803d, #f59e0b, #111827, #f5f5f4");
  const [apercus, setApercus] = useState<Apercu[]>([]);
  const [prog, setProg] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const couleurs = lireCodesHex(liste).slice(0, 24);
  const regle = p.params.regles[p.regleActive];
  const avec = (hex: string): Params => ({ ...p.params, regles: p.params.regles.map((r, i) => (i === p.regleActive ? { ...r, dst: hex } : r)) });

  useEffect(() => () => apercus.forEach((a) => URL.revokeObjectURL(a.url)), [apercus]);

  async function generer() {
    if (!regle || !couleurs.length) return;
    setMsg(null);
    const out: Apercu[] = [];
    for (const hex of couleurs) {
      let blob: Blob;
      if (p.svg) blob = new Blob([traiterSvg(p.svg, avec(hex)).out], { type: "image/svg+xml" });
      else {
        const d = p.donnees!;
        const c = document.createElement("canvas"); c.width = d.width; c.height = d.height;
        const sortie = new ImageData(d.width, d.height);
        traiter(d.data, sortie.data, avec(hex), p.lab(), p.masque());
        c.getContext("2d")!.putImageData(sortie, 0, 0);
        blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.8));
      }
      out.push({ hex, url: URL.createObjectURL(blob) });
    }
    setApercus(out);
  }

  async function zip() {
    if (!regle || !couleurs.length || !p.img) return;
    setProg(0); setMsg(null);
    try {
      const z = new JSZip(), base = nomDeBase(p.file);
      for (let i = 0; i < couleurs.length; i++) {
        const hex = couleurs[i], nom = `${base}-${hex.slice(1)}`;
        if (p.svg) {
          const t = traiterSvg(p.svg, avec(hex)).out;
          z.file(`${nom}.${p.format === "svg" ? "svg" : EXT[p.format]}`, p.format === "svg" ? t : await svgEnBlob(t, p.format, p.qualite));
        } else {
          const f = p.format === "svg" ? "png" : p.format;
          z.file(`${nom}.${EXT[f]}`, await traiterPleineResolution(p.img, avec(hex), p.masquePlein(p.img.naturalWidth, p.img.naturalHeight), f, p.qualite));
        }
        setProg(Math.round(((i + 1) / couleurs.length) * 100));
      }
      telecharger(await z.generateAsync({ type: "blob" }), `${base}-variantes.zip`);
    } catch { setMsg(tr("La création du .zip a échoué. Essayez avec moins de couleurs.")); }
    finally { setProg(null); }
  }

  return (
    <>
      <p style={st.petit}>{tr("Une image, plusieurs coloris d'un coup (fiche produit, déclinaisons) : la règle active est appliquée avec chaque couleur de la liste, avec la même tolérance, la même méthode et la même zone.")}</p>
      <textarea value={liste} onChange={(e) => setListe(e.target.value)} rows={2} aria-label={tr("Couleurs des variantes (HEX)")}
        style={{ ...st.champ, width: "100%", fontFamily: "monospace", resize: "vertical" }} />
      <p style={st.petit}>{tr("{n} coloris · règle active : {src} → (chaque couleur)", { n: couleurs.length, src: regle?.src ?? "—" })}</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <HudButton action="history-step" compact label={tr("Voir les variantes")} onClick={generer} disabled={!couleurs.length || (!p.donnees && !p.svg)} />
        <HudButton action="download-batch" compact label={tr("Tout télécharger (.zip)")} busy={prog !== null} progress={prog ?? undefined} onClick={zip} disabled={!couleurs.length || !p.img} />
      </div>
      {msg && <p style={{ ...st.petit, color: "#e5484d" }}>{msg}</p>}
      {apercus.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(90px, 1fr))", gap: 8 }}>
          {apercus.map((a) => (
            <figure key={a.hex} style={{ margin: 0 }}>
              <img src={a.url} alt={a.hex} style={{ width: "100%", borderRadius: 6, border: "1px solid #ddd", background: "repeating-conic-gradient(#ccc 0% 25%, #eee 0% 50%) 50% / 12px 12px" }} />
              <figcaption style={{ ...st.petit, fontFamily: "monospace", display: "flex", alignItems: "center", gap: 4 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: a.hex }} />{a.hex}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </>
  );
}

// ── Lot : mêmes réglages sur plusieurs fichiers ──
export function LotPanel({ params, format, qualite }: { params: Params; format: Format; qualite: number }) {
  const input = useRef<HTMLInputElement>(null);
  const [fichiers, setFichiers] = useState<File[]>([]);
  const [prog, setProg] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const MAX = 50;
  async function lancer() {
    setProg(0); setMsg(null);
    const z = new JSZip(); let ok = 0;
    for (let i = 0; i < fichiers.length; i++) {
      const f = fichiers[i], base = nomDeBase(f);
      try {
        if (f.type === "image/svg+xml" || /\.svg$/i.test(f.name)) z.file(`${base}-recolore.svg`, traiterSvg(await f.text(), params).out);
        else {
          const fmt = format === "svg" ? "png" : format;
          z.file(`${base}-recolore.${EXT[fmt]}`, await traiterPleineResolution(await chargerFichier(f), params, null, fmt, qualite));
        }
        ok++;
      } catch { /* fichier illisible : ignoré, signalé plus bas */ }
      setProg(Math.round(((i + 1) / fichiers.length) * 100));
    }
    if (ok) telecharger(await z.generateAsync({ type: "blob" }), "recoloration-lot.zip");
    setMsg(ok === fichiers.length ? tr("{n} image(s) recolorée(s).", { n: ok }) : tr("{ok} sur {n} image(s) recolorée(s) ; les autres sont illisibles.", { ok, n: fichiers.length }));
    setProg(null);
  }
  return (
    <>
      <p style={st.petit}>{tr("Appliquez les règles, la méthode et les réglages TSL actuels à plusieurs images (la zone au pinceau ne s'applique qu'à l'image en cours). Tout reste dans votre navigateur.")}</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <HudButton action="choose-files" compact onClick={() => input.current?.click()} />
        <input ref={input} type="file" accept="image/*" multiple hidden onChange={(e) => { setFichiers([...(e.target.files ?? [])].slice(0, MAX)); setMsg(null); e.target.value = ""; }} />
        {fichiers.length > 0 && <span style={st.petit}>{tr("{n} fichier(s) choisi(s)", { n: fichiers.length })}</span>}
      </div>
      <HudButton action="process-batch" compact label={tr("Recolorer le lot (.zip)")} busy={prog !== null} progress={prog ?? undefined} disabled={!fichiers.length} onClick={lancer} />
      <p style={st.petit}>{tr("{max} images au plus par lot.", { max: MAX })}</p>
      {msg && <p style={{ ...st.petit, color: "#3ddc84" }}>{msg}</p>}
    </>
  );
}

// ── Nuancier importé (bibliothèque de couleurs du client) ──
export function NuancierPanel({ lib, setLib }: { lib: Nuance[]; setLib: (l: Nuance[]) => void }) {
  const [txt, setTxt] = useState("");
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <p style={st.petit}>{tr("Importez le nuancier de votre client ou de votre imprimeur (une couleur par ligne : « nom ; #hex », ou un fichier .csv / .txt). Chaque nouvelle couleur affiche la nuance la plus proche. Les nuanciers Pantone et RAL sont protégés : SPECTRA ne les fournit pas, utilisez la liste à laquelle vous avez accès.")}</p>
      <textarea value={txt} onChange={(e) => setTxt(e.target.value)} rows={3} placeholder={"Vert NOXEL ; #3ddc84\nViolet NOXEL ; #a855f7"} aria-label={tr("Nuancier (nom ; #hex)")}
        style={{ ...st.champ, width: "100%", fontFamily: "monospace", resize: "vertical" }} />
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        <HudButton action="ok" compact label={tr("Utiliser ce nuancier")} disabled={!lireNuancier(txt).length} onClick={() => setLib(lireNuancier(txt))} />
        <button type="button" style={st.lien} onClick={() => input.current?.click()}>{tr("Importer un fichier")}</button>
        <input ref={input} type="file" accept=".csv,.txt,text/plain,text/csv" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (f) { const t = await f.text(); setTxt(t); setLib(lireNuancier(t)); } e.target.value = ""; }} />
        {lib.length > 0 && <button type="button" style={st.lien} onClick={() => setLib([])}>{tr("Retirer le nuancier")}</button>}
      </div>
      <p style={st.petit}>{lib.length ? tr("Nuancier actif : {n} couleur(s).", { n: lib.length }) : tr("Aucun nuancier actif.")}</p>
    </>
  );
}

// ── Jetons de design (palette finale) ──
export function JetonsPanel({ couleurs }: { couleurs: string[] }) {
  const [vue, setVue] = useState<"css" | "json" | "tailwind">("css");
  const [copie, setCopie] = useState(false);
  const nom = (i: number) => `brand-${i + 1}`;
  const textes = {
    css: `:root {\n${couleurs.map((c, i) => `  --${nom(i)}: ${c};`).join("\n")}\n}`,
    json: JSON.stringify({ color: Object.fromEntries(couleurs.map((c, i) => [nom(i), { $type: "color", $value: c }])) }, null, 2),
    tailwind: `// tailwind.config.js → theme.extend.colors\nbrand: {\n${couleurs.map((c, i) => `  ${i + 1}: "${c}",`).join("\n")}\n}`,
  };
  return (
    <>
      <p style={st.petit}>{tr("Les nouvelles couleurs de vos règles, prêtes pour le site ou le design system (variables CSS, jetons JSON au format W3C, Tailwind).")}</p>
      <div role="group" aria-label={tr("Format des jetons")} style={st.groupe}>
        {(["css", "json", "tailwind"] as const).map((v) => (
          <button key={v} type="button" aria-pressed={vue === v} onClick={() => setVue(v)}
            style={{ flex: 1, padding: "6px 8px", border: "none", cursor: "pointer", fontSize: 13, background: vue === v ? "#A855F7" : "transparent", color: vue === v ? "#fff" : "inherit" }}>{v === "css" ? "CSS" : v === "json" ? "JSON" : "Tailwind"}</button>
        ))}
      </div>
      <pre style={{ margin: 0, padding: 10, borderRadius: 6, background: "#0e1118", color: "#e8ecf4", fontSize: 12, overflowX: "auto" }}>{textes[vue]}</pre>
      <HudButton action="copy-code" compact label={copie ? tr("Copié !") : tr("Copier")} onClick={() => navigator.clipboard.writeText(textes[vue]).then(() => { setCopie(true); setTimeout(() => setCopie(false), 1200); }).catch(() => {})} />
    </>
  );
}

// ── Recoloration IA par description (FLUX.2 [pro], forfaits Silver à Diamond) ──
export function IaPanel({ file, couleurs, onResultat }: { file: File | null; couleurs: string[]; onResultat: (blob: Blob) => void }) {
  const { account, accountsEnabled } = useAccount();
  const [prompt, setPrompt] = useState("");
  const [avecCouleurs, setAvecCouleurs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [actif, setActif] = useState<boolean | null>(null);
  useEffect(() => { apiFetch(`${API_URL}/api/ai/info`).then((r) => r.json()).then((j) => setActif(!!j.enabled)).catch(() => setActif(false)); }, []);
  const tier = account?.plan.tier ?? "bronze";
  const permis = !!account && tier !== "bronze";
  const reste = account?.credits.total ?? 0;

  async function lancer() {
    if (!account) { openLogin(); return; }
    if (!permis || reste < 1) { openPricing(); return; }
    if (!file) return;
    setBusy(true); setErreur(null);
    try {
      const fd = new FormData();
      fd.append("file", file); fd.append("prompt", prompt);
      if (avecCouleurs && couleurs.length) fd.append("colors", couleurs.join(","));
      const r = await apiFetch(`${API_URL}/api/ai/recolor`, { method: "POST", body: fd });
      if (r.status === 401) { openLogin(); return; }
      if (!r.ok) throw new Error(await lireErreur(r));
      onResultat(await r.blob());
    } catch (e) { setErreur(e instanceof Error ? e.message : tr("La recoloration a échoué.")); }
    finally { setBusy(false); void rafraichirCompte(); }
  }

  if (accountsEnabled === false || actif === false) return <p style={st.petit}>{tr("La recoloration IA n'est pas encore activée.")}</p>;
  return (
    <>
      <p style={st.petit}>{tr("Décrivez ce qui doit changer, en mots : l'IA trouve les objets elle-même (« le chandail en bleu marine, le fond en beige sable »). Formes, textures et lumière sont gardées. 1 crédit IA par image.")}</p>
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} maxLength={1000} aria-label={tr("Description de la recoloration")}
        placeholder={tr("Ex. : la voiture en rouge cerise métallisé, les jantes en noir mat")} style={{ ...st.champ, width: "100%", resize: "vertical" }} />
      {couleurs.length > 0 && (
        <label style={{ ...st.petit, display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
          <input type="checkbox" checked={avecCouleurs} onChange={(e) => setAvecCouleurs(e.target.checked)} style={{ accentColor: "#A855F7" }} />
          {tr("Imposer les couleurs de mes règles ({c})", { c: couleurs.join(", ") })}
        </label>
      )}
      {!account && <p style={st.petit}>{tr("Connectez-vous avec un forfait Silver, Gold, Platinum ou Diamond pour utiliser la recoloration IA.")}</p>}
      {account && !permis && <p style={st.petit}>{tr("La recoloration IA est incluse dans les forfaits Silver, Gold, Platinum et Diamond.")}</p>}
      {permis && <p style={st.petit}>{tr("Crédits IA restants : {n}", { n: reste })}</p>}
      <HudButton action="use-recommendation" compact busy={busy} busyLabel={tr("L'IA recolore…")} disabled={!file || prompt.trim().length < 3}
        label={!account ? tr("Se connecter") : !permis ? tr("Voir les forfaits") : reste < 1 ? tr("Ajouter des crédits") : tr("Recolorer avec l'IA (1 crédit)")} onClick={lancer} />
      {erreur && <p style={{ ...st.petit, color: "#e5484d" }}>{erreur}</p>}
      <p style={st.petit}>{tr("L'image est envoyée au service d'IA (Black Forest Labs) ramenée à 1 mégapixel, puis supprimée : rien n'est conservé.")}</p>
    </>
  );
}
