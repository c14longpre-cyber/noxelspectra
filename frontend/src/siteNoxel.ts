// Site venu de NOXEL SEO : le lien « Optimiser dans NOXEL SPECTRA » ajoute ?site=<domaine>. Lu une seule fois au
// démarrage (main.tsx l'importe avant React), gardé pour l'onglet (sessionStorage), puis retiré de l'adresse.
// Les images allégées pour ce site sont notées dans le journal du Profil de marque (POST /api/journal/images).
import { API_URL, apiFetch } from "./components/spectra-account/account";

const CLE = "spectra-site-noxel";

function domaineNu(v: string | null): string | null {
  const s = (v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 253 ? s : null;
}

try {
  const url = new URL(window.location.href);
  if (url.searchParams.has("site")) {
    const d = domaineNu(url.searchParams.get("site"));
    if (d) sessionStorage.setItem(CLE, d);
    url.searchParams.delete("site");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
} catch { /* adresse ou stockage indisponible */ }

export function siteVenu(): string | null {
  try { return domaineNu(sessionStorage.getItem(CLE)); } catch { return null; }
}

const dejaNotes = new Set<string>();

/** Note une image allégée pour le site venu de NOXEL SEO ; true si le serveur l'a notée (compte connecté). */
export async function noterImage(tool: "convert" | "resize" | "social", before: number, after: number): Promise<boolean> {
  const site = siteVenu();
  const cle = `${tool}:${before}:${after}`;
  if (!site || dejaNotes.has(cle)) return false;
  dejaNotes.add(cle);
  try {
    const r = await apiFetch(`${API_URL}/api/journal/images`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site, tool, before: Math.round(before), after: Math.round(after) }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && j?.noted === true;
  } catch { return false; }
}
