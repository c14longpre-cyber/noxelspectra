// Fenêtre de connexion NOXEL SPECTRA, même modèle que NOXEL FORGE, NOXEL SEO et NOXEL MARKETING :
// grille Google / Microsoft / LinkedIn / GitHub, clé d'accès, lien magique, courriel + mot de passe.
// GitHub, LinkedIn et Microsoft n'apparaissent que si le serveur les a configurés (GET /api/auth/providers).
// Un seul compte NOXEL pour tous les sites NOXEL.
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { HudButton } from "../hud/HudButton";
import { API_URL, apiFetch, lireErreur, rafraichirCompte } from "./account";

import { tr, shownLang } from "../../i18n";
import { trServeur } from "../../i18n/serveur";
import { avertissementNavigateurIntegre, navigateurIntegre } from "../../inAppBrowser";

type GoogleNote = { isNotDisplayed?: () => boolean; isSkippedMoment?: () => boolean };
declare global {
  interface Window { google?: { accounts: { id: { initialize: (c: object) => void; renderButton: (el: HTMLElement, c: object) => void; prompt: (cb?: (n: GoogleNote) => void) => void } } } }
}

const GOOGLE_CLIENT_ID: string = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";
type Ecran = "grille" | "magic" | "courriel" | "passkey";
type Fournisseur = "google" | "github" | "linkedin" | "microsoft";
const LOGOS: Record<Fournisseur, ReactElement> = {
  google: <svg width="32" height="32" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>,
  microsoft: <svg width="32" height="32" viewBox="0 0 24 24"><rect x="1" y="1" width="10.5" height="10.5" fill="#F25022"/><rect x="12.5" y="1" width="10.5" height="10.5" fill="#7FBA00"/><rect x="1" y="12.5" width="10.5" height="10.5" fill="#00A4EF"/><rect x="12.5" y="12.5" width="10.5" height="10.5" fill="#FFB900"/></svg>,
  linkedin: <svg width="32" height="32" viewBox="0 0 24 24"><path fill="#0A66C2" d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>,
  github: <svg width="32" height="32" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z"/></svg>,
};
const NOMS: Record<Fournisseur, string> = { google: "Google", microsoft: "Microsoft", linkedin: "LinkedIn", github: "GitHub" };
const ORDRE: Fournisseur[] = ["google", "microsoft", "linkedin", "github"];

const champ: CSSProperties = {
  width: "100%", padding: "11px 14px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.12)",
  background: "rgba(255,255,255,0.04)", color: "#fff", fontSize: 14, fontFamily: "inherit", outline: "none", boxSizing: "border-box",
};
const boiteVerte: CSSProperties = { fontSize: 12, color: "#3ddc84", padding: "8px 12px", background: "rgba(61,220,132,0.08)", borderRadius: 8, border: "1px solid rgba(61,220,132,0.2)" };
const boiteRouge: CSSProperties = { fontSize: 12, color: "#ff5c7a", padding: "8px 12px", background: "rgba(255,92,122,0.08)", borderRadius: 8, border: "1px solid rgba(255,92,122,0.2)" };
const lienLarge = (vert: boolean): CSSProperties => ({
  width: "100%", padding: "11px", borderRadius: 12, marginTop: 8, cursor: "pointer", fontFamily: "inherit", fontWeight: 700, fontSize: 13,
  display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
  background: vert ? "rgba(61,220,132,0.07)" : "rgba(255,255,255,0.04)",
  border: vert ? "1px solid rgba(61,220,132,0.2)" : "1px solid rgba(255,255,255,0.1)",
  color: vert ? "#3ddc84" : "rgba(255,255,255,0.65)",
});

async function post(path: string, body: object) {
  return apiFetch(`${API_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export function LoginModal({ onClose }: { onClose: () => void }) {
  // Navigateur d'une appli (Facebook, LinkedIn…) : Google y refuse souvent la connexion
  const inApp = navigateurIntegre();
  const [ecran, setEcran] = useState<Ecran>("grille");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [creer, setCreer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [lienEnvoye, setLienEnvoye] = useState(false);
  const [actifs, setActifs] = useState<Fournisseur[]>([]);
  // Si Google ne peut pas afficher sa fenêtre (cookies tiers, refus récent), son propre bouton prend le relais
  const [googleSecours, setGoogleSecours] = useState(false);
  const googleRef = useRef<HTMLDivElement>(null);
  const googlePret = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  const changer = (e: Ecran) => { setEcran(e); setErreur(null); setInfo(null); setLienEnvoye(false); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Boutons GitHub / LinkedIn / Microsoft : seulement ceux que le serveur a configurés
  useEffect(() => {
    let vivant = true;
    fetch(`${API_URL}/api/auth/providers`).then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (vivant && d?.providers) setActifs(d.providers.filter((p: string): p is Fournisseur => p !== "google" && p in NOMS));
    }).catch(() => {});
    return () => { vivant = false; };
  }, []);

  async function connexionGoogle(credential: string) {
    setBusy(true); setErreur(null);
    try {
      const res = await post("/api/auth/google", { token: credential });
      if (!res.ok) throw new Error(await lireErreur(res));
      await rafraichirCompte();
      onClose();
    } catch (e) { setErreur(e instanceof Error ? e.message : tr("Connexion Google impossible")); }
    finally { setBusy(false); }
  }

  // Le script de Google n'est chargé qu'à l'ouverture de cette fenêtre
  function avecGoogle(fn: () => void) {
    const init = () => {
      if (!window.google) return;
      if (!googlePret.current) {
        window.google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: (r: { credential: string }) => { void connexionGoogle(r.credential); } });
        googlePret.current = true;
      }
      fn();
    };
    if (window.google) { init(); return; }
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = init;
    document.head.appendChild(s);
  }
  useEffect(() => { if (GOOGLE_CLIENT_ID) avecGoogle(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function cliquerGoogle() {
    avecGoogle(() => window.google?.accounts.id.prompt((n) => {
      if (n?.isNotDisplayed?.() || n?.isSkippedMoment?.()) setGoogleSecours(true);
    }));
  }
  useEffect(() => {
    if (!googleSecours || !googleRef.current) return;
    avecGoogle(() => { if (googleRef.current) window.google?.accounts.id.renderButton(googleRef.current, { theme: "filled_black", size: "large", width: 320, text: "continue_with", locale: shownLang() }); });
  }, [googleSecours]); // eslint-disable-line react-hooks/exhaustive-deps

  async function envoyerLien() {
    if (!email.trim()) return;
    setBusy(true); setErreur(null);
    try {
      const r = await post("/api/auth/magic/request", { email: email.trim(), lang: shownLang() });
      if (!r.ok) throw new Error(await lireErreur(r));
      setLienEnvoye(true);
    } catch (e) { setErreur(e instanceof Error ? e.message : tr("Échec de l'envoi du lien")); }
    finally { setBusy(false); }
  }

  async function connexionCourriel() {
    if (!email.trim() || !password) { setErreur(tr("Courriel et mot de passe requis")); return; }
    setBusy(true); setErreur(null); setInfo(null);
    try {
      const r = await post(creer ? "/api/auth/register" : "/api/auth/login", { email: email.trim(), password, lang: shownLang() });
      if (!r.ok) throw new Error(await lireErreur(r));
      if (creer) setInfo(tr("Vérifiez votre boîte de réception pour confirmer votre compte."));
      else { await rafraichirCompte(); onClose(); }
    } catch (e) { setErreur(e instanceof Error ? e.message : tr("Échec de la connexion")); }
    finally { setBusy(false); }
  }

  async function passkey(nouvelle: boolean) {
    setBusy(true); setErreur(null); setInfo(null);
    try {
      if (nouvelle) {
        const s = await post("/api/auth/passkey/register/start", { email: email.trim() });
        if (!s.ok) throw new Error(await lireErreur(s));
        const { options } = await s.json();
        const credential = await startRegistration({ optionsJSON: options });
        const f = await post("/api/auth/passkey/register/finish", { email: email.trim(), credential, lang: shownLang() });
        if (!f.ok) throw new Error(await lireErreur(f));
        const d = await f.json();
        if (d.pending) { setInfo(trServeur(d.message)); return; }
      } else {
        const s = await post("/api/auth/passkey/login/start", {});
        if (!s.ok) throw new Error(await lireErreur(s));
        const { options } = await s.json();
        const credential = await startAuthentication({ optionsJSON: options });
        const f = await post("/api/auth/passkey/login/finish", { credential });
        if (!f.ok) throw new Error(await lireErreur(f));
      }
      await rafraichirCompte();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      setErreur(/NotAllowedError|aborted|timed out/i.test(msg) ? tr("Clé d'accès annulée.")
        : msg || (nouvelle ? tr("Échec de la création de la clé d'accès") : tr("Échec de la connexion par clé d'accès")));
    } finally { setBusy(false); }
  }

  const tuiles = ORDRE.filter((p) => (p === "google" ? !!GOOGLE_CLIENT_ID : actifs.includes(p)));
  const retour = (
    <button type="button" onClick={() => changer("grille")} style={{ background: "none", border: "none", color: "rgba(255,255,255,0.4)", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 600, marginBottom: 20, padding: 0 }}>
      {tr("Retour")}
    </button>
  );
  const messages = (
    <>
      {info && <div role="status" style={{ ...boiteVerte, marginTop: 8 }}>{info}</div>}
      {erreur && <div role="alert" style={{ ...boiteRouge, marginTop: 8 }}>{erreur}</div>}
    </>
  );
  const titre2: CSSProperties = { margin: "0 0 18px", fontSize: 22, fontWeight: 900, color: "#fff" };

  return (
    <div onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} style={{
      position: "fixed", inset: 0, zIndex: 2147483647, display: "grid", placeItems: "center", padding: 24, backdropFilter: "blur(12px)",
      background: "radial-gradient(circle at 30% 20%, rgba(61,220,132,0.08), transparent 30%), radial-gradient(circle at 75% 30%, rgba(112,42,165,0.08), transparent 30%), rgba(2,6,15,0.85)",
    }}>
      <div role="dialog" aria-modal="true" aria-labelledby="sp-login-title" ref={dialogRef} style={{
        width: "100%", maxWidth: 500, maxHeight: "calc(100vh - 48px)", overflowY: "auto", borderRadius: 24, padding: "32px 28px 28px", position: "relative",
        background: "linear-gradient(180deg, rgba(10,16,26,0.98), rgba(6,10,18,0.99))", boxShadow: "0 0 0 1px rgba(61,220,132,0.18), 0 0 60px rgba(61,220,132,0.08)",
      }}>
        <div style={{ position: "absolute", top: 0, left: "10%", right: "10%", height: 1, background: "linear-gradient(90deg, transparent, rgba(61,220,132,0.7), transparent)", boxShadow: "0 0 16px rgba(61,220,132,0.4)", borderRadius: "0 0 8px 8px" }} />
        <button type="button" onClick={onClose} aria-label={tr("Fermer")} style={{
          position: "absolute", top: 16, right: 16, width: 36, height: 36, borderRadius: 10, background: "rgba(255,255,255,0.06)",
          border: "1px solid rgba(255,255,255,0.1)", color: "rgba(255,255,255,0.5)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16,
        }}>X</button>

        {ecran === "grille" && (
          <>
            <div style={{ marginBottom: 22 }}>
              <h2 id="sp-login-title" style={{ margin: 0, fontSize: 24, fontWeight: 900, color: "#fff", lineHeight: 1.1 }}>{tr("Accéder à NOXEL SPECTRA")}</h2>
              <p style={{ margin: "8px 0 0", fontSize: 13, color: "rgba(255,255,255,0.45)" }}>{tr("Connexion sécurisée à votre compte.")}</p>
            </div>
            {inApp && (
              <p role="note" style={{ margin: "0 0 14px", padding: "10px 12px", borderRadius: 10, border: "1px solid rgba(255,183,77,0.45)", background: "rgba(255,183,77,0.08)", color: "#ffd59a", fontSize: 13, lineHeight: 1.45 }}>
                {avertissementNavigateurIntegre(inApp, shownLang() === "fr")}
              </p>
            )}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 12 }}>
              {tuiles.map((p) => {
                const style: CSSProperties = {
                  display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6, padding: "18px 10px", borderRadius: 14,
                  background: "rgba(255,255,255,0.04)", border: "1px solid rgba(61,220,132,0.15)", cursor: "pointer", textDecoration: "none", color: "#fff",
                };
                const contenu = <><div>{LOGOS[p]}</div><div style={{ fontSize: 13, fontWeight: 800, color: "#fff" }}>{NOMS[p]}</div></>;
                return p === "google"
                  ? <button key={p} type="button" onClick={cliquerGoogle} disabled={busy} style={style}>{contenu}</button>
                  : <a key={p} href={`${API_URL}/api/auth/${p}/start`} style={style}>{contenu}</a>;
              })}
            </div>
            {googleSecours && <div ref={googleRef} style={{ display: "flex", justifyContent: "center", marginBottom: 12 }} />}

            <HudButton action="continue" compact label={tr("Se connecter avec une clé d'accès")} busy={busy} busyLabel={tr("Vérification…")} onClick={() => void passkey(false)} style={{ color: "#fff" }} />
            <button type="button" onClick={() => { changer("passkey"); setCreer(true); }} style={{
              display: "block", margin: "8px auto 0", background: "none", border: "none", color: "rgba(193,140,255,0.6)", fontSize: 12, cursor: "pointer",
              fontFamily: "inherit", fontWeight: 600, textDecoration: "underline", textUnderlineOffset: 3,
            }}>{tr("Créer une nouvelle clé d'accès")}</button>
            {messages}
            <button type="button" onClick={() => changer("magic")} style={lienLarge(true)}>{tr("Se connecter par lien magique (sans mot de passe)")}</button>
            <button type="button" onClick={() => { changer("courriel"); setCreer(false); }} style={lienLarge(false)}>{tr("Se connecter avec courriel et mot de passe")}</button>
          </>
        )}

        {ecran === "magic" && (
          <>
            {retour}
            <h2 id="sp-login-title" style={{ ...titre2, margin: "0 0 6px" }}>{tr("Lien magique")}</h2>
            <p style={{ margin: "0 0 20px", fontSize: 13, color: "rgba(255,255,255,0.45)", lineHeight: 1.5 }}>{tr("Entrez votre courriel et nous vous enverrons un lien de connexion sécurisé.")}</p>
            {lienEnvoye ? (
              <div style={{ padding: 24, borderRadius: 12, textAlign: "center", background: "rgba(61,220,132,0.07)", border: "1px solid rgba(61,220,132,0.25)" }}>
                <div style={{ color: "#3ddc84", fontWeight: 800, fontSize: 16, marginBottom: 8 }}>{tr("Vérifiez votre boîte de réception!")}</div>
                <div style={{ color: "rgba(255,255,255,0.55)", fontSize: 13 }}>
                  {tr("Nous avons envoyé un lien de connexion à")} <strong style={{ color: "#fff" }}>{email}</strong>{tr(". Il expire dans 15 minutes.")}
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={tr("vous@exemple.com")}
                  onKeyDown={(e) => e.key === "Enter" && void envoyerLien()} style={champ} autoFocus />
                {messages}
                <HudButton action="continue" compact label={tr("Envoyer le lien magique")} busy={busy} busyLabel={tr("Envoi…")} disabled={!email.trim()} onClick={() => void envoyerLien()} style={{ color: "#fff" }} />
              </div>
            )}
          </>
        )}

        {ecran === "courriel" && (
          <>
            {retour}
            <h2 id="sp-login-title" style={titre2}>{tr("Se connecter par courriel")}</h2>
            <div style={{ display: "flex", gap: 4, background: "rgba(255,255,255,0.04)", borderRadius: 10, padding: 4, marginBottom: 14 }}>
              {[false, true].map((c) => (
                <button key={String(c)} type="button" onClick={() => { setCreer(c); setErreur(null); setInfo(null); }} style={{
                  flex: 1, padding: 8, borderRadius: 7, border: "none", cursor: "pointer", fontFamily: "inherit", fontWeight: 700, fontSize: 13,
                  background: creer === c ? "rgba(61,220,132,0.15)" : "transparent", color: creer === c ? "#3ddc84" : "rgba(255,255,255,0.4)",
                }}>{c ? tr("Créer un compte") : tr("Se connecter")}</button>
              ))}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={tr("vous@exemple.com")} style={champ} autoFocus />
              <input type="password" autoComplete={creer ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder={tr("Mot de passe (8 caractères minimum)")} onKeyDown={(e) => e.key === "Enter" && void connexionCourriel()} style={champ} />
              {messages}
              <HudButton action={creer ? "new-project" : "continue"} compact label={creer ? tr("Créer un compte") : tr("Se connecter")} busy={busy} busyLabel={tr("Un instant…")}
                onClick={() => void connexionCourriel()} style={{ color: "#fff" }} />
            </div>
          </>
        )}

        {ecran === "passkey" && (
          <>
            {retour}
            <h2 id="sp-login-title" style={titre2}>{tr("Créer une nouvelle clé d'accès")}</h2>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={tr("vous@exemple.com")}
                onKeyDown={(e) => e.key === "Enter" && email.trim() && void passkey(true)} style={champ} autoFocus />
              {messages}
              <HudButton action="new-project" compact label={tr("Créer la clé d’accès")} busy={busy} busyLabel={tr("Préparation…")} disabled={!email.trim()}
                onClick={() => void passkey(true)} style={{ color: "#fff" }} />
            </div>
          </>
        )}

        <p style={{ margin: "20px 0 0", fontSize: 11, color: "rgba(255,255,255,0.2)", textAlign: "center" }}>
          {tr("En vous connectant, vous acceptez nos conditions d'utilisation. Nous ne vendons jamais vos données.")}
        </p>
      </div>
    </div>
  );
}
