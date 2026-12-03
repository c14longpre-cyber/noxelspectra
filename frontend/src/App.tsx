import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { HudButton, HudLink } from "./components/hud/HudButton";
import type { HudAction } from "./components/hud/hud-data";
import { NavIcon } from "./components/hud/NavIcon";
import { SpectraMobileNav } from "./components/SpectraMobileNav";
import { SectionBadge } from "./components/hud/SectionBadge";
import { NumberInput } from "./components/NumberInput";
import { GradientStops, type Stop } from "./components/GradientStops";
import { ExifNotice } from "./components/spectra-exif/ExifNotice";
import { AccountPill } from "./components/spectra-account/AccountPill";
import { LoginModal } from "./components/spectra-account/LoginModal";
import { apiFetch, rafraichirCompte, LOGIN_EVENT, PRICING_EVENT } from "./components/spectra-account/account";
import "./components/spectra-account/spectra-account.css";
import type { Zone } from "./components/spectra-social/SocialCropper";
import "./components/spectra-social/spectra-social.css";
import { readMetadata, stripMetadata, type ImageMetadata } from "./utils/exifUtils";
import { GainEstimate } from "./components/GainEstimate";
import {
  deleteProject,
  exportProject,
  getLastProjectId,
  importProject,
  isQuotaError,
  listProjects,
  loadProject,
  newProjectId,
  projectFileName,
  requestPersistence,
  saveProject,
  setLastProjectId,
  storageEstimate,
} from "./projectStore";
import type { Project, ProjectSummary } from "./projectStore";

import { tr, locale } from "./i18n";
import { trServeur } from "./i18n/serveur";
import { useLang } from "./i18n/useLang";
import { SOCIAL_GROUPS, SOCIAL_PRESETS, ratioLabel } from "./socialPresets";
import { sectionDepuisChemin, useSectionUrl } from "./useSectionUrl";

// Adresse de chaque onglet (app.noxelspectra.com/<adresse>) ; mêmes adresses dans frontend/vercel.json
export const SECTION_SLUGS: Record<string, string> = {"projects": "projects", "ai": "ai-drawing", "analyze": "analyze", "convert": "convert", "batch": "batch", "resize": "resize", "crop": "crop", "removebg": "remove-background", "rotate": "rotate-flip", "adjust": "filters", "responsive": "responsive-images", "palette": "color-palette", "picker": "color-picker", "recolor": "recolor", "vectorize": "vectorize", "favicon": "favicons", "metaclean": "clean-metadata", "shadow": "drop-shadow", "glow": "glow-effect", "social": "social-media", "editor": "editor", "gradient": "gradient", "watermark": "watermark", "copyright": "author-rights", "pricing": "pricing"};
import { LangPill } from "./components/spectra-nexus/LangPill";
import NxSearch from "./components/NxSearch";
import NivoChat from "./components/NivoChat";
const NoxelBrandHost = lazy(() => import("./components/brand/NoxelBrandProfile").then((m) => ({ default: m.NoxelBrandHost })));
// Outils lourds chargés à l'ouverture de leur onglet (moins de JavaScript au premier affichage)
const OverlayEditor = lazy(() => import("./components/spectra-editor/OverlayEditor").then((m) => ({ default: m.OverlayEditor })));
const GradientTool = lazy(() => import("./components/spectra-gradient/GradientTool").then((m) => ({ default: m.GradientTool })));
const RightsTool = lazy(() => import("./components/spectra-rights/RightsTool").then((m) => ({ default: m.RightsTool })));
const BgRefiner = lazy(() => import("./components/spectra-bg/BgRefiner").then((m) => ({ default: m.BgRefiner })));
const PricingPage = lazy(() => import("./components/spectra-account/PricingPage").then((m) => ({ default: m.PricingPage })));
const AiDrawTool = lazy(() => import("./components/spectra-account/AiDrawTool").then((m) => ({ default: m.AiDrawTool })));
const ColorPicker = lazy(() => import("./components/spectra-color/ColorPicker").then((m) => ({ default: m.ColorPicker })));
const RecolorTool = lazy(() => import("./components/spectra-color/RecolorTool").then((m) => ({ default: m.RecolorTool })));
const SocialCropper = lazy(() => import("./components/spectra-social/SocialCropper").then((m) => ({ default: m.SocialCropper })));
const NexusSelector = lazy(() => import("./components/spectra-nexus/NexusSelector"));
const FORMATS = ["webp", "avif", "jpeg", "png", "gif"] as const;
type Format = (typeof FORMATS)[number];

const TARGET_SIZE_FORMATS: Format[] = ["jpeg", "webp", "avif"];


type ConversionStats = {
  originalSize: number;
  outputSize: number;
  reductionPct: number;
  qualityUsed: number;
  metTarget: boolean;
};

type PaletteColor = {
  hex: string;
  rgb: [number, number, number];
  percent: number;
};

type ResizeStats = {
  originalWidth: number;
  originalHeight: number;
  outputWidth: number;
  outputHeight: number;
  originalSize: number;
  outputSize: number;
};

type VectorizeMeta = {
  width: number;
  height: number;
  colorsUsed: number;
};

type AnalyzeCandidate = {
  format: string;
  quality: number;
  size: number;
  savingsPercent: number;
};

type AnalyzeResult = {
  sourceFormat: string;
  width: number;
  height: number;
  originalSize: number;
  hasAlpha: boolean;
  imageType: "graphic" | "photo";
  metadataOverheadBytes: number;
  recommendation: AnalyzeCandidate | null;
  alternatives: AnalyzeCandidate[];
  notes: string[];
};

type MetaCleanStats = {
  /** Nothing to remove: the server returned the file byte for byte */
  untouched?: boolean;
  originalSize: number;
  outputSize: number;
  bytesRemoved: number;
  grewLarger: boolean;
  format: string;
};

type RotateDims = {
  width: number;
  height: number;
};

type HistoryEntry = {
  file: File;
  label: string;
  lossy: boolean;
  part?: RecipePart;
};

// Une recette = des étapes (appliquées sans perte côté serveur) + une sortie
// (format/qualité/copyright, encodée une seule fois à la fin).
type RecipeStep = { op: string } & Record<string, unknown>;

type RecipeOutput = {
  format: "original" | Format;
  quality: number;
  targetSizeKB?: number;
  copyright?: { author: string; text: string };
  rights?: Record<string, string>;
};

type Recipe = { steps: RecipeStep[]; output: RecipeOutput };

type SavedRecipe = { id: string; name: string; recipe: Recipe; preset?: boolean };

// Ce qu'une étape de l'historique apporte à une recette
type RecipePart = {
  steps?: RecipeStep[];
  output?: Partial<RecipeOutput>;
  skip?: string; // étape non transposable dans une recette
};

const RECIPES_STORAGE_KEY = "noxel-spectra-recipes";
const BATCH_MAX_FILES = 20;
const BATCH_MAX_BYTES = 100 * 1024 * 1024;

const PRESET_RECIPES: SavedRecipe[] = [
  {
    id: "preset-web",
    name: "Optimisé web (1920 px max, WebP)",
    preset: true,
    recipe: {
      steps: [{ op: "resize", width: 1920, height: 1920, maintainAspect: true }],
      output: { format: "webp", quality: 80 },
    },
  },
  {
    id: "preset-thumb",
    name: "Vignette (400 px max, WebP)",
    preset: true,
    recipe: {
      steps: [{ op: "resize", width: 400, height: 400, maintainAspect: true }],
      output: { format: "webp", quality: 75 },
    },
  },
  {
    id: "preset-share",
    name: "Partage réseaux (1200 px max, JPEG)",
    preset: true,
    recipe: {
      steps: [{ op: "resize", width: 1200, height: 1200, maintainAspect: true }],
      output: { format: "jpeg", quality: 85 },
    },
  },
  {
    id: "preset-privacy",
    name: "Confidentialité (retirer EXIF/GPS seulement)",
    preset: true,
    recipe: { steps: [], output: { format: "original", quality: 92 } },
  },
];

function describeRecipe(r: Recipe): string[] {
  const lines = r.steps.map((s) => {
    switch (s.op) {
      case "resize": {
        const w = s.width ? `${s.width}` : "auto";
        const h = s.height ? `${s.height}` : "auto";
        return s.maintainAspect === false
          ? tr("Redimensionner exactement à {a}×{b} px", { a: w, b: h })
          : tr("Redimensionner à {a}×{b} px maximum (ratio conservé)", { a: w, b: h });
      }
      case "rotate": {
        const parts = [];
        if (s.angle) parts.push(`rotation ${s.angle}°`);
        if (s.flipHorizontal) parts.push(tr("miroir horizontal"));
        if (s.flipVertical) parts.push(tr("miroir vertical"));
        return parts.length ? parts.join(", ").replace(/^./, (c) => c.toUpperCase()) : tr("Rotation (aucune)");
      }
      case "adjust":
        return tr("Filtres / réglages");
      case "removeBg":
        return tr("Supprimer l'arrière-plan{a}{b}", { a: s.background ? ` (fond ${String(s.background)})` : " (transparent)", b: s.trim ? tr(", recadré au sujet") : "" });
      case "shadow":
        return tr("Ombre portée");
      case "glow":
        return tr("Effet lumineux");
      case "watermarkText":
        return `Filigrane « ${String(s.text)} »`;
      default:
        return s.op;
    }
  });
  const o = r.output;
  const fmt = o.format === "original" ? tr("format d'origine") : o.format.toUpperCase();
  const q = o.targetSizeKB ? `${o.targetSizeKB} Ko max` : tr("qualité {a}", { a: o.quality });
  lines.push(`Sortie : ${fmt} (${q})${o.copyright || o.rights ? tr(" + droits d'auteur") : ""}`);
  lines.push(tr("Métadonnées EXIF/GPS retirées, orientation corrigée"));
  return lines;
}

function loadSavedRecipes(): SavedRecipe[] {
  try {
    const raw = localStorage.getItem(RECIPES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}


const MAX_HISTORY = 10;
const LOSSY_MIME = ["image/jpeg", "image/webp", "image/avif"];

function extFromMime(mime: string): string {
  switch (mime) {
    case "image/jpeg": return "jpg";
    case "image/png": return "png";
    case "image/webp": return "webp";
    case "image/avif": return "avif";
    case "image/gif": return "gif";
    case "image/svg+xml": return "svg";
    default: return "png";
  }
}

function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "") || "image";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${tr("o")}`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} ${tr("Ko")}`;
  return `${(kb / 1024).toFixed(2)} ${tr("Mo")}`;
}

function sanitizeFilename(name: string): string {
  const trimmed = name.trim();
  const cleaned = trimmed.replace(/[\\/:*?"<>|]/g, "").replace(/\.svg$/i, "");
  return cleaned || "vectorized";
}

function BeforeAfterSlider({
  beforeUrl,
  afterUrl,
  checkered = false,
}: {
  beforeUrl: string;
  afterUrl: string;
  checkered?: boolean;
}) {
  const [pos, setPos] = useState(50);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);

  function updatePos(clientX: number) {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let pct = ((clientX - rect.left) / rect.width) * 100;
    pct = Math.max(0, Math.min(100, pct));
    setPos(pct);
  }

  function handlePointerDown(e: React.PointerEvent) {
    dragging.current = true;
    updatePos(e.clientX);
  }
  function handlePointerMove(e: React.PointerEvent) {
    if (!dragging.current) return;
    updatePos(e.clientX);
  }
  function handlePointerUp() {
    dragging.current = false;
  }

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
      style={{
        position: "relative",
        width: "100%",
        cursor: "ew-resize",
        borderRadius: 8,
        overflow: "hidden",
        border: "1px solid #ddd",
        touchAction: "none",
        background: checkered
          ? "repeating-conic-gradient(#eee 0% 25%, #fff 0% 50%) 50% / 20px 20px"
          : undefined,
      }}
    >
      <img
        src={beforeUrl}
        alt={tr("Avant")}
        draggable={false}
        style={{ display: "block", width: "100%", height: "auto" }}
      />
      <img
        src={afterUrl}
        alt={tr("Après")}
        draggable={false}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          height: "100%",
          objectFit: "contain",
          clipPath: `inset(0 0 0 ${pos}%)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: `${pos}%`,
          width: 2,
          background: "#fff",
          boxShadow: "0 0 4px rgba(0,0,0,0.6)",
          transform: "translateX(-1px)",
        }}
      />
      <div
        style={{
          position: "absolute",
          top: "50%",
          left: `${pos}%`,
          transform: "translate(-50%, -50%)",
          width: 30,
          height: 30,
          borderRadius: "50%",
          background: "#fff",
          border: "2px solid #333",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 13,
          boxShadow: "0 2px 6px rgba(0,0,0,0.35)",
        }}
      >
        ↔
      </div>
      <span
        style={{
          position: "absolute",
          top: 8,
          left: 8,
          background: "rgba(0,0,0,0.6)",
          color: "#fff",
          fontSize: 11,
          padding: "2px 8px",
          borderRadius: 4,
        }}
      >
        {tr("Avant")}
      </span>
      <span
        style={{
          position: "absolute",
          top: 8,
          right: 8,
          background: "rgba(0,0,0,0.6)",
          color: "#fff",
          fontSize: 11,
          padding: "2px 8px",
          borderRadius: 4,
        }}
      >
        {tr("Après")}
      </span>
    </div>
  );
}

export default function App() {
  // Re-render de toute l'app quand la langue change (sélecteur NOXEL NEXUS)
  const { lang, setLang } = useLang();
  const [showLang, setShowLang] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [originalPreviewUrl, setOriginalPreviewUrl] = useState<string | null>(null);
  const [format, setFormat] = useState<Format>("webp");
  const [mode, setMode] = useState<"quality" | "targetSize">("quality");
  const [quality, setQuality] = useState(75);
  const [targetSizeKB, setTargetSizeKB] = useState(200);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [stats, setStats] = useState<ConversionStats | null>(null);

  const [analyzeLoading, setAnalyzeLoading] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzeResult, setAnalyzeResult] = useState<AnalyzeResult | null>(null);
  const convertSectionRef = useRef<HTMLDivElement | null>(null);
  const analyzeSectionRef = useRef<HTMLDivElement | null>(null);
  const resizeSectionRef = useRef<HTMLDivElement | null>(null);
  const cropSectionRef = useRef<HTMLDivElement | null>(null);
  const rotateSectionRef = useRef<HTMLDivElement | null>(null);
  const adjustSectionRef = useRef<HTMLDivElement | null>(null);
  const responsiveSectionRef = useRef<HTMLDivElement | null>(null);
  const paletteSectionRef = useRef<HTMLDivElement | null>(null);
  const pickerSectionRef = useRef<HTMLDivElement | null>(null);
  const recolorSectionRef = useRef<HTMLDivElement | null>(null);
  const vectorizeSectionRef = useRef<HTMLDivElement | null>(null);
  const faviconSectionRef = useRef<HTMLDivElement | null>(null);
  const metaCleanSectionRef = useRef<HTMLDivElement | null>(null);
  const shadowSectionRef = useRef<HTMLDivElement | null>(null);
  const glowSectionRef = useRef<HTMLDivElement | null>(null);
  const socialSectionRef = useRef<HTMLDivElement | null>(null);
  const editorSectionRef = useRef<HTMLDivElement | null>(null);
  const gradientSectionRef = useRef<HTMLDivElement | null>(null);
  const watermarkSectionRef = useRef<HTMLDivElement | null>(null);
  const copyrightSectionRef = useRef<HTMLDivElement | null>(null);
  const aiSectionRef = useRef<HTMLDivElement | null>(null);
  const pricingSectionRef = useRef<HTMLDivElement | null>(null);
  const batchSectionRef = useRef<HTMLDivElement | null>(null);
  const projectsSectionRef = useRef<HTMLDivElement | null>(null);
  const mainFileInputRef = useRef<HTMLInputElement | null>(null);
  const batchFileInputRef = useRef<HTMLInputElement | null>(null);
  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const bgSectionRef = useRef<HTMLDivElement | null>(null);

  const [activeSection, setActiveSection] = useState(() => sectionDepuisChemin(SECTION_SLUGS, "analyze"));
  const [loginOpen, setLoginOpen] = useState(false);
  const [avisCompte, setAvisCompte] = useState<{ texte: string; erreur?: boolean } | null>(null);

  // Fenêtre de connexion et page des forfaits ouvertes depuis n'importe quel composant
  useEffect(() => {
    const ouvrirLogin = () => setLoginOpen(true);
    const ouvrirPrix = () => { setActiveSection("pricing"); setSidebarOpen(false); };
    window.addEventListener(LOGIN_EVENT, ouvrirLogin);
    window.addEventListener(PRICING_EVENT, ouvrirPrix);
    return () => { window.removeEventListener(LOGIN_EVENT, ouvrirLogin); window.removeEventListener(PRICING_EVENT, ouvrirPrix); };
  }, []);

  // Retour d'un lien de connexion (?auth_success / ?auth_error) ou de Stripe (?billing=…)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const auth = q.get("auth_success"), err = q.get("auth_error"), billing = q.get("billing");
    if (!auth && !err && !billing) return;
    const ERREURS: Record<string, string> = {
      invalid_token: tr("Ce lien n'est plus valide. Demande-en un nouveau."),
      token_expired: tr("Ce lien a expiré (15 minutes). Demande-en un nouveau."),
      email_in_use: tr("Un compte NOXEL existe déjà pour ce courriel avec une autre méthode de connexion. Utilise celle-ci."),
      missing_token: tr("Lien incomplet."),
      server_error: tr("Connexion impossible pour le moment. Réessaie."),
      github_cancelled: tr("Connexion annulée."),
      linkedin_cancelled: tr("Connexion annulée."),
      microsoft_cancelled: tr("Connexion annulée."),
      invalid_state: tr("La connexion a expiré. Recommence."),
    };
    if (auth) setAvisCompte({ texte: tr("Tu es connecté à NOXEL SPECTRA.") });
    else if (err) setAvisCompte({ texte: ERREURS[err] ?? tr("Connexion impossible."), erreur: true });
    else if (billing === "success") { setAvisCompte({ texte: tr("Merci ! Ton forfait est actif (il peut falloir quelques secondes).") }); setActiveSection("pricing"); }
    else if (billing === "credits") { setAvisCompte({ texte: tr("Merci ! Tes crédits de dessin IA sont ajoutés.") }); setActiveSection("ai"); }
    else if (billing === "cancelled") setAvisCompte({ texte: tr("Paiement annulé : rien n'a été facturé.") });
    void rafraichirCompte();
    // Le webhook Stripe peut arriver après le retour : une deuxième lecture quelques secondes plus tard
    if (billing === "success" || billing === "credits") setTimeout(() => void rafraichirCompte(), 4000);
    window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [continuing, setContinuing] = useState(false);
  const [chainError, setChainError] = useState<string | null>(null);
  // Images chargées en attente du choix sur leurs métadonnées (GPS, date, appareil…)
  const [exifPrompt, setExifPrompt] = useState<{
    target: "main" | "batch";
    files: File[];
    metas: (ImageMetadata | null)[];
  } | null>(null);
  const [exifBusy, setExifBusy] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectCreatedAt, setProjectCreatedAt] = useState(0);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectThumbs, setProjectThumbs] = useState<Record<string, string>>({});
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [storageInfo, setStorageInfo] = useState<{ used: number; quota: number } | null>(null);
  const skipNextSave = useRef(false);
  // Réglages exacts utilisés pour produire chaque résultat (clé = URL du résultat)
  const recipeParts = useRef<Record<string, RecipePart>>({});
  const [savedRecipes, setSavedRecipes] = useState<SavedRecipe[]>(loadSavedRecipes);
  const [recipeNotice, setRecipeNotice] = useState<string | null>(null);

  const [batchFiles, setBatchFiles] = useState<File[]>([]);
  const [batchRecipeId, setBatchRecipeId] = useState(PRESET_RECIPES[0].id);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [batchResultUrl, setBatchResultUrl] = useState<string | null>(null);
  const [batchCounts, setBatchCounts] = useState<{ ok: number; failed: number } | null>(null);
  const [batchDragging, setBatchDragging] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(RECIPES_STORAGE_KEY, JSON.stringify(savedRecipes));
    } catch {
      // stockage plein ou désactivé : les recettes restent pour la session
    }
  }, [savedRecipes]);

  const NAV_ITEMS: { id: string; label: string; icon: string; ref: React.RefObject<HTMLDivElement | null> }[] = [
    { id: "projects", label: tr("Mes projets"), icon: "❏", ref: projectsSectionRef },
    { id: "ai", label: tr("Dessin IA"), icon: "✦", ref: aiSectionRef },
    { id: "analyze", label: tr("Analyser"), icon: "⌁", ref: analyzeSectionRef },
    { id: "convert", label: tr("Convertir"), icon: "↔", ref: convertSectionRef },
    { id: "batch", label: tr("Traitement par lots"), icon: "▦", ref: batchSectionRef },
    { id: "resize", label: tr("Redimensionner"), icon: "⤢", ref: resizeSectionRef },
    { id: "crop", label: tr("Rogner"), icon: "⊡", ref: cropSectionRef },
    { id: "removebg", label: tr("Supprimer l'arrière-plan"), icon: "✂", ref: bgSectionRef },
    { id: "rotate", label: tr("Rotation / Miroir"), icon: "↻", ref: rotateSectionRef },
    { id: "adjust", label: tr("Filtres / Réglages"), icon: "☷", ref: adjustSectionRef },
    { id: "responsive", label: tr("Tailles responsives"), icon: "▣", ref: responsiveSectionRef },
    { id: "palette", label: tr("Palette de couleurs"), icon: "◉", ref: paletteSectionRef },
    { id: "picker", label: tr("Pipette et contraste"), icon: "⌖", ref: pickerSectionRef },
    { id: "recolor", label: tr("Recolorer (HEX)"), icon: "◑", ref: recolorSectionRef },
    { id: "vectorize", label: tr("Vectoriser"), icon: "◇", ref: vectorizeSectionRef },
    { id: "favicon", label: tr("Favicons"), icon: "☆", ref: faviconSectionRef },
    { id: "metaclean", label: tr("Nettoyer les métadonnées"), icon: "▤", ref: metaCleanSectionRef },
    { id: "shadow", label: tr("Ombre portée"), icon: "▢", ref: shadowSectionRef },
    { id: "glow", label: tr("Effet lumineux"), icon: "☼", ref: glowSectionRef },
    { id: "social", label: tr("Réseaux sociaux"), icon: "⚑", ref: socialSectionRef },
    { id: "editor", label: tr("Éditeur"), icon: "✎", ref: editorSectionRef },
    { id: "gradient", label: tr("Dégradé"), icon: "◐", ref: gradientSectionRef },
    { id: "watermark", label: tr("Filigrane"), icon: "⛆", ref: watermarkSectionRef },
    { id: "copyright", label: tr("Auteur et droits"), icon: "©", ref: copyrightSectionRef },
    { id: "pricing", label: tr("Forfaits"), icon: "$", ref: pricingSectionRef },
  ];  const sectionLabel = NAV_ITEMS.find((n) => n.id === activeSection)?.label;
  useSectionUrl(activeSection, setActiveSection, SECTION_SLUGS, "analyze",
    sectionLabel ? `${sectionLabel} — NOXEL SPECTRA` : tr("NOXEL SPECTRA : convertir, compresser, vectoriser en ligne"));


  function goToSection(id: string) {
    setActiveSection(id);
    setSidebarOpen(false);
  }

  const [paletteCount, setPaletteCount] = useState(6);
  const [paletteLoading, setPaletteLoading] = useState(false);
  const [paletteError, setPaletteError] = useState<string | null>(null);
  const [palette, setPalette] = useState<PaletteColor[] | null>(null);
  const [copiedHex, setCopiedHex] = useState<string | null>(null);

  const [resizeWidth, setResizeWidth] = useState<string>("");
  const [resizeHeight, setResizeHeight] = useState<string>("");
  const [maintainAspect, setMaintainAspect] = useState(true);
  const [resizeFormat, setResizeFormat] = useState<"original" | Format>("original");
  const [resizeLoading, setResizeLoading] = useState(false);
  const [resizeError, setResizeError] = useState<string | null>(null);
  const [resizeResultUrl, setResizeResultUrl] = useState<string | null>(null);
  const [resizeStats, setResizeStats] = useState<ResizeStats | null>(null);

  const [responsiveFormat, setResponsiveFormat] = useState<Format>("webp");
  const [responsiveQuality, setResponsiveQuality] = useState(80);
  const [responsiveLoading, setResponsiveLoading] = useState(false);
  const [responsiveError, setResponsiveError] = useState<string | null>(null);
  const [responsiveResultUrl, setResponsiveResultUrl] = useState<string | null>(null);
  const [responsiveSrcset, setResponsiveSrcset] = useState<string | null>(null);
  const [responsiveSizes, setResponsiveSizes] = useState<string | null>(null);
  const [srcsetCopied, setSrcsetCopied] = useState(false);

  const [vectorizeColors, setVectorizeColors] = useState(6);
  const [vectorizeFilename, setVectorizeFilename] = useState("vectorized");
  const [vectorizeLoading, setVectorizeLoading] = useState(false);
  const [vectorizeError, setVectorizeError] = useState<string | null>(null);
  const [vectorizeSvg, setVectorizeSvg] = useState<string | null>(null);
  const [vectorizeMeta, setVectorizeMeta] = useState<VectorizeMeta | null>(null);
  const [vectorizeSvgUrl, setVectorizeSvgUrl] = useState<string | null>(null);

  const [detectedColors, setDetectedColors] = useState<string[] | null>(null);
  const [editedColors, setEditedColors] = useState<string[]>([]);
  const [detectLoading, setDetectLoading] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);

  const [faviconLoading, setFaviconLoading] = useState(false);
  const [faviconError, setFaviconError] = useState<string | null>(null);
  const [faviconResultUrl, setFaviconResultUrl] = useState<string | null>(null);

  const [metaCleanLoading, setMetaCleanLoading] = useState(false);
  const [metaCleanError, setMetaCleanError] = useState<string | null>(null);
  const [metaCleanResultUrl, setMetaCleanResultUrl] = useState<string | null>(null);
  const [metaCleanStats, setMetaCleanStats] = useState<MetaCleanStats | null>(null);

  const [rotateAngle, setRotateAngle] = useState(0);
  const [flipHorizontal, setFlipHorizontal] = useState(false);
  const [flipVertical, setFlipVertical] = useState(false);
  const [rotateLoading, setRotateLoading] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotateResultUrl, setRotateResultUrl] = useState<string | null>(null);
  const [rotateDims, setRotateDims] = useState<RotateDims | null>(null);

  const [brightness, setBrightness] = useState(1);
  const [contrast, setContrast] = useState(1);
  const [saturation, setSaturation] = useState(1);
  const [sharpenAmount, setSharpenAmount] = useState(0);
  const [blurAmount, setBlurAmount] = useState(0);
  const [effect, setEffect] = useState<"none" | "grayscale" | "sepia">("none");
  const [invertColors, setInvertColors] = useState(false);
  const [adjustLoading, setAdjustLoading] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [adjustResultUrl, setAdjustResultUrl] = useState<string | null>(null);
  const [filtersTouched, setFiltersTouched] = useState(false);
  const [pixelateSize, setPixelateSize] = useState(0);
  const [reduceNoise, setReduceNoise] = useState(0);
  const [vignetteIntensity, setVignetteIntensity] = useState(0);
  const [quantizeColors, setQuantizeColors] = useState(0);

  const [shadowOffsetX, setShadowOffsetX] = useState(15);
  const [shadowOffsetY, setShadowOffsetY] = useState(15);
  const [shadowBlur, setShadowBlur] = useState(8);
  const [shadowOpacity, setShadowOpacity] = useState(60);
  const [shadowColor, setShadowColor] = useState("#000000");
  const [shadowGradient, setShadowGradient] = useState(false);
  const [shadowStops, setShadowStops] = useState<Stop[]>([{ at: 0, color: "#3ddc84" }, { at: 1, color: "#A855F7" }]);
  const [shadowGradType, setShadowGradType] = useState<"horizontal" | "vertical" | "angle" | "radial">("horizontal");
  const [shadowAngle, setShadowAngle] = useState(45);
  // Fond de l'aperçu : une ombre blanche est invisible sur le damier clair
  const [shadowPreviewBg, setShadowPreviewBg] = useState<"checker" | "dark" | "light">("checker");
  const [shadowLoading, setShadowLoading] = useState(false);
  const [shadowError, setShadowError] = useState<string | null>(null);
  const [shadowResultUrl, setShadowResultUrl] = useState<string | null>(null);

  const [glowIntensity, setGlowIntensity] = useState(12);
  const [glowLoading, setGlowLoading] = useState(false);
  const [glowError, setGlowError] = useState<string | null>(null);
  const [glowResultUrl, setGlowResultUrl] = useState<string | null>(null);

  const [watermarkType, setWatermarkType] = useState<"text" | "logo">("text");
  const [watermarkText, setWatermarkText] = useState("NOXEL");
  const [watermarkColor, setWatermarkColor] = useState("#ffffff");
  const [watermarkLogoFile, setWatermarkLogoFile] = useState<File | null>(null);
  const [watermarkPosition, setWatermarkPosition] = useState("bottom-right");
  const [watermarkOpacity, setWatermarkOpacity] = useState(60);
  const [watermarkSize, setWatermarkSize] = useState(0);
  const [watermarkLoading, setWatermarkLoading] = useState(false);
  const [watermarkError, setWatermarkError] = useState<string | null>(null);
  const [watermarkResultUrl, setWatermarkResultUrl] = useState<string | null>(null);


  const [socialPlatform, setSocialPlatform] = useState<string>(Object.keys(SOCIAL_PRESETS)[0]);
  const [socialPresetIndex, setSocialPresetIndex] = useState(0);
  // Zone choisie dans le cadre de recadrage (pixels de l'image redressée) et taille de l'image
  const socialZone = useRef<Zone | null>(null);
  const [socialNatural, setSocialNatural] = useState<{ width: number; height: number } | null>(null);
  const onSocialZone = useCallback((z: Zone, nat: { width: number; height: number }) => {
    socialZone.current = z;
    setSocialNatural((p) => (p && p.width === nat.width && p.height === nat.height ? p : nat));
  }, []);
  const [socialLoading, setSocialLoading] = useState(false);
  const [socialError, setSocialError] = useState<string | null>(null);
  const [socialResultUrl, setSocialResultUrl] = useState<string | null>(null);
  const [socialStats, setSocialStats] = useState<ResizeStats | null>(null);

  const [cropNaturalWidth, setCropNaturalWidth] = useState(0);
  const [cropNaturalHeight, setCropNaturalHeight] = useState(0);
  const [cropX, setCropX] = useState(0);
  const [cropY, setCropY] = useState(0);
  const [cropWidth, setCropWidth] = useState(0);
  const [cropHeight, setCropHeight] = useState(0);
  const [cropLoading, setCropLoading] = useState(false);
  const [cropError, setCropError] = useState<string | null>(null);
  const [cropResultUrl, setCropResultUrl] = useState<string | null>(null);

  const [bgMode, setBgMode] = useState<"transparent" | "white" | "color">("transparent");
  const [bgColor, setBgColor] = useState("#3ddc84");
  const [bgTrim, setBgTrim] = useState(false);
  const [bgFormat, setBgFormat] = useState<"png" | "webp">("png");
  const [bgLoading, setBgLoading] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  const [bgResultUrl, setBgResultUrl] = useState<string | null>(null);
  const [bgStats, setBgStats] = useState<{ size: number; ext: string } | null>(null);
  const [bgCutout, setBgCutout] = useState<Blob | null>(null); // détourage transparent brut (serveur)

  const apiUrl = import.meta.env.VITE_API_URL || "http://localhost:5000";
  const targetSizeAvailable = TARGET_SIZE_FORMATS.includes(format);

  useEffect(() => {
    if (!vectorizeSvg) {
      setVectorizeSvgUrl(null);
      return;
    }
    const blob = new Blob([vectorizeSvg], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    setVectorizeSvgUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [vectorizeSvg]);

  // Restaure le dernier projet après un rechargement de la page
  useEffect(() => {
    requestPersistence();
    const lastId = getLastProjectId();
    if (!lastId) return;
    loadProject(lastId)
      .then((p) => {
        if (p && p.entries.length > 0) openProject(p, true);
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sauvegarde automatique à chaque changement de l'historique
  useEffect(() => {
    if (!projectId || history.length === 0) return;
    if (skipNextSave.current) {
      skipNextSave.current = false;
      return;
    }
    const timer = setTimeout(() => {
      const snapshot: Project = {
        id: projectId,
        name: projectName,
        createdAt: projectCreatedAt,
        updatedAt: Date.now(),
        historyIndex,
        entries: history.map((h) => ({ file: h.file, label: h.label, lossy: h.lossy, part: h.part })),
      };
      saveProject(snapshot)
        .then(() => {
          setLastProjectId(projectId);
          setProjectError(null);
        })
        .catch((err) => {
          setProjectError(
            isQuotaError(err)
              ? tr("Espace de stockage du navigateur plein — exporte puis supprime d'anciens projets dans « Mes projets ».")
              : tr("Sauvegarde automatique impossible dans ce navigateur (navigation privée ?).")
          );
        });
    }, 600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history, historyIndex, projectId, projectName]);

  useEffect(() => {
    if (activeSection === "projects") refreshProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSection]);

  function currentProjectSnapshot(): Project | null {
    if (!projectId || history.length === 0) return null;
    return {
      id: projectId,
      name: projectName,
      createdAt: projectCreatedAt,
      updatedAt: Date.now(),
      historyIndex,
      entries: history.map((h) => ({ file: h.file, label: h.label, lossy: h.lossy, part: h.part })),
    };
  }

  async function refreshProjects() {
    try {
      const list = await listProjects();
      setProjects(list);
      setProjectThumbs((prev) => {
        Object.values(prev).forEach((u) => URL.revokeObjectURL(u));
        const next: Record<string, string> = {};
        list.forEach((p) => {
          next[p.id] = URL.createObjectURL(p.thumb);
        });
        return next;
      });
      setStorageInfo(await storageEstimate());
    } catch {
      setProjectError(tr("Impossible de lire les projets enregistrés dans ce navigateur."));
    }
  }

  function openProject(p: Project, restored = false) {
    const entries: HistoryEntry[] = p.entries.map((e) => ({
      file: e.file,
      label: e.label,
      lossy: e.lossy,
      part: e.part as RecipePart | undefined,
    }));
    const idx = Math.min(Math.max(p.historyIndex, 0), entries.length - 1);
    skipNextSave.current = true;
    setHistory(entries);
    setHistoryIndex(idx);
    setProjectId(p.id);
    setProjectName(p.name);
    setProjectCreatedAt(p.createdAt);
    setChainError(null);
    setProjectError(null);
    resetStackingParams();
    setWorkingFile(entries[idx].file);
    setLastProjectId(p.id);
    setProjectNotice(restored ? tr("Projet « {a} » restauré.", { a: p.name }) : tr("Projet « {a} » ouvert.", { a: p.name }));
  }

  async function handleOpenProject(id: string) {
    try {
      const p = await loadProject(id);
      if (!p) throw new Error();
      openProject(p);
      goToSection("analyze");
    } catch {
      setProjectError(tr("Impossible d'ouvrir ce projet."));
    }
  }

  function startNewProject() {
    setHistory([]);
    setHistoryIndex(-1);
    setProjectId(null);
    setProjectName("");
    setChainError(null);
    setProjectNotice(null);
    setLastProjectId(null);
    setWorkingFile(null);
  }

  async function handleRenameProject(id: string, currentName: string) {
    const name = window.prompt(tr("Nouveau nom du projet :"), currentName);
    if (!name || !name.trim()) return;
    const clean = name.trim().slice(0, 80);
    try {
      if (id === projectId) {
        setProjectName(clean); // la sauvegarde automatique s'en charge
        const snap = currentProjectSnapshot();
        if (snap) await saveProject({ ...snap, name: clean });
      } else {
        const p = await loadProject(id);
        if (!p) throw new Error();
        await saveProject({ ...p, name: clean, updatedAt: Date.now() });
      }
      await refreshProjects();
    } catch {
      setProjectError(tr("Renommage impossible."));
    }
  }

  async function handleDeleteProject(id: string, name: string) {
    if (!window.confirm(tr("Supprimer définitivement le projet « {a} » ?\nAstuce : exporte-le d'abord si tu veux le garder.", { a: name }))) return;
    try {
      await deleteProject(id);
      if (id === projectId) startNewProject();
      await refreshProjects();
    } catch {
      setProjectError(tr("Suppression impossible."));
    }
  }

  async function handleExportProject(id: string) {
    try {
      const p = id === projectId ? currentProjectSnapshot() : await loadProject(id);
      if (!p) throw new Error();
      const blob = await exportProject(p);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = projectFileName(p.name);
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setProjectError(tr("Export impossible."));
    }
  }

  async function handleImportProject(f: File | null) {
    if (!f) return;
    try {
      const p = await importProject(f);
      await saveProject(p);
      openProject(p);
      setProjectNotice(tr("Projet « {a} » importé et ouvert.", { a: p.name }));
      goToSection("analyze");
    } catch (err) {
      setProjectError(
        isQuotaError(err)
          ? tr("Espace de stockage du navigateur plein — supprime d'anciens projets avant d'importer.")
          : err instanceof Error && err.message
            ? err.message
            : tr("Import impossible.")
      );
    }
  }

  // Point d'entrée des images choisies ou déposées par l'utilisateur :
  // s'il y a des métadonnées, on demande d'abord s'il faut les supprimer.
  async function loadMainFile(f: File | null) {
    if (!f) {
      handleFileChange(null);
      return;
    }
    const meta = await readMetadata(f);
    if (meta) setExifPrompt({ target: "main", files: [f], metas: [meta] });
    else handleFileChange(f);
  }

  async function loadBatchFiles(list: FileList | null) {
    if (!list) return;
    // Copie immédiate : la liste de l'input est vidée juste après l'appel
    const images = Array.from(list).filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    const metas: (ImageMetadata | null)[] = [];
    for (const f of images) metas.push(await readMetadata(f));
    if (metas.some(Boolean)) setExifPrompt({ target: "batch", files: images, metas });
    else addBatchFiles(images);
  }

  async function resolveExifPrompt(strip: boolean) {
    const prompt = exifPrompt;
    if (!prompt || exifBusy) return;
    let files = prompt.files;
    const failed: string[] = [];
    if (strip) {
      setExifBusy(true);
      files = [];
      for (let i = 0; i < prompt.files.length; i++) {
        const f = prompt.files[i];
        if (!prompt.metas[i]) {
          files.push(f);
          continue;
        }
        const r = await stripMetadata(f);
        if (!r.removed) failed.push(f.name);
        files.push(r.file);
      }
      setExifBusy(false);
    }
    setExifPrompt(null);
    const failMsg = failed.length
      ? tr("Impossible de retirer les métadonnées de {a} : fichier d'origine conservé.", { a: failed.map((n) => `« ${n} »`).join(", ") })
      : null;
    if (prompt.target === "main") {
      handleFileChange(files[0]);
      if (failMsg) setChainError(failMsg);
    } else {
      addBatchFiles(files);
      if (failMsg) setBatchError(failMsg);
    }
  }

  function handleFileChange(f: File | null) {
    setHistory(f ? [{ file: f, label: tr("Original"), lossy: false, part: {} }] : []);
    setHistoryIndex(f ? 0 : -1);
    setChainError(null);
    setProjectNotice(null);
    if (f) {
      setProjectId(newProjectId());
      setProjectName(baseName(f.name));
      setProjectCreatedAt(Date.now());
    } else {
      setProjectId(null);
      setLastProjectId(null);
    }
    setWorkingFile(f);
  }

  function setWorkingFile(f: File | null) {
    setFile(f);
    setOriginalPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return f ? URL.createObjectURL(f) : null;
    });
    resetToolResults();
  }

  function resetToolResults() {
    [
      resultUrl, resizeResultUrl, responsiveResultUrl, faviconResultUrl,
      metaCleanResultUrl, rotateResultUrl, adjustResultUrl, cropResultUrl,
      shadowResultUrl, glowResultUrl, socialResultUrl, watermarkResultUrl,
      bgResultUrl,
    ].forEach((u) => {
      if (u) URL.revokeObjectURL(u);
    });
    setResultUrl(null);
    setStats(null);
    setPalette(null);
    setError(null);
    setPaletteError(null);
    setResizeResultUrl(null);
    setResizeStats(null);
    setResizeError(null);
    setVectorizeSvg(null);
    setVectorizeMeta(null);
    setVectorizeError(null);
    setDetectedColors(null);
    setEditedColors([]);
    setDetectError(null);
    setFaviconResultUrl(null);
    setFaviconError(null);
    setAnalyzeResult(null);
    setAnalyzeError(null);
    setResponsiveResultUrl(null);
    setResponsiveSrcset(null);
    setResponsiveSizes(null);
    setResponsiveError(null);
    setMetaCleanResultUrl(null);
    setMetaCleanStats(null);
    setMetaCleanError(null);
    setRotateResultUrl(null);
    setRotateDims(null);
    setRotateError(null);
    setAdjustResultUrl(null);
    setAdjustError(null);
    setFiltersTouched(false);
    setCropResultUrl(null);
    setCropError(null);
    setCropNaturalWidth(0);
    setCropNaturalHeight(0);
    setCropX(0);
    setCropY(0);
    setCropWidth(0);
    setCropHeight(0);
    setShadowResultUrl(null);
    setShadowError(null);
    setGlowResultUrl(null);
    setGlowError(null);
    setSocialResultUrl(null);
    setSocialError(null);
    setSocialStats(null);
    setWatermarkResultUrl(null);
    setWatermarkError(null);
    setBgResultUrl(null);
    setBgError(null);
    setBgStats(null);
    setBgCutout(null);
  }

  function resetStackingParams() {
    // Évite d'appliquer deux fois les mêmes réglages sur l'image déjà modifiée
    setBrightness(1);
    setContrast(1);
    setSaturation(1);
    setSharpenAmount(0);
    setBlurAmount(0);
    setEffect("none");
    setInvertColors(false);
    setPixelateSize(0);
    setReduceNoise(0);
    setVignetteIntensity(0);
    setQuantizeColors(0);
    setRotateAngle(0);
    setFlipHorizontal(false);
    setFlipVertical(false);
  }

  async function continueWith(url: string | null, label: string) {
    if (!url || !file) return;
    setContinuing(true);
    setChainError(null);
    try {
      const blob = await (await fetch(url)).blob();
      const mime = blob.type.startsWith("image/") ? blob.type : file.type;
      const root = history[0] ? baseName(history[0].file.name) : "image";
      const next = new File(
        [blob],
        `${root}-etape${historyIndex + 1}.${extFromMime(mime)}`,
        { type: mime }
      );
      const entry: HistoryEntry = {
        file: next,
        label: label.replace("{fmt}", extFromMime(mime).toUpperCase()),
        lossy: LOSSY_MIME.includes(mime),
        part: recipeParts.current[url] ?? { skip: label.replace(" {fmt}", "") },
      };
      let nextHistory = [...history.slice(0, historyIndex + 1), entry];
      if (nextHistory.length > MAX_HISTORY) {
        // On garde toujours l'original + les étapes les plus récentes
        nextHistory = [nextHistory[0], ...nextHistory.slice(nextHistory.length - (MAX_HISTORY - 1))];
      }
      setHistory(nextHistory);
      setHistoryIndex(nextHistory.length - 1);
      resetStackingParams();
      setWorkingFile(next);
    } catch {
      setChainError(tr("Impossible de reprendre ce résultat — relance l'outil puis réessaie."));
    } finally {
      setContinuing(false);
    }
  }

  function goToStep(index: number) {
    if (index < 0 || index >= history.length || index === historyIndex) return;
    setHistoryIndex(index);
    setChainError(null);
    resetStackingParams();
    setWorkingFile(history[index].file);
  }

  function buildRecipeFromHistory(): { recipe: Recipe; skipped: string[] } {
    const steps: RecipeStep[] = [];
    const output: RecipeOutput = { format: "original", quality: 80 };
    const skipped: string[] = [];
    for (const entry of history.slice(1, historyIndex + 1)) {
      const part = entry.part;
      if (!part || part.skip) {
        skipped.push(part?.skip || entry.label);
        continue;
      }
      if (part.steps) steps.push(...part.steps);
      if (part.output) {
        const o = part.output;
        if (o.format) output.format = o.format;
        if (o.quality) {
          output.quality = o.quality;
          delete output.targetSizeKB;
        }
        if (o.targetSizeKB) output.targetSizeKB = o.targetSizeKB;
        if (o.copyright) output.copyright = o.copyright;
        if (o.rights) output.rights = o.rights;
      }
    }
    return { recipe: { steps, output }, skipped };
  }

  function saveCurrentAsRecipe() {
    const { recipe, skipped } = buildRecipeFromHistory();
    const name = window.prompt(tr("Nom de la recette :"), tr("Ma recette {a}", { a: savedRecipes.length + 1 }));
    if (!name || !name.trim()) return;
    const id = `user-${Date.now()}`;
    setSavedRecipes((prev) => [...prev, { id, name: name.trim().slice(0, 60), recipe }]);
    setBatchRecipeId(id);
    setRecipeNotice(
      tr("Recette « {a} » enregistrée.", { a: name.trim() }) +
        (skipped.length ? tr(" Ignoré (non transposable en lot) : {a}.", { a: skipped.join(", ") }) : "")
    );
  }

  function deleteRecipe(id: string) {
    setSavedRecipes((prev) => prev.filter((r) => r.id !== id));
    if (batchRecipeId === id) setBatchRecipeId(PRESET_RECIPES[0].id);
  }

  function addBatchFiles(images: File[]) {
    setBatchError(null);
    setBatchFiles((prev) => {
      const merged = [...prev, ...images];
      if (merged.length > BATCH_MAX_FILES) {
        setBatchError(tr("{a} images maximum par lot — les suivantes ont été ignorées.", { a: BATCH_MAX_FILES }));
      }
      return merged.slice(0, BATCH_MAX_FILES);
    });
  }

  function clearBatchResult() {
    setBatchResultUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setBatchCounts(null);
  }

  async function handleBatch() {
    const selected = [...PRESET_RECIPES, ...savedRecipes].find((r) => r.id === batchRecipeId);
    if (!selected || batchFiles.length === 0) return;
    const total = batchFiles.reduce((sum, f) => sum + f.size, 0);
    if (total > BATCH_MAX_BYTES) {
      setBatchError(tr("Lot trop lourd ({a}) — 100 Mo maximum au total.", { a: formatBytes(total) }));
      return;
    }

    setBatchLoading(true);
    setBatchError(null);
    clearBatchResult();

    const formData = new FormData();
    batchFiles.forEach((f) => formData.append("files", f));
    formData.append("recipe", JSON.stringify(selected.recipe));

    try {
      const res = await apiFetch(`${apiUrl}/api/batch`, { method: "POST", body: formData });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const ok = Number(res.headers.get("X-Batch-Ok") || 0);
      const failed = Number(res.headers.get("X-Batch-Failed") || 0);
      const blob = await res.blob();
      setBatchResultUrl(URL.createObjectURL(blob));
      setBatchCounts({ ok, failed });
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : tr("Traitement par lots échoué"));
    } finally {
      setBatchLoading(false);
    }
  }

  function renderContinueButton(url: string | null, label: string) {
    if (!url) return null;
    return (
      <HudButton action="continue" compact busy={continuing} onClick={() => continueWith(url, label)} style={{ marginLeft: 12 }} />
    );
  }

  async function handleAnalyze() {
    if (!file) return;
    setAnalyzeLoading(true);
    setAnalyzeError(null);
    setAnalyzeResult(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await apiFetch(`${apiUrl}/api/analyze`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(trServeur(data.error, res.status));
      }
      setAnalyzeResult(data);
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : tr("Analyse échouée"));
    } finally {
      setAnalyzeLoading(false);
    }
  }

  function applyRecommendation() {
    if (!analyzeResult?.recommendation) return;
    const rec = analyzeResult.recommendation;
    if ((FORMATS as readonly string[]).includes(rec.format)) {
      setFormat(rec.format as Format);
    }
    setMode("quality");
    setQuality(rec.quality);
    setActiveSection("convert");
  }

  async function handleConvert() {
    if (!file) return;
    setLoading(true);
    setError(null);
    setResultUrl(null);
    setStats(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("format", format);

    if (mode === "targetSize" && targetSizeAvailable) {
      formData.append("targetSizeKB", String(targetSizeKB));
    } else {
      formData.append("quality", String(quality));
    }

    try {
      const res = await apiFetch(`${apiUrl}/api/convert`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const originalSize = Number(res.headers.get("X-Original-Size") || file.size);
      const outputSize = Number(res.headers.get("X-Output-Size") || 0);
      const reductionPct = Number(res.headers.get("X-Reduction-Pct") || 0);
      const qualityUsed = Number(res.headers.get("X-Quality-Used") || quality);
      const metTarget = res.headers.get("X-Met-Target") !== "false";

      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = mode === "targetSize" && targetSizeAvailable
        ? { output: { format, targetSizeKB } }
        : { output: { format, quality } };
      setResultUrl(outUrl);
      setStats({ originalSize, outputSize, reductionPct, qualityUsed, metTarget });
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("Conversion échouée"));
    } finally {
      setLoading(false);
    }
  }

  async function handleExtractPalette() {
    if (!file) return;
    setPaletteLoading(true);
    setPaletteError(null);
    setPalette(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("count", String(paletteCount));

    try {
      const res = await apiFetch(`${apiUrl}/api/palette`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(trServeur(data.error, res.status));
      }
      setPalette(data.palette);
    } catch (err) {
      setPaletteError(err instanceof Error ? err.message : tr("Extraction échouée"));
    } finally {
      setPaletteLoading(false);
    }
  }

  async function handleResize() {
    if (!file) return;
    if (!resizeWidth && !resizeHeight) {
      setResizeError(tr("Indique au moins une largeur ou une hauteur"));
      return;
    }

    setResizeLoading(true);
    setResizeError(null);
    setResizeResultUrl(null);
    setResizeStats(null);

    const formData = new FormData();
    formData.append("file", file);
    if (resizeWidth) formData.append("width", resizeWidth);
    if (resizeHeight) formData.append("height", resizeHeight);
    formData.append("maintainAspect", String(maintainAspect));
    if (resizeFormat !== "original") formData.append("format", resizeFormat);

    try {
      const res = await apiFetch(`${apiUrl}/api/resize`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const originalWidth = Number(res.headers.get("X-Original-Width") || 0);
      const originalHeight = Number(res.headers.get("X-Original-Height") || 0);
      const outputWidth = Number(res.headers.get("X-Output-Width") || 0);
      const outputHeight = Number(res.headers.get("X-Output-Height") || 0);
      const originalSize = Number(res.headers.get("X-Original-Size") || file.size);
      const outputSize = Number(res.headers.get("X-Output-Size") || 0);

      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = {
        steps: [{
          op: "resize",
          width: resizeWidth ? Number(resizeWidth) : undefined,
          height: resizeHeight ? Number(resizeHeight) : undefined,
          maintainAspect,
        }],
        output: resizeFormat !== "original" ? { format: resizeFormat } : undefined,
      };
      setResizeResultUrl(outUrl);
      setResizeStats({ originalWidth, originalHeight, outputWidth, outputHeight, originalSize, outputSize });
    } catch (err) {
      setResizeError(err instanceof Error ? err.message : tr("Redimensionnement échoué"));
    } finally {
      setResizeLoading(false);
    }
  }

  async function handleGenerateResponsive() {
    if (!file) return;
    setResponsiveLoading(true);
    setResponsiveError(null);
    setResponsiveResultUrl(null);
    setResponsiveSrcset(null);
    setResponsiveSizes(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("format", responsiveFormat);
    formData.append("quality", String(responsiveQuality));

    try {
      const res = await apiFetch(`${apiUrl}/api/responsive`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const srcsetHeader = res.headers.get("X-Srcset");
      const sizesHeader = res.headers.get("X-Sizes-Generated");

      const blob = await res.blob();
      setResponsiveResultUrl(URL.createObjectURL(blob));
      setResponsiveSrcset(srcsetHeader ? decodeURIComponent(srcsetHeader) : null);
      setResponsiveSizes(sizesHeader);
    } catch (err) {
      setResponsiveError(err instanceof Error ? err.message : tr("Génération échouée"));
    } finally {
      setResponsiveLoading(false);
    }
  }

  function copySrcset() {
    if (!responsiveSrcset) return;
    navigator.clipboard.writeText(responsiveSrcset).then(() => {
      setSrcsetCopied(true);
      setTimeout(() => setSrcsetCopied(false), 1200);
    });
  }

  async function handleDetectColors() {
    if (!file) return;
    setDetectLoading(true);
    setDetectError(null);
    setDetectedColors(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("colors", String(vectorizeColors));

    try {
      const res = await apiFetch(`${apiUrl}/api/vectorize-colors`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(trServeur(data.error, res.status));
      }
      const hexes: string[] = data.palette.map((c: { hex: string }) => c.hex);
      setDetectedColors(hexes);
      setEditedColors(hexes);
    } catch (err) {
      setDetectError(err instanceof Error ? err.message : tr("Détection échouée"));
    } finally {
      setDetectLoading(false);
    }
  }

  function updateEditedColor(index: number, value: string) {
    setEditedColors((prev) => {
      const next = [...prev];
      next[index] = value;
      return next;
    });
  }

  function resetEditedColors() {
    if (detectedColors) setEditedColors(detectedColors);
  }

  async function handleVectorize() {
    if (!file) return;
    setVectorizeLoading(true);
    setVectorizeError(null);
    setVectorizeSvg(null);
    setVectorizeMeta(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("colors", String(vectorizeColors));
    if (detectedColors && editedColors.length > 0) {
      formData.append("palette", JSON.stringify(editedColors));
    }

    try {
      const res = await apiFetch(`${apiUrl}/api/vectorize`, {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(trServeur(data.error, res.status));
      }
      setVectorizeSvg(data.svg);
      setVectorizeMeta({ width: data.width, height: data.height, colorsUsed: data.colorsUsed });
    } catch (err) {
      setVectorizeError(err instanceof Error ? err.message : tr("Vectorisation échouée"));
    } finally {
      setVectorizeLoading(false);
    }
  }

  function downloadVectorizedSvg() {
    if (!vectorizeSvg) return;
    const blob = new Blob([vectorizeSvg], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sanitizeFilename(vectorizeFilename)}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleGenerateFavicons() {
    if (!file) return;
    setFaviconLoading(true);
    setFaviconError(null);
    setFaviconResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await apiFetch(`${apiUrl}/api/favicon`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      setFaviconResultUrl(URL.createObjectURL(blob));
    } catch (err) {
      setFaviconError(err instanceof Error ? err.message : tr("Génération échouée"));
    } finally {
      setFaviconLoading(false);
    }
  }

  async function handleStripMetadata() {
    if (!file) return;
    setMetaCleanLoading(true);
    setMetaCleanError(null);
    setMetaCleanResultUrl(null);
    setMetaCleanStats(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await apiFetch(`${apiUrl}/api/strip-metadata`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const originalSize = Number(res.headers.get("X-Original-Size") || file.size);
      const outputSize = Number(res.headers.get("X-Output-Size") || 0);
      const bytesRemoved = Number(res.headers.get("X-Metadata-Bytes-Removed") || 0);
      const grewLarger = res.headers.get("X-Grew-Larger") === "true";
      const cleanedFormat = res.headers.get("X-Format") || "";
      const untouched = res.headers.get("X-Untouched") === "true";

      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = {};
      setMetaCleanResultUrl(outUrl);
      setMetaCleanStats({ originalSize, outputSize, bytesRemoved, grewLarger, format: cleanedFormat, untouched });
    } catch (err) {
      setMetaCleanError(err instanceof Error ? err.message : tr("Nettoyage échoué"));
    } finally {
      setMetaCleanLoading(false);
    }
  }

  async function handleApplySocialPreset() {
    if (!file) return;
    const preset = SOCIAL_PRESETS[socialPlatform][socialPresetIndex];
    if (!preset) return;

    setSocialLoading(true);
    setSocialError(null);
    setSocialResultUrl(null);
    setSocialStats(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("width", String(preset.width));
    formData.append("height", String(preset.height));
    formData.append("maintainAspect", "false");
    formData.append("fit", "cover");
    if (socialZone.current) formData.append("extract", JSON.stringify(socialZone.current));

    try {
      const res = await apiFetch(`${apiUrl}/api/resize`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const originalWidth = Number(res.headers.get("X-Original-Width") || 0);
      const originalHeight = Number(res.headers.get("X-Original-Height") || 0);
      const outputWidth = Number(res.headers.get("X-Output-Width") || 0);
      const outputHeight = Number(res.headers.get("X-Output-Height") || 0);
      const originalSize = Number(res.headers.get("X-Original-Size") || file.size);
      const outputSize = Number(res.headers.get("X-Output-Size") || 0);

      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = { steps: [{ op: "resize", width: preset.width, height: preset.height, maintainAspect: false, allowEnlarge: true, cover: true }] };
      setSocialResultUrl(outUrl);
      setSocialStats({ originalWidth, originalHeight, outputWidth, outputHeight, originalSize, outputSize });
    } catch (err) {
      setSocialError(err instanceof Error ? err.message : tr("Redimensionnement échoué"));
    } finally {
      setSocialLoading(false);
    }
  }

  async function handleGlow() {
    if (!file) return;
    setGlowLoading(true);
    setGlowError(null);
    setGlowResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("intensity", String(glowIntensity));

    try {
      const res = await apiFetch(`${apiUrl}/api/glow`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = { steps: [{ op: "glow", intensity: glowIntensity }] };
      setGlowResultUrl(outUrl);
    } catch (err) {
      setGlowError(err instanceof Error ? err.message : tr("Effet lumineux échoué"));
    } finally {
      setGlowLoading(false);
    }
  }

  async function handleWatermark() {
    if (!file) return;
    setWatermarkLoading(true);
    setWatermarkError(null);
    setWatermarkResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("type", watermarkType);
    formData.append("position", watermarkPosition);
    formData.append("opacity", String(watermarkOpacity));
    formData.append("size", String(watermarkSize));
    if (watermarkType === "text") {
      formData.append("text", watermarkText);
      formData.append("color", watermarkColor);
    } else {
      if (!watermarkLogoFile) {
        setWatermarkError(tr("Choisis d'abord un logo"));
        setWatermarkLoading(false);
        return;
      }
      formData.append("logo", watermarkLogoFile);
    }

    try {
      const res = await apiFetch(`${apiUrl}/api/watermark`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = watermarkType === "text"
        ? { steps: [{ op: "watermarkText", text: watermarkText, color: watermarkColor, position: watermarkPosition, opacity: watermarkOpacity, size: watermarkSize }] }
        : { skip: tr("Filigrane (logo)") };
      setWatermarkResultUrl(outUrl);
    } catch (err) {
      setWatermarkError(err instanceof Error ? err.message : tr("Filigrane échoué"));
    } finally {
      setWatermarkLoading(false);
    }
  }

  // Horizontal = 0°, vertical = 90° (de haut en bas), sinon l'angle choisi
  const shadowGradAngle = shadowGradType === "horizontal" ? 0 : shadowGradType === "vertical" ? 90 : shadowAngle;

  async function handleDropShadow() {
    if (!file) return;
    setShadowLoading(true);
    setShadowError(null);
    setShadowResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("offsetX", String(shadowOffsetX));
    formData.append("offsetY", String(shadowOffsetY));
    formData.append("blur", String(shadowBlur));
    formData.append("opacity", String(shadowOpacity));
    formData.append("color", shadowColor);
    if (shadowGradient) {
      formData.append("stops", JSON.stringify(shadowStops));
      formData.append("gradient", shadowGradType === "radial" ? "radial" : "linear");
      formData.append("angle", String(shadowGradAngle));
    }

    try {
      const res = await apiFetch(`${apiUrl}/api/drop-shadow`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = { steps: [{ op: "shadow", offsetX: shadowOffsetX, offsetY: shadowOffsetY, blur: shadowBlur, opacity: shadowOpacity, color: shadowColor, ...(shadowGradient ? { stops: shadowStops, gradient: shadowGradType === "radial" ? "radial" : "linear", angle: shadowGradAngle } : {}) }] };
      setShadowResultUrl(outUrl);
    } catch (err) {
      setShadowError(err instanceof Error ? err.message : tr("Ombre portée échouée"));
    } finally {
      setShadowLoading(false);
    }
  }

  useEffect(() => {
    if (!file || !filtersTouched) return;
    const timer = setTimeout(() => {
      handleAdjust();
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brightness, contrast, saturation, sharpenAmount, blurAmount, effect, invertColors, pixelateSize, reduceNoise, vignetteIntensity, quantizeColors, filtersTouched]);

  async function handleAdjust() {
    if (!file) return;
    setAdjustLoading(true);
    setAdjustError(null);
    setAdjustResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("brightness", String(brightness));
    formData.append("contrast", String(contrast));
    formData.append("saturation", String(saturation));
    formData.append("sharpen", String(sharpenAmount));
    formData.append("blurAmount", String(blurAmount));
    formData.append("effect", effect);
    formData.append("invert", String(invertColors));
    formData.append("pixelate", String(pixelateSize));
    formData.append("reduceNoise", String(reduceNoise));
    formData.append("vignetteIntensity", String(vignetteIntensity));
    formData.append("quantizeColors", String(quantizeColors));

    try {
      const res = await apiFetch(`${apiUrl}/api/adjust`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = {
        steps: [{
          op: "adjust", brightness, contrast, saturation, sharpen: sharpenAmount, blurAmount,
          effect, invert: invertColors, pixelate: pixelateSize, reduceNoise, vignetteIntensity,
        }],
      };
      setAdjustResultUrl(outUrl);
    } catch (err) {
      setAdjustError(err instanceof Error ? err.message : tr("Ajustement échoué"));
    } finally {
      setAdjustLoading(false);
    }
  }

  async function handleRemoveBackground() {
    if (!file) return;
    setBgLoading(true);
    setBgError(null);
    setBgCutout(null);
    setBgResultUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setBgStats(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await apiFetch(`${apiUrl}/api/remove-background`, { method: "POST", body: formData });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      setBgCutout(await res.blob());
    } catch (err) {
      setBgError(err instanceof Error ? err.message : tr("Suppression d'arrière-plan échouée"));
    } finally {
      setBgLoading(false);
    }
  }

  // Appelé par le pinceau à chaque retouche ou changement d'option
  function handleBgRefined(blob: Blob) {
    const background = bgMode === "white" ? "#ffffff" : bgMode === "color" ? bgColor : "";
    const outUrl = URL.createObjectURL(blob);
    recipeParts.current[outUrl] = {
      steps: [{ op: "removeBg", background: background || undefined, trim: bgTrim }],
      // Sans fond, la recette doit sortir dans un format qui garde la transparence
      output: background ? undefined : { format: bgFormat },
    };
    setBgResultUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return outUrl;
    });
    setBgStats({ size: blob.size, ext: blob.type === "image/webp" ? "webp" : "png" });
  }

  function handleCropImageLoad(e: React.SyntheticEvent<HTMLImageElement>) {
    const img = e.currentTarget;
    if (cropNaturalWidth === 0) {
      setCropNaturalWidth(img.naturalWidth);
      setCropNaturalHeight(img.naturalHeight);
      setCropX(0);
      setCropY(0);
      setCropWidth(img.naturalWidth);
      setCropHeight(img.naturalHeight);
    }
  }

  function resetCrop() {
    setCropX(0);
    setCropY(0);
    setCropWidth(cropNaturalWidth);
    setCropHeight(cropNaturalHeight);
  }

  async function handleCrop() {
    if (!file) return;
    setCropLoading(true);
    setCropError(null);
    setCropResultUrl(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("x", String(cropX));
    formData.append("y", String(cropY));
    formData.append("width", String(cropWidth));
    formData.append("height", String(cropHeight));

    try {
      const res = await apiFetch(`${apiUrl}/api/crop`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }
      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = { skip: tr("Rognage") };
      setCropResultUrl(outUrl);
    } catch (err) {
      setCropError(err instanceof Error ? err.message : tr("Recadrage échoué"));
    } finally {
      setCropLoading(false);
    }
  }

  function adjustAngle(delta: number) {
    setRotateAngle((prev) => {
      let next = prev + delta;
      if (next > 180) next -= 360;
      if (next < -180) next += 360;
      return next;
    });
  }

  async function handleRotate() {
    if (!file) return;
    setRotateLoading(true);
    setRotateError(null);
    setRotateResultUrl(null);
    setRotateDims(null);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("angle", String(rotateAngle));
    formData.append("flipHorizontal", String(flipHorizontal));
    formData.append("flipVertical", String(flipVertical));

    try {
      const res = await apiFetch(`${apiUrl}/api/rotate`, {
        method: "POST",
        body: formData,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(trServeur(data.error, res.status));
      }

      const width = Number(res.headers.get("X-Output-Width") || 0);
      const height = Number(res.headers.get("X-Output-Height") || 0);

      const blob = await res.blob();
      const outUrl = URL.createObjectURL(blob);
      recipeParts.current[outUrl] = { steps: [{ op: "rotate", angle: rotateAngle, flipHorizontal, flipVertical }] };
      setRotateResultUrl(outUrl);
      setRotateDims({ width, height });
    } catch (err) {
      setRotateError(err instanceof Error ? err.message : tr("Rotation échouée"));
    } finally {
      setRotateLoading(false);
    }
  }

  function copyHex(hex: string) {
    navigator.clipboard.writeText(hex).then(() => {
      setCopiedHex(hex);
      setTimeout(() => setCopiedHex(null), 1200);
    });
  }

  // Recherche de la barre du haut : un onglet de l'app s'ouvre sans recharger la page
  const ouvrirDansApp = (url: string) => {
    let u: URL;
    try { u = new URL(url, window.location.href); } catch { return false; }
    if (u.hostname !== "app.noxelspectra.com" && u.host !== window.location.host) return false;
    const slug = u.pathname.replace(/^\/+|\/+$/g, "");
    const id = slug === "" ? "analyze" : Object.keys(SECTION_SLUGS).find((k) => SECTION_SLUGS[k] === slug);
    if (!id || (u.host !== window.location.host && window.location.hostname !== "localhost")) return false;
    setActiveSection(id);
    setSidebarOpen(false);
    return true;
  };

  return (
    <>
      {/* NOXEL Shell 1.1 : barre du haut commune aux 4 sites, logo dans un carré de 150 × 150 px */}
      <header className="nx-bar spectra-bar">
        <a className="nx-bar__brand" href="/" aria-label={tr("NOXEL SPECTRA")}>
          <img src="/noxel_spectra_logo.svg" alt={tr("NOXEL SPECTRA")} className="nx-bar__logo" width={150} height={150} />
        </a>
        <SectionBadge kind="image" label={tr("Images")} />
        <div className="spectra-bar__title">
          <h2 className="nx-page-title" style={{ margin: 0 }}>{NAV_ITEMS.find((n) => n.id === activeSection)?.label ?? tr("NOXEL SPECTRA")}</h2>
          <span className="nx-page-subtitle">{tr("NOXEL SPECTRA · images")}</span>
        </div>
        <img src="/chroma.webp" alt={tr("Chroma, le caméléon de NOXEL SPECTRA")} className="spectra-mascot" width={225} height={150} />
        <div className="nx-bar__right spectra-bar__right">
          {/* NOXEL Shell 1.3 : recherche « app ou guides », comme NOXEL SEO */}
          <NxSearch lang={lang} navigate={ouvrirDansApp} />
          <a className="nx-pill" href="https://video.noxelspectra.com/" rel="noopener" style={{ textDecoration: "none" }}>{tr("Vidéo")}</a>
          <a className="nx-pill" href="https://www.noxelspectra.com/" rel="noopener" style={{ textDecoration: "none" }}><span className="nx-pill__code">?</span> {tr("Aide")}</a>
          <a className="nx-pill" href="https://noxel360.com/" rel="noopener" style={{ textDecoration: "none" }}>{tr("NOXEL360")}</a>
          <LangPill lang={lang} onClick={() => setShowLang(true)} />
          <AccountPill />
        </div>
      </header>
    <div className="app-shell">
      <SpectraMobileNav items={NAV_ITEMS} active={activeSection} onGo={goToSection} />
      <div
        className={`sidebar-backdrop${sidebarOpen ? " open" : ""}`}
        onClick={() => setSidebarOpen(false)}
      />
      <aside className={`sidebar${sidebarOpen ? " open" : ""}`}>
        <nav className="sidebar-nav">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              className={`sidebar-nav-item${activeSection === item.id ? " active" : ""}`}
              onClick={() => goToSection(item.id)}
            >
              <NavIcon id={item.id} fallback={item.icon} />
              {tr(item.label)}
            </button>
          ))}
        </nav>
      </aside>

      <main className="app-main">
        <div style={{ width: "100%", fontFamily: "sans-serif" }}>
      {showLang && (
        <Suspense fallback={null}>
          <NexusSelector locale={lang} onChange={(l) => { setLang(l); setShowLang(false); }} onClose={() => setShowLang(false)} />
        </Suspense>
      )}

      {avisCompte && (
        <div className={`sp-banner${avisCompte.erreur ? " sp-banner--error" : ""}`} role="status">
          <span>{avisCompte.texte}</span>
          <button type="button" aria-label={tr("Fermer")} onClick={() => setAvisCompte(null)}>✕</button>
        </div>
      )}

      {activeSection !== "batch" && activeSection !== "gradient" && activeSection !== "projects" && activeSection !== "ai" && activeSection !== "pricing" && (
      <>
      <div
        className={`dropzone${isDraggingOver ? " dropzone-active" : ""}`}
        style={{ marginTop: 24 }}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDraggingOver(true);
        }}
        onDragLeave={() => setIsDraggingOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDraggingOver(false);
          const droppedFile = e.dataTransfer.files?.[0];
          if (droppedFile) void loadMainFile(droppedFile);
        }}
      >
        <input
          ref={mainFileInputRef}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={(e) => {
            const picked = e.target.files?.[0] || null;
            e.target.value = "";
            void loadMainFile(picked);
          }}
        />
        <HudButton action="choose-file" compact onClick={() => mainFileInputRef.current?.click()} />
        <p style={{ margin: "8px 0 0", fontSize: 13, color: "var(--muted)" }}>
          {tr("ou glisse-dépose une image ici")}
        </p>
        {file && projectId && (
          <p style={{ margin: "6px 0 0", fontSize: 13 }}>
            {tr("Projet :")}{" "}<strong>{projectName}</strong>{" "}
            <span style={{ color: "var(--muted)" }}>
              {tr("— image de travail :")}{" "}{file.name} ({formatBytes(file.size)}{tr(") — sauvegarde automatique")}
            </span>
          </p>
        )}
        {projectNotice && (
          <p style={{ margin: "6px 0 0", fontSize: 13, color: "#3ddc84" }}>
            {projectNotice}{" "}
            <HudButton action="ok" compact onClick={() => setProjectNotice(null)} />
          </p>
        )}
        {projectError && (
          <p style={{ margin: "6px 0 0", fontSize: 13, color: "#c89b3c" }}>{projectError}</p>
        )}
      </div>

      {history.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <HudButton action="undo" compact disabled={historyIndex <= 0} onClick={() => goToStep(historyIndex - 1)} title={tr("Revenir à l'étape précédente")} />
            <HudButton action="redo" compact disabled={historyIndex >= history.length - 1} onClick={() => goToStep(historyIndex + 1)} title={tr("Rétablir l'étape suivante")} />
            {history.map((h, i) => (
              <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {i > 0 && <span style={{ color: "var(--muted)" }}>→</span>}
                <button
                  onClick={() => goToStep(i)}
                  title={`${h.file.name} — ${formatBytes(h.file.size)}${h.lossy ? tr(" — format avec perte") : ""}`}
                  style={{
                    padding: "3px 10px",
                    fontSize: 12,
                    borderRadius: 999,
                    cursor: "pointer",
                    border: i === historyIndex ? "1px solid #3ddc84" : "1px solid rgba(255,255,255,0.15)",
                    background: i === historyIndex ? "rgba(61,220,132,0.15)" : "rgba(255,255,255,0.05)",
                    opacity: i > historyIndex ? 0.45 : 1,
                                        color: i === historyIndex ? "#3ddc84" : "#e6e6e6",
                  }}
                >
                  {tr(h.label)}
                  {h.lossy && i > 0 ? " ⚠" : ""}
                </button>
              </span>
            ))}
          </div>
          {historyIndex > 0 && history[historyIndex]?.lossy && (
            <p style={{ margin: "8px 0 0", fontSize: 12, color: "#c89b3c" }}>
              {tr("⚠ Cette étape est dans un format avec perte (JPG/WebP/AVIF). Chaque outil appliqué ensuite recompresse l'image — pour une qualité maximale, garde la conversion finale pour la dernière étape.")}
            </p>
          )}
          {chainError && <p style={{ margin: "8px 0 0", fontSize: 13, color: "red" }}>{chainError}</p>}
          {historyIndex > 0 && (
            <div style={{ marginTop: 8 }}>
              <HudButton action="save-recipe" compact onClick={saveCurrentAsRecipe} />
            </div>
          )}
          {recipeNotice && (
            <p style={{ margin: "8px 0 0", fontSize: 13, color: "#3ddc84" }}>
              {recipeNotice}{" "}
              <HudButton action="use-batch" compact onClick={() => { setRecipeNotice(null); goToSection("batch"); }} />
            </p>
          )}
        </div>
      )}

      </>
      )}

      {activeSection === "analyze" && (
      <>
      {/* ── Analyser / Smart Optimize ── */}
      <div
        ref={analyzeSectionRef}
        className="glass-panel glass-panel--accent"
        style={{ marginTop: 24 }}
      >
        <h2 style={{ fontSize: 17, margin: "0 0 4px" }}>{tr("✨ Analyser (recommandation intelligente)")}</h2>
        <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
          {tr("Teste plusieurs formats réels et recommande le plus léger pour cette image précise.")}
        </p>

        <HudButton action="analyse" disabled={!file} busy={analyzeLoading} onClick={handleAnalyze} style={{ marginTop: 16 }} />

        {analyzeError && <p style={{ color: "red", marginTop: 16 }}>{analyzeError}</p>}

        {analyzeResult && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 13, color: "#666", marginBottom: 10 }}>
              {analyzeResult.sourceFormat.toUpperCase()} — {analyzeResult.width}×{analyzeResult.height}px —{" "}
              {formatBytes(analyzeResult.originalSize)} —{" "}
              {analyzeResult.imageType === "graphic" ? tr("Graphique/logo") : tr("Photo")}
              {analyzeResult.hasAlpha ? tr(" — Transparent") : ""}
            </div>

            {analyzeResult.notes.length > 0 && (
              <ul style={{ fontSize: 13, color: "#555", paddingLeft: 18, marginBottom: 12 }}>
                {analyzeResult.notes.map((note, i) => (
                  <li key={i}>{trServeur(note)}</li>
                ))}
              </ul>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {analyzeResult.alternatives.map((c) => {
                const isRecommended =
                  analyzeResult.recommendation &&
                  c.format === analyzeResult.recommendation.format &&
                  c.quality === analyzeResult.recommendation.quality;
                return (
                  <div
                    key={c.format}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "8px 12px",
                      borderRadius: 8,
                      background: isRecommended ? "rgba(61,220,132,0.12)" : "rgba(255,255,255,0.06)",
                      border: isRecommended ? "1px solid rgba(61,220,132,0.4)" : "1px solid transparent",
                      fontSize: 14,
                    }}
                  >
                    <span>
                      {isRecommended && "🏆 "}
                      {c.format.toUpperCase()} (q{c.quality})
                    </span>
                    <span>
                      {formatBytes(c.size)}{" "}
                      <span style={{ color: c.savingsPercent >= 0 ? "#2a8a4a" : "#c0392b" }}>
                        ({c.savingsPercent >= 0 ? "-" : "+"}
                        {Math.abs(c.savingsPercent)}%)
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>

            {analyzeResult.recommendation && (
              <HudButton action="use-recommendation" compact onClick={applyRecommendation} style={{ marginTop: 14 }} />
            )}
          </div>
        )}
      </div>

      </>
      )}
      {activeSection === "convert" && (
      <>
      {/* ── Conversion ── */}
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <div ref={convertSectionRef}>
        <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Convertir")}</h2>

        <div style={{ marginTop: 16 }}>
          <label>
            {tr("Format :")}{" "}
            <select
              value={format}
              onChange={(e) => {
                const next = e.target.value as Format;
                setFormat(next);
                if (!TARGET_SIZE_FORMATS.includes(next)) setMode("quality");
              }}
            >
              {FORMATS.map((f) => (
                <option key={f} value={f}>{f.toUpperCase()}</option>
              ))}
            </select>
          </label>
        </div>

        <div style={{ marginTop: 16, display: "flex", gap: 16, alignItems: "center" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <input
              type="radio"
              checked={mode === "quality"}
              onChange={() => setMode("quality")}
            />
            {tr("Qualité manuelle")}
          </label>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              opacity: targetSizeAvailable ? 1 : 0.4,
            }}
            title={targetSizeAvailable ? "" : tr("Pas disponible pour PNG/GIF")}
          >
            <input
              type="radio"
              checked={mode === "targetSize"}
              disabled={!targetSizeAvailable}
              onChange={() => setMode("targetSize")}
            />
            {tr("Taille cible")}
          </label>
        </div>

        {mode === "quality" && (
          <div style={{ marginTop: 12 }}>
            <label>
              {tr("Qualité :")}{" "}<NumberInput label={tr("Qualité")} value={quality} onChange={setQuality} min={1} max={100} />
              <input
                type="range"
                min={1}
                max={100}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
                style={{ marginLeft: 8, verticalAlign: "middle" }}
              />
            </label>
          </div>
        )}

        {mode === "targetSize" && targetSizeAvailable && (
          <div style={{ marginTop: 12 }}>
            <label>
              {tr("Poids max (Ko) :")}{" "}
              <input
                type="number"
                min={1}
                value={targetSizeKB}
                onChange={(e) => setTargetSizeKB(Number(e.target.value))}
                style={{ width: 80 }}
              />
            </label>
            <div style={{ fontSize: 12, color: "#888", marginTop: 4 }}>
              {tr("La qualité sera ajustée automatiquement pour rester sous cette limite.")}
            </div>
          </div>
        )}

        <HudButton action="convert" disabled={!file} busy={loading} onClick={handleConvert} style={{ marginTop: 16 }} />

        {error && <p style={{ color: "red", marginTop: 16 }}>{error}</p>}

        {stats && (
          <div
            style={{
              marginTop: 20,
              padding: 12,
              background: "rgba(255,255,255,0.06)",
              borderRadius: 8,
              fontSize: 14,
            }}
          >
            <div>{tr("Avant :")}{" "}{formatBytes(stats.originalSize)}</div>
            <div>{tr("Après :")}{" "}{formatBytes(stats.outputSize)}</div>
            <div style={{ fontWeight: 600, color: stats.reductionPct >= 0 ? "#2a8a4a" : "#c0392b" }}>
              {stats.reductionPct >= 0
                ? tr("Réduction de {a}%", { a: stats.reductionPct })
                : tr("Augmentation de {a}%", { a: Math.abs(stats.reductionPct) })}
            </div>
            <GainEstimate before={stats.originalSize} after={stats.outputSize} tool="convert" />
            {mode === "targetSize" && (
              <div style={{ marginTop: 4, color: "#888" }}>
                {tr("Qualité utilisée :")}{" "}{stats.qualityUsed}
                {!stats.metTarget && (
                  <span style={{ color: "#c0392b" }}>
                    {" "}
                    {tr("— impossible de descendre sous la limite demandée, taille minimale atteinte")}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {resultUrl && (
          <div style={{ marginTop: 20 }}>
            {originalPreviewUrl ? (
              <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={resultUrl} />
            ) : (
              <img src={resultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", borderRadius: 8 }} />
            )}
            <div style={{ marginTop: 8 }}>
              <HudLink action="download-result" compact href={resultUrl} download={`converted.${format}`} />
            {renderContinueButton(resultUrl, "Conversion {fmt}")}
            </div>
          </div>
        )}
      </div>

      </>
      )}
      {activeSection === "resize" && (
      <>
      {/* ── Redimensionner ── */}
      <div ref={resizeSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Redimensionner")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Change les dimensions de l'image sélectionnée ci-dessus.")}
      </p>

      <div style={{ marginTop: 12, display: "flex", gap: 12, alignItems: "center" }}>
        <label>
          {tr("Largeur (px) :")}{" "}
          <input
            type="number"
            min={1}
            placeholder="auto"
            value={resizeWidth}
            onChange={(e) => setResizeWidth(e.target.value)}
            style={{ width: 90 }}
          />
        </label>
        <label>
          {tr("Hauteur (px) :")}{" "}
          <input
            type="number"
            min={1}
            placeholder="auto"
            value={resizeHeight}
            onChange={(e) => setResizeHeight(e.target.value)}
            style={{ width: 90 }}
          />
        </label>
      </div>

      <div style={{ marginTop: 12 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={maintainAspect}
            onChange={(e) => setMaintainAspect(e.target.checked)}
          />
          {tr("Conserver le ratio (sinon étire exactement à ces dimensions)")}
        </label>
      </div>

      <div style={{ marginTop: 12 }}>
        <label>
          {tr("Format de sortie :")}{" "}
          <select
            value={resizeFormat}
            onChange={(e) => setResizeFormat(e.target.value as "original" | Format)}
          >
            <option value="original">{tr("Garder l'original")}</option>
            {FORMATS.map((f) => (
              <option key={f} value={f}>{f.toUpperCase()}</option>
            ))}
          </select>
        </label>
      </div>

      <HudButton action="resize" disabled={!file} busy={resizeLoading} onClick={handleResize} style={{ marginTop: 16 }} />

      {resizeError && <p style={{ color: "red", marginTop: 16 }}>{resizeError}</p>}

      {resizeStats && (
        <div
          style={{
            marginTop: 20,
            padding: 12,
            background: "rgba(255,255,255,0.06)",
            borderRadius: 8,
            fontSize: 14,
          }}
        >
          <div>
            {tr("Avant :")}{" "}{resizeStats.originalWidth}×{resizeStats.originalHeight}px ({formatBytes(resizeStats.originalSize)})
          </div>
          <div>
            {tr("Après :")}{" "}{resizeStats.outputWidth}×{resizeStats.outputHeight}px ({formatBytes(resizeStats.outputSize)})
          </div>
          <GainEstimate before={resizeStats.originalSize} after={resizeStats.outputSize} tool="resize" />
        </div>
      )}

      {resizeResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={resizeResultUrl} />
          ) : (
            <img src={resizeResultUrl} alt={tr("Résultat redimensionné")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={resizeResultUrl} download="resized" />
            {renderContinueButton(resizeResultUrl, tr("Redimension"))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "crop" && (
      <>
      {/* ── Rogner ── */}
      <div ref={cropSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Rogner")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Ajuste la zone ci-dessous — l'aperçu montre exactement ce qui sera gardé.")}
      </p>

      {originalPreviewUrl && (
        <div style={{ marginTop: 12, position: "relative", display: "inline-block", maxWidth: "100%", overflow: "hidden", borderRadius: 8 }}>
          <img
            src={originalPreviewUrl}
            alt={tr("Aperçu de rognage")}
            onLoad={handleCropImageLoad}
            style={{ display: "block", maxWidth: "100%", height: "auto", borderRadius: 8 }}
          />
          {cropNaturalWidth > 0 && (
            <div
              style={{
                position: "absolute",
                left: `${(cropX / cropNaturalWidth) * 100}%`,
                top: `${(cropY / cropNaturalHeight) * 100}%`,
                width: `${(cropWidth / cropNaturalWidth) * 100}%`,
                height: `${(cropHeight / cropNaturalHeight) * 100}%`,
                border: "2px dashed #fff",
                boxShadow: "0 0 0 9999px rgba(0,0,0,0.5)",
                boxSizing: "border-box",
                pointerEvents: "none",
              }}
            />
          )}
        </div>
      )}

      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 12 }}>
        <label>
          X :{" "}
          <input
            type="number"
            min={0}
            max={Math.max(0, cropNaturalWidth - 1)}
            value={cropX}
            onChange={(e) => setCropX(Number(e.target.value))}
            style={{ width: 80 }}
          />
        </label>
        <label>
          Y :{" "}
          <input
            type="number"
            min={0}
            max={Math.max(0, cropNaturalHeight - 1)}
            value={cropY}
            onChange={(e) => setCropY(Number(e.target.value))}
            style={{ width: 80 }}
          />
        </label>
        <label>
          {tr("Largeur :")}{" "}
          <input
            type="number"
            min={1}
            max={cropNaturalWidth}
            value={cropWidth}
            onChange={(e) => setCropWidth(Number(e.target.value))}
            style={{ width: 80 }}
          />
        </label>
        <label>
          {tr("Hauteur :")}{" "}
          <input
            type="number"
            min={1}
            max={cropNaturalHeight}
            value={cropHeight}
            onChange={(e) => setCropHeight(Number(e.target.value))}
            style={{ width: 80 }}
          />
        </label>
      </div>

      <div style={{ marginTop: 12, display: "flex", gap: 10 }}>
        <HudButton action="reset-crop" compact disabled={!file} onClick={resetCrop} />
        <HudButton action="crop" disabled={!file} busy={cropLoading} onClick={handleCrop} style={{ marginTop: 16 }} />
      </div>

      {cropError && <p style={{ color: "red", marginTop: 16 }}>{cropError}</p>}

      {cropResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={cropResultUrl} />
          ) : (
            <img src={cropResultUrl} alt={tr("Résultat rogné")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={cropResultUrl} download="cropped" />
            {renderContinueButton(cropResultUrl, tr("Rognage"))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "removebg" && (
      <>
      {/* ── Supprimer l'arrière-plan ── */}
      <div ref={bgSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Supprimer l'arrière-plan")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Détoure automatiquement le sujet principal (personne, produit, objet, logo) grâce à une IA. Fonctionne le mieux quand le sujet se détache bien du fond ; un fond de couleur proche du sujet peut laisser un léger halo. Le traitement prend quelques secondes.")}
      </p>

      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 16, alignItems: "center" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="radio" checked={bgMode === "transparent"} onChange={() => setBgMode("transparent")} />
          {tr("Fond transparent")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="radio" checked={bgMode === "white"} onChange={() => setBgMode("white")} />
          {tr("Fond blanc")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="radio" checked={bgMode === "color"} onChange={() => setBgMode("color")} />
          {tr("Couleur")}
          <input
            type="color"
            value={bgColor}
            onChange={(e) => { setBgColor(e.target.value); setBgMode("color"); }}
            style={{ marginLeft: 4 }}
          />
        </label>
      </div>

      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 16, alignItems: "center" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={bgTrim} onChange={(e) => setBgTrim(e.target.checked)} />
          {tr("Recadrer au sujet (retire les bords vides)")}
        </label>
        <label>
          {tr("Format :")}{" "}
          <select value={bgFormat} onChange={(e) => setBgFormat(e.target.value as "png" | "webp")}>
            <option value="png">{tr("PNG (sans perte)")}</option>
            <option value="webp">{tr("WebP (plus léger)")}</option>
          </select>
        </label>
      </div>

      <HudButton action="remove-background" disabled={!file} busy={bgLoading} busyLabel={tr("Détourage en cours… (quelques secondes)")} onClick={handleRemoveBackground} style={{ marginTop: 16 }} />

      {bgError && <p style={{ color: "red", marginTop: 16 }}>{bgError}</p>}

      {bgCutout && file && (
        <Suspense fallback={null}>
        <BgRefiner
          original={file}
          cutout={bgCutout}
          background={bgMode === "white" ? "#ffffff" : bgMode === "color" ? bgColor : null}
          trim={bgTrim}
          format={bgFormat}
          onResult={handleBgRefined}
        />
        </Suspense>
      )}

      {bgResultUrl && bgStats && (
        <div style={{ marginTop: 10 }}>
          <span style={{ fontSize: 13, color: "#888", marginRight: 12 }}>{formatBytes(bgStats.size)}</span>
          <HudLink action="download-result" compact href={bgResultUrl} download={`sans-fond.${bgStats.ext}`} />
          {renderContinueButton(bgResultUrl, tr("Arrière-plan"))}
          <p style={{ fontSize: 12, color: "#888", margin: "6px 0 0" }}>
            {tr("Le fond, le recadrage et le format se changent sans relancer le détourage. Les retouches au pinceau s'appliquent à cette image seulement : dans une recette, l'étape refait le détourage automatique.")}
          </p>
        </div>
      )}
      </>
      )}

      {activeSection === "rotate" && (
      <>
      {/* ── Rotation / Miroir ── */}
      <div ref={rotateSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Rotation / Miroir")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Tourne ou retourne l'image sélectionnée ci-dessus.")}
      </p>

      <div style={{ marginTop: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <HudButton action="rotate-minus" compact onClick={() => adjustAngle(-5)} />
          <input
            type="number"
            value={rotateAngle}
            onChange={(e) => setRotateAngle(Number(e.target.value))}
            style={{ width: 70, textAlign: "center", fontSize: 15, padding: "6px 4px" }}
          />
          <span>°</span>
          <HudButton action="rotate-plus" compact onClick={() => adjustAngle(5)} />
        </div>
        <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
          {[0, 90, 180, 270].map((preset) => (
            <HudButton key={preset} action={`rotate-${preset}` as HudAction} compact selected={rotateAngle === preset} onClick={() => setRotateAngle(preset)} />
          ))}
        </div>
      </div>

      <div style={{ marginTop: 12, display: "flex", gap: 16 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={flipHorizontal}
            onChange={(e) => setFlipHorizontal(e.target.checked)}
          />
          {tr("Miroir horizontal")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={flipVertical}
            onChange={(e) => setFlipVertical(e.target.checked)}
          />
          {tr("Miroir vertical")}
        </label>
      </div>

      <HudButton action="apply-rotation" disabled={!file} busy={rotateLoading} onClick={handleRotate} style={{ marginTop: 16 }} />

      {rotateError && <p style={{ color: "red", marginTop: 16 }}>{rotateError}</p>}

      {rotateResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={rotateResultUrl} />
          ) : (
            <img src={rotateResultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          {rotateDims && (
            <div style={{ marginTop: 8, fontSize: 13, color: "#888" }}>
              {rotateDims.width}×{rotateDims.height}px
            </div>
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={rotateResultUrl} download="rotated" />
            {renderContinueButton(rotateResultUrl, tr("Rotation"))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "adjust" && (
      <>
      {/* ── Filtres / Réglages ── */}
      <div ref={adjustSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Filtres / Réglages")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Ajuste la luminosité, le contraste, la saturation, la netteté ou applique un effet.")}
      </p>

      <div className="controls-grid" style={{ marginTop: 12 }}>
        <label>
          {tr("Luminosité :")}{" "}<NumberInput label={tr("Luminosité")} value={brightness} onChange={(v) => { setBrightness(v); setFiltersTouched(true); }} min={0.3} max={2} step={0.05} />
          <input
            type="range"
            min={0.3}
            max={2}
            step={0.05}
            value={brightness}
            onChange={(e) => { setBrightness(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Contraste :")}{" "}<NumberInput label={tr("Contraste")} value={contrast} onChange={(v) => { setContrast(v); setFiltersTouched(true); }} min={0.3} max={2} step={0.05} />
          <input
            type="range"
            min={0.3}
            max={2}
            step={0.05}
            value={contrast}
            onChange={(e) => { setContrast(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Saturation :")}{" "}<NumberInput label={tr("Saturation")} value={saturation} onChange={(v) => { setSaturation(v); setFiltersTouched(true); }} min={0} max={2} step={0.05} />
          <input
            type="range"
            min={0}
            max={2}
            step={0.05}
            value={saturation}
            onChange={(e) => { setSaturation(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Netteté :")}{" "}<NumberInput label={tr("Netteté")} value={sharpenAmount} onChange={(v) => { setSharpenAmount(v); setFiltersTouched(true); }} min={0} max={10} step={0.5} />
          <input
            type="range"
            min={0}
            max={10}
            step={0.5}
            value={sharpenAmount}
            onChange={(e) => { setSharpenAmount(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Flou :")}{" "}<NumberInput label={tr("Flou")} value={blurAmount} onChange={(v) => { setBlurAmount(v); setFiltersTouched(true); }} min={0} max={20} step={0.5} />
          <input
            type="range"
            min={0}
            max={20}
            step={0.5}
            value={blurAmount}
            onChange={(e) => { setBlurAmount(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Pixeliser :")}{" "}<NumberInput label={tr("Pixeliser")} value={pixelateSize} onChange={(v) => { setPixelateSize(v); setFiltersTouched(true); }} min={0} max={50} />{pixelateSize === 0 && tr(" (désactivé)")}
          <input
            type="range"
            min={0}
            max={50}
            step={1}
            value={pixelateSize}
            onChange={(e) => { setPixelateSize(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Vignette :")}{" "}<NumberInput label={tr("Vignette")} value={vignetteIntensity} onChange={(v) => { setVignetteIntensity(v); setFiltersTouched(true); }} min={0} max={100} unit="%" />{vignetteIntensity === 0 && tr(" (désactivée)")}
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={vignetteIntensity}
            onChange={(e) => { setVignetteIntensity(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Réduction du bruit :")}{" "}
          <select
            value={reduceNoise}
            onChange={(e) => { setReduceNoise(Number(e.target.value)); setFiltersTouched(true); }}
          >
            <option value={0}>{tr("Désactivée")}</option>
            <option value={3}>{tr("Légère")}</option>
            <option value={5}>{tr("Moyenne")}</option>
            <option value={7}>{tr("Forte")}</option>
          </select>
        </label>
        <label>
          {tr("Quantize (nb de couleurs) :")}{" "}<NumberInput label={tr("Nombre de couleurs (quantize)")} value={quantizeColors} onChange={(v) => { setQuantizeColors(v); setFiltersTouched(true); }} min={0} max={256} />{quantizeColors === 0 && tr(" (désactivé)")}
          <input
            type="range"
            min={0}
            max={256}
            step={4}
            value={quantizeColors}
            onChange={(e) => { setQuantizeColors(Number(e.target.value)); setFiltersTouched(true); }}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
          <div style={{ fontSize: 12, color: "#888" }}>
            {tr("Fonctionne uniquement quand le format de sortie est PNG.")}
          </div>
        </label>
      </div>

      <div style={{ marginTop: 12, display: "flex", gap: 16, alignItems: "center" }}>
        <label>
          {tr("Effet :")}{" "}
          <select value={effect} onChange={(e) => { setEffect(e.target.value as "none" | "grayscale" | "sepia"); setFiltersTouched(true); }}>
            <option value="none">{tr("Aucun")}</option>
            <option value="grayscale">{tr("Niveaux de gris")}</option>
            <option value="sepia">{tr("Sépia")}</option>
          </select>
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="checkbox"
            checked={invertColors}
            onChange={(e) => { setInvertColors(e.target.checked); setFiltersTouched(true); }}
          />
          {tr("Inverser les couleurs")}
        </label>
      </div>

      <HudButton action="apply-filters" disabled={!file} busy={adjustLoading} onClick={handleAdjust} style={{ marginTop: 16 }} />

      {adjustError && <p style={{ color: "red", marginTop: 16 }}>{adjustError}</p>}

      {adjustResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={adjustResultUrl} />
          ) : (
            <img src={adjustResultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={adjustResultUrl} download="adjusted" />
            {renderContinueButton(adjustResultUrl, tr("Réglages"))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "responsive" && (
      <>
      {/* ── Tailles responsives / srcset ── */}
      <div ref={responsiveSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Générer des tailles responsives (srcset)")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Produit plusieurs largeurs (320 à 1920px, jamais agrandies au-delà de l'original) et un")}{" "}<code>{tr("srcset")}</code> {tr("prêt à coller dans ton HTML.")}
      </p>

      <div style={{ marginTop: 12, display: "flex", gap: 16, alignItems: "center" }}>
        <label>
          {tr("Format :")}{" "}
          <select
            value={responsiveFormat}
            onChange={(e) => setResponsiveFormat(e.target.value as Format)}
          >
            {FORMATS.filter((f) => f !== "gif").map((f) => (
              <option key={f} value={f}>{f.toUpperCase()}</option>
            ))}
          </select>
        </label>
        <label>
          {tr("Qualité :")}{" "}<NumberInput label={tr("Qualité des tailles responsives")} value={responsiveQuality} onChange={setResponsiveQuality} min={1} max={100} />
          <input
            type="range"
            min={1}
            max={100}
            value={responsiveQuality}
            onChange={(e) => setResponsiveQuality(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle" }}
          />
        </label>
      </div>

      <HudButton action="generate-responsive" disabled={!file} busy={responsiveLoading} onClick={handleGenerateResponsive} style={{ marginTop: 16 }} />

      {responsiveError && <p style={{ color: "red", marginTop: 16 }}>{responsiveError}</p>}

      {responsiveSizes && (
        <div style={{ marginTop: 16, fontSize: 13, color: "#888" }}>
          {tr("Tailles générées :")}{" "}{responsiveSizes.split(",").join("px, ")}px
        </div>
      )}

      {responsiveSrcset && (
        <div style={{ marginTop: 12 }}>
          <div
            style={{
              background: "rgba(255,255,255,0.06)",
              borderRadius: 8,
              padding: 12,
              fontSize: 12,
              fontFamily: "monospace",
              wordBreak: "break-all",
              maxHeight: 120,
              overflowY: "auto",
            }}
          >
            {responsiveSrcset}
          </div>
          <HudButton action="copy-srcset" compact label={srcsetCopied ? tr("Copié !") : undefined} onClick={copySrcset} style={{ marginTop: 8 }} />
        </div>
      )}

      {responsiveResultUrl && (
        <div style={{ marginTop: 16 }}>
          <HudLink action="download-responsive" compact href={responsiveResultUrl} download="responsive-images.zip" />
        </div>
      )}

      </>
      )}
      {activeSection === "palette" && (
      <>
      {/* ── Palette de couleurs ── */}
      <div ref={paletteSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Palette de couleurs")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Extrait les couleurs dominantes de l'image sélectionnée ci-dessus.")}
      </p>

      <div style={{ marginTop: 12 }}>
        <label>
          {tr("Nombre de couleurs :")}{" "}<NumberInput label={tr("Nombre de couleurs de la palette")} value={paletteCount} onChange={setPaletteCount} min={3} max={10} />
          <input
            type="range"
            min={3}
            max={10}
            value={paletteCount}
            onChange={(e) => setPaletteCount(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle" }}
          />
        </label>
      </div>

      <HudButton action="extract-palette" disabled={!file} busy={paletteLoading} onClick={handleExtractPalette} style={{ marginTop: 16 }} />

      {paletteError && <p style={{ color: "red", marginTop: 16 }}>{paletteError}</p>}

      {palette && (
        <div style={{ marginTop: 20 }}>
          <div style={{ display: "flex", borderRadius: 8, overflow: "hidden", height: 60 }}>
            {palette.map((c) => (
              <div
                key={c.hex}
                title={`${c.hex} — ${c.percent}%`}
                style={{ background: c.hex, flexGrow: c.percent, flexBasis: 0 }}
              />
            ))}
          </div>

          <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 10 }}>
            {palette.map((c) => (
              <button
                key={c.hex}
                onClick={() => copyHex(c.hex)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 10px",
                  border: "1px solid #ddd",
                  borderRadius: 6,
                  background: "#fff",
                  cursor: "pointer",
                  fontSize: 13,
                  fontFamily: "monospace",
                }}
              >
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    background: c.hex,
                    border: "1px solid rgba(0,0,0,0.1)",
                    display: "inline-block",
                  }}
                />
                {copiedHex === c.hex ? tr("Copié !") : c.hex}
                <span style={{ color: "#aaa" }}>{c.percent}%</span>
              </button>
            ))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "picker" && (
      <>
      {/* ── Pipette de couleur ── */}
      <div ref={pickerSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Pipette et contraste WCAG")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Survolez l'image sélectionnée ci-dessus : la loupe montre le pixel visé et sa couleur. Un clic la garde en HEX, RGB et HSL, prête à copier. Plus bas, prenez la couleur d'un texte et celle de son fond pour vérifier leur contraste selon les WCAG.")}
      </p>
      <Suspense fallback={null}>
        <ColorPicker key={originalPreviewUrl ?? "aucune"} src={originalPreviewUrl} />
      </Suspense>
      </>
      )}
      {activeSection === "recolor" && (
      <>
      {/* ── Recolorer (remplacer une couleur par un code HEX) ── */}
      <div ref={recolorSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Recolorer une image (code HEX)")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Remplacez une ou plusieurs couleurs de l'image par celles de votre marque : cliquez sur la couleur à changer, entrez le nouveau code HEX, ajustez la tolérance et comparez avant / après. Un SVG reste vectoriel ; une photo garde ses ombres et ses reflets.")}
      </p>
      <Suspense fallback={null}>
        <RecolorTool key={originalPreviewUrl ?? "aucune"} file={file} src={originalPreviewUrl} onUseImage={(f) => { void loadMainFile(f); }} />
      </Suspense>
      </>
      )}
      {activeSection === "vectorize" && (
      <>
      {/* ── Vectoriser ── */}
      <div ref={vectorizeSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Vectoriser (PNG/WebP → SVG)")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Trace l'image en SVG multi-couleurs. Fonctionne mieux sur des logos simples que sur des photos complexes.")}
      </p>

      <div style={{ marginTop: 12 }}>
        <label>
          {tr("Nombre de couleurs :")}{" "}<NumberInput label={tr("Nombre de couleurs à vectoriser")} value={vectorizeColors} onChange={(v) => { setVectorizeColors(v); setDetectedColors(null); setEditedColors([]); }} min={2} max={16} />
          <input
            type="range"
            min={2}
            max={16}
            value={vectorizeColors}
            onChange={(e) => {
              setVectorizeColors(Number(e.target.value));
              setDetectedColors(null);
              setEditedColors([]);
            }}
            style={{ marginLeft: 8, verticalAlign: "middle" }}
          />
        </label>
      </div>

      <div style={{ marginTop: 16, display: "flex", gap: 10 }}>
        <HudButton action="detect-colors" compact disabled={!file} busy={detectLoading} onClick={handleDetectColors} />

        <HudButton action="vectorize" disabled={!file} busy={vectorizeLoading} busyLabel={tr("Vectorisation… (peut prendre un moment)")} onClick={handleVectorize} style={{ marginTop: 16 }} />
      </div>

      {detectError && <p style={{ color: "red", marginTop: 16 }}>{detectError}</p>}

      {detectedColors && (
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13, color: "#888", marginBottom: 8 }}>
            {tr("Ajuste au besoin avant de vectoriser — chaque couleur sera utilisée telle quelle.")}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {editedColors.map((hex, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="color"
                  value={/^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#000000"}
                  onChange={(e) => updateEditedColor(i, e.target.value)}
                  style={{ width: 36, height: 28, padding: 0, border: "1px solid #ddd", borderRadius: 4 }}
                />
                <input
                  type="text"
                  value={hex}
                  onChange={(e) => updateEditedColor(i, e.target.value)}
                  style={{ width: 100, fontFamily: "monospace", fontSize: 13 }}
                />
                {detectedColors[i] !== hex && (
                  <span style={{ fontSize: 12, color: "#888" }}>
                    {tr("(détecté :")}{" "}{detectedColors[i]})
                  </span>
                )}
              </div>
            ))}
          </div>
          <HudButton action="reset-colors" compact onClick={resetEditedColors} style={{ marginTop: 10 }} />
        </div>
      )}

      {vectorizeError && <p style={{ color: "red", marginTop: 16 }}>{vectorizeError}</p>}

      {vectorizeSvg && vectorizeMeta && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl && vectorizeSvgUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={vectorizeSvgUrl} checkered />
          ) : (
            <div
              style={{
                border: "1px solid #ddd",
                borderRadius: 8,
                padding: 12,
                background: "repeating-conic-gradient(#eee 0% 25%, #fff 0% 50%) 50% / 20px 20px",
              }}
              dangerouslySetInnerHTML={{ __html: vectorizeSvg }}
            />
          )}
          <div style={{ marginTop: 8, fontSize: 13, color: "#888" }}>
            {vectorizeMeta.width}×{vectorizeMeta.height}px — {vectorizeMeta.colorsUsed} {tr("couleur(s) utilisée(s)")}
          </div>

          <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8 }}>
            <label style={{ fontSize: 13 }}>
              {tr("Nom du fichier :")}{" "}
              <input
                type="text"
                value={vectorizeFilename}
                onChange={(e) => setVectorizeFilename(e.target.value)}
                placeholder="vectorized"
                style={{ width: 160 }}
              />
              {tr(".svg")}
            </label>
          </div>

          <div style={{ marginTop: 8 }}>
            <HudButton action="download-svg" compact onClick={downloadVectorizedSvg} />
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "favicon" && (
      <>
      {/* ── Favicons ── */}
      <div ref={faviconSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Générer les favicons")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Génère un pack complet à partir de l'image sélectionnée ci-dessus : favicon.ico, favicon-16x16.png, favicon-32x32.png, favicon-48x48.png, apple-touch-icon.png, favicon-192x192.png et favicon-512x512.png.")}
      </p>

      <HudButton action="generate-favicons" disabled={!file} busy={faviconLoading} onClick={handleGenerateFavicons} style={{ marginTop: 16 }} />

      {faviconError && <p style={{ color: "red", marginTop: 16 }}>{faviconError}</p>}

      {faviconResultUrl && (
        <div style={{ marginTop: 16 }}>
          <HudLink action="download-favicons" compact href={faviconResultUrl} download="favicon-package.zip" />
        </div>
      )}

      </>
      )}
      {activeSection === "metaclean" && (
      <>
      {/* ── Nettoyer les métadonnées ── */}
      <div ref={metaCleanSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Nettoyer les métadonnées")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Retire les données EXIF/GPS/ICC embarquées (utile pour la vie privée) sans changer le format ni visiblement la qualité.")}
      </p>

      <HudButton action="clean-metadata" disabled={!file} busy={metaCleanLoading} onClick={handleStripMetadata} style={{ marginTop: 16 }} />

      {metaCleanError && <p style={{ color: "red", marginTop: 16 }}>{metaCleanError}</p>}

      {metaCleanStats && (
        <div
          style={{
            marginTop: 20,
            padding: 12,
            background: "rgba(255,255,255,0.06)",
            borderRadius: 8,
            fontSize: 14,
          }}
        >
          <div>{tr("Avant :")}{" "}{formatBytes(metaCleanStats.originalSize)}</div>
          <div>{tr("Après :")}{" "}{formatBytes(metaCleanStats.outputSize)}</div>
          {metaCleanStats.grewLarger ? (
            <div style={{ marginTop: 6, color: "#c89b3c" }}>
              {tr("Tes métadonnées (EXIF/GPS/ICC) ont bien été retirées.")}{" "}
              {metaCleanStats.format === "png" ? (
                <>
                  {tr("Ce fichier est légèrement plus lourd parce qu'un réencodage sans perte d'un PNG déjà très compact peut faire ça. Pour un vrai gain de poids sur une photo, utilise plutôt")}{" "}<strong>{tr("Convertir")}</strong> {tr("(WebP ou AVIF) en plus de ce nettoyage.")}
                </>
              ) : (
                <>
                  {tr("Ce fichier")}{" "}{metaCleanStats.format.toUpperCase()} {tr("était déjà très compressé : même en baissant la qualité, le réencodage n'a pas pu repasser sous son poids d'origine. Astuce : chaque outil de NOXEL SPECTRA retire déjà les métadonnées, ce nettoyage est inutile après une conversion.")}
                </>
              )}
              {metaCleanStats.bytesRemoved > 0 && (
                <> ({formatBytes(metaCleanStats.bytesRemoved)} {tr("de métadonnées retirées)")}</>
              )}
            </div>
          ) : (
            <div style={{ fontWeight: 600, color: "#2a8a4a" }}>
              {metaCleanStats.bytesRemoved > 0
                ? tr("{a} de métadonnées retirées", { a: formatBytes(metaCleanStats.bytesRemoved) })
                : metaCleanStats.untouched
                  ? tr("Aucune métadonnée trouvée : ton fichier est rendu tel quel, sans réencodage. Pour l'alléger, utilise Convertir ou Redimensionner.")
                  : tr("Aucune métadonnée trouvée dans le fichier")}
            </div>
          )}
        </div>
      )}

      {metaCleanResultUrl && (
        <div style={{ marginTop: 16 }}>
          <HudLink action="download-clean" compact href={metaCleanResultUrl} download="cleaned" />
            {renderContinueButton(metaCleanResultUrl, tr("Métadonnées"))}
        </div>
      )}

      </>
      )}
      {activeSection === "shadow" && (
      <>
      {/* ── Ombre portée ── */}
      <div ref={shadowSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Ombre portée")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Fonctionne mieux sur une image avec transparence (logo, icône vectorisée).")}
      </p>

      <div className="controls-grid" style={{ marginTop: 12 }}>
        <label>
          {tr("Décalage X :")}{" "}<NumberInput label={tr("Décalage X")} value={shadowOffsetX} onChange={setShadowOffsetX} min={-500} max={500} unit="px" />
          <input
            type="range"
            min={-50}
            max={50}
            value={shadowOffsetX}
            onChange={(e) => setShadowOffsetX(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Décalage Y :")}{" "}<NumberInput label={tr("Décalage Y")} value={shadowOffsetY} onChange={setShadowOffsetY} min={-500} max={500} unit="px" />
          <input
            type="range"
            min={-50}
            max={50}
            value={shadowOffsetY}
            onChange={(e) => setShadowOffsetY(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Flou :")}{" "}<NumberInput label={tr("Flou")} value={shadowBlur} onChange={setShadowBlur} min={0} max={100} />
          <input
            type="range"
            min={0}
            max={30}
            value={shadowBlur}
            onChange={(e) => setShadowBlur(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Opacité :")}{" "}<NumberInput label={tr("Opacité de l'ombre")} value={shadowOpacity} onChange={setShadowOpacity} min={0} max={100} unit="%" />
          <input
            type="range"
            min={0}
            max={100}
            value={shadowOpacity}
            onChange={(e) => setShadowOpacity(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
      </div>

      <div className="shadow-colors">
        <div className="shadow-colors__modes" role="radiogroup" aria-label={tr("Couleur de l'ombre")}>
          <label><input type="radio" checked={!shadowGradient} onChange={() => setShadowGradient(false)} /> {tr("Couleur unie")}</label>
          <label><input type="radio" checked={shadowGradient} onChange={() => setShadowGradient(true)} /> {tr("Dégradé")}</label>
        </div>
        {shadowGradient ? (
          <>
            <div className="shadow-colors__row">
              <label>
                {tr("Type :")}
                <select value={shadowGradType} onChange={(e) => setShadowGradType(e.target.value as typeof shadowGradType)}>
                  <option value="horizontal">{tr("Linéaire horizontal (gauche → droite)")}</option>
                  <option value="vertical">{tr("Linéaire vertical (haut → bas)")}</option>
                  <option value="angle">{tr("Linéaire, angle libre")}</option>
                  <option value="radial">{tr("Radial (du centre vers l'extérieur)")}</option>
                </select>
              </label>
              {shadowGradType === "angle" && (
                <label>
                  {tr("Angle :")}{" "}<NumberInput label={tr("Angle du dégradé")} value={shadowAngle} onChange={setShadowAngle} min={0} max={360} unit="°" />
                  <input type="range" min={0} max={360} step={5} value={shadowAngle} onChange={(e) => setShadowAngle(Number(e.target.value))} />
                </label>
              )}
            </div>
            <GradientStops stops={shadowStops} onChange={setShadowStops} />
          </>
        ) : (
          <div className="shadow-colors__row">
            <label>
              {tr("Couleur")}
              <input type="color" value={shadowColor} onChange={(e) => setShadowColor(e.target.value)} />
            </label>
          </div>
        )}
        <div className="shadow-colors__swatches">
          {[["#000000", tr("Noir")], ["#ffffff", tr("Blanc")], ["#3ddc84", tr("Vert NOXEL")], ["#A855F7", tr("Violet NOXEL")]].map(([c, name]) => (
            <button key={c} type="button" className="shadow-swatch" title={name} aria-label={`Ombre ${name.toLowerCase()}`} style={{ background: c }}
              onClick={() => { setShadowGradient(false); setShadowColor(c); }} />
          ))}
          <button type="button" className="shadow-swatch shadow-swatch--gradient" title={tr("Dégradé vert → violet")} aria-label={tr("Ombre en dégradé vert vers violet")}
            onClick={() => { setShadowGradient(true); setShadowStops([{ at: 0, color: "#3ddc84" }, { at: 1, color: "#A855F7" }]); }} />
        </div>
      </div>

      <HudButton action="apply-shadow" disabled={!file} busy={shadowLoading} onClick={handleDropShadow} style={{ marginTop: 16 }} />

      {shadowError && <p style={{ color: "red", marginTop: 16 }}>{shadowError}</p>}

      {shadowResultUrl && (
        <div style={{ marginTop: 20 }}>
          <div className="shadow-preview-bg" role="radiogroup" aria-label={tr("Fond de l'aperçu")}>
            {tr("Fond de l'aperçu :")}
            {([["checker", tr("Damier")], ["dark", tr("Noir")], ["light", tr("Blanc")]] as const).map(([id, name]) => (
              <label key={id}><input type="radio" checked={shadowPreviewBg === id} onChange={() => setShadowPreviewBg(id)} /> {name}</label>
            ))}
          </div>
          <div
            style={{
              border: "1px solid #ddd",
              borderRadius: 8,
              padding: 12,
              background:
                shadowPreviewBg === "dark" ? "#000"
                : shadowPreviewBg === "light" ? "#fff"
                : "repeating-conic-gradient(#eee 0% 25%, #fff 0% 50%) 50% / 20px 20px",
            }}
          >
            <img src={shadowResultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", display: "block" }} />
          </div>
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={shadowResultUrl} download="drop-shadow.png" />
            {renderContinueButton(shadowResultUrl, tr("Ombre"))}
          </div>
        </div>
      )}

      </>
      )}
      {activeSection === "glow" && (
      <>
      {/* ── Effet lumineux (Glow) ── */}
      <div ref={glowSectionRef} />
      <hr style={{ margin: "40px 0 24px", border: "none", borderTop: "1px solid #ddd" }} />

      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Effet lumineux (Glow)")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Ajoute un halo lumineux doux, utile pour des visuels promotionnels.")}
      </p>

      <label>
        {tr("Intensité :")}{" "}<NumberInput label={tr("Intensité de la lueur")} value={glowIntensity} onChange={setGlowIntensity} min={0} max={30} />
        <input
          type="range"
          min={0}
          max={30}
          value={glowIntensity}
          onChange={(e) => setGlowIntensity(Number(e.target.value))}
          style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
        />
      </label>

      <div>
        <HudButton action="apply-glow" disabled={!file} busy={glowLoading} onClick={handleGlow} style={{ marginTop: 16 }} />
      </div>

      {glowError && <p style={{ color: "red", marginTop: 16 }}>{glowError}</p>}

      {glowResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={glowResultUrl} />
          ) : (
            <img src={glowResultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={glowResultUrl} download="glow" />
            {renderContinueButton(glowResultUrl, tr("Lueur"))}
          </div>
        </div>
      )}
      </>
      )}

      {activeSection === "social" && (
      <>
      {/* ── Réseaux sociaux ── */}
      <div ref={socialSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Formats pour réseaux sociaux")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Chaque réseau demande ses propres proportions : une bannière YouTube n'a pas la forme d'une couverture Facebook. Choisis le réseau et le type d'image, puis place le cadre sur la partie de ta photo à garder. L'image est recadrée puis mise aux dimensions exactes, jamais étirée (")}{Object.keys(SOCIAL_PRESETS).length} {tr("réseaux).")}
      </p>

      <div className="controls-grid" style={{ marginTop: 12 }}>
        <label>
          {tr("Réseau :")}{" "}
          <select
            value={socialPlatform}
            onChange={(e) => {
              setSocialPlatform(e.target.value);
              setSocialPresetIndex(0);
            }}
          >
            {SOCIAL_GROUPS.map((g) => (
              <optgroup key={tr(g.group)} label={tr(g.group)}>
                {Object.keys(g.presets).map((platform) => (
                  <option key={platform} value={platform}>{platform}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          {tr("Type d'image :")}{" "}
          <select
            value={socialPresetIndex}
            onChange={(e) => setSocialPresetIndex(Number(e.target.value))}
          >
            {SOCIAL_PRESETS[socialPlatform].map((preset, i) => (
              <option key={tr(preset.label)} value={i}>
                {tr(preset.label)} — {preset.width}×{preset.height}px
              </option>
            ))}
          </select>
        </label>
      </div>

      {(() => {
        const preset = SOCIAL_PRESETS[socialPlatform][socialPresetIndex];
        if (!preset) return null;
        const ratio = preset.width / preset.height;
        const nat = socialNatural;
        const natRatio = nat ? nat.width / nat.height : 0;
        return (
          <>
            <div className="sp-social-info">
              <div><strong>{socialPlatform} · {tr(preset.label)}</strong></div>
              <div>
                {tr("Format demandé :")}{" "}<strong>{preset.width} × {preset.height} px</strong> ({ratioLabel(preset.width, preset.height)})
                {preset.shape === "circle" ? tr(" · affichée en rond") : ""}
              </div>
              {nat && (
                <div>
                  {tr("Ton image :")}{" "}{nat.width} × {nat.height} px ({ratioLabel(nat.width, nat.height)})
                  {Math.abs(natRatio - ratio) / ratio < 0.01
                    ? tr(" · déjà au bon format, rien ne sera coupé")
                    : natRatio > ratio ? tr(" · plus large que le format : on coupe à gauche et à droite")
                    : tr(" · plus haute que le format : on coupe en haut et en bas")}
                </div>
              )}
              {preset.note && <div className="sp-social-info__note">{tr(preset.note)}</div>}
            </div>
            {originalPreviewUrl ? (
              <Suspense fallback={null}>
              <SocialCropper
                key={`${originalPreviewUrl}|${ratio}`}
                src={originalPreviewUrl}
                ratio={ratio}
                shape={preset.shape}
                safe={preset.safe}
                onChange={onSocialZone}
                labels={{
                  frameSize: tr("Taille du cadre"),
                  moveHint: tr("Glisse le cadre (ou utilise les flèches du clavier) pour choisir la partie à garder."),
                  safeZone: tr("Toujours visible"),
                  circle: tr("Affichée en rond"),
                }}
              />
              </Suspense>
            ) : (
              <p style={{ color: "#888", fontSize: 13 }}>{tr("Choisis une image en haut pour placer le cadre.")}</p>
            )}
          </>
        );
      })()}

      <HudButton action="resize-social" label={tr("Recadrer au format")} busyLabel={tr("Recadrage…")} disabled={!file} busy={socialLoading} onClick={handleApplySocialPreset} style={{ marginTop: 16 }} />

      {socialError && <p style={{ color: "red", marginTop: 16 }}>{socialError}</p>}

      {socialStats && (
        <div
          style={{
            marginTop: 20,
            padding: 12,
            background: "rgba(255,255,255,0.06)",
            borderRadius: 8,
            fontSize: 14,
          }}
        >
          <div>
            {tr("Avant :")}{" "}{socialStats.originalWidth}×{socialStats.originalHeight}px ({formatBytes(socialStats.originalSize)})
          </div>
          <div>
            {tr("Après :")}{" "}{socialStats.outputWidth}×{socialStats.outputHeight}px ({formatBytes(socialStats.outputSize)})
          </div>
          <GainEstimate before={socialStats.originalSize} after={socialStats.outputSize} tool="social" />
        </div>
      )}

      {socialResultUrl && (
        <div style={{ marginTop: 20 }}>
          <img src={socialResultUrl} alt={tr("Résultat pour {a}", { a: socialPlatform })}
            className={SOCIAL_PRESETS[socialPlatform][socialPresetIndex]?.shape === "circle" ? tr("sp-social-result sp-social-result--circle") : "sp-social-result"} />
          {SOCIAL_PRESETS[socialPlatform][socialPresetIndex]?.shape === "circle" && (
            <p style={{ color: "#888", fontSize: 12, margin: "6px 0 0" }}>{tr("Aperçu en rond comme sur le réseau ; le fichier reste carré, c'est le réseau qui l'arrondit.")}</p>
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={socialResultUrl} download="social-image" />
            {renderContinueButton(socialResultUrl, socialPlatform)}
          </div>
        </div>
      )}
      </>
      )}

      {activeSection === "editor" && (
      <>
      {/* ── Éditeur ── */}
      <div ref={editorSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Éditeur")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Ajoute du texte, des stickers et des formes sur l'image sélectionnée en haut. Utilise le bouton \"Exporter PNG\" dans la barre d'outils pour télécharger le résultat.")}
      </p>
      <div style={{ marginTop: 12 }}>
        <Suspense fallback={null}>
        <OverlayEditor key={lang} file={file} />
        </Suspense>
      </div>
      </>
      )}

      {activeSection === "gradient" && (
      <>
      {/* ── Dégradé ── */}
      <div ref={gradientSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Dégradé")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Superpose jusqu'à 8 calques — 11 géométries, répétition, 16 modes de fusion, grain — et exporte en PNG, SVG, CSS ou JSON.")}
      </p>
      <div style={{ marginTop: 12 }}>
        <Suspense fallback={null}>
        <GradientTool />
        </Suspense>
      </div>
      </>
      )}

      {activeSection === "watermark" && (
      <>
      {/* ── Filigrane ── */}
      <div ref={watermarkSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Filigrane")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Applique un filigrane texte ou logo sur l'image sélectionnée en haut.")}
      </p>

      <div style={{ marginTop: 12, display: "flex", gap: 16 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="radio"
            checked={watermarkType === "text"}
            onChange={() => setWatermarkType("text")}
          />
          {tr("Texte")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input
            type="radio"
            checked={watermarkType === "logo"}
            onChange={() => setWatermarkType("logo")}
          />
          {tr("Logo")}
        </label>
      </div>

      {watermarkType === "text" ? (
        <div className="controls-grid" style={{ marginTop: 12 }}>
          <label>
            {tr("Texte :")}{" "}
            <input
              type="text"
              value={watermarkText}
              onChange={(e) => setWatermarkText(e.target.value)}
              style={{ width: 160 }}
            />
          </label>
          <label>
            {tr("Couleur")}<input
              type="color"
              value={watermarkColor}
              onChange={(e) => setWatermarkColor(e.target.value)}
              style={{ marginLeft: 8 }}
            />
          </label>
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          <input
            type="file"
            accept="image/*"
            onChange={(e) => setWatermarkLogoFile(e.target.files?.[0] || null)}
          />
        </div>
      )}

      <div className="controls-grid" style={{ marginTop: 12 }}>
        <label>
          {tr("Position :")}{" "}
          <select value={watermarkPosition} onChange={(e) => setWatermarkPosition(e.target.value)}>
            <option value="bottom-right">{tr("Bas droite")}</option>
            <option value="bottom-left">{tr("Bas gauche")}</option>
            <option value="top-right">{tr("Haut droite")}</option>
            <option value="top-left">{tr("Haut gauche")}</option>
            <option value="center">{tr("Centre")}</option>
            <option value="tiled">{tr("Mosaïque (répété)")}</option>
          </select>
        </label>
        <label>
          {tr("Opacité :")}{" "}<NumberInput label={tr("Opacité du filigrane")} value={watermarkOpacity} onChange={setWatermarkOpacity} min={0} max={100} unit="%" />
          <input
            type="range"
            min={0}
            max={100}
            value={watermarkOpacity}
            onChange={(e) => setWatermarkOpacity(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
        <label>
          {tr("Taille :")}{" "}<NumberInput label={tr("Taille du filigrane")} value={watermarkSize} onChange={setWatermarkSize} min={0} max={watermarkType === "text" ? 200 : 60} />{watermarkSize === 0 && " (auto)"}
          <input
            type="range"
            min={0}
            max={watermarkType === "text" ? 200 : 60}
            value={watermarkSize}
            onChange={(e) => setWatermarkSize(Number(e.target.value))}
            style={{ marginLeft: 8, verticalAlign: "middle", width: "100%" }}
          />
        </label>
      </div>

      <HudButton action="apply-watermark" disabled={!file} busy={watermarkLoading} onClick={handleWatermark} style={{ marginTop: 16 }} />

      {watermarkError && <p style={{ color: "red", marginTop: 16 }}>{watermarkError}</p>}

      {watermarkResultUrl && (
        <div style={{ marginTop: 20 }}>
          {originalPreviewUrl ? (
            <BeforeAfterSlider beforeUrl={originalPreviewUrl} afterUrl={watermarkResultUrl} />
          ) : (
            <img src={watermarkResultUrl} alt={tr("Résultat")} style={{ maxWidth: "100%", borderRadius: 8 }} />
          )}
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-result" compact href={watermarkResultUrl} download="watermarked" />
            {renderContinueButton(watermarkResultUrl, tr("Filigrane"))}
          </div>
        </div>
      )}
      </>
      )}

      {activeSection === "projects" && (
      <>
      {/* ── Mes projets ── */}
      <div ref={projectsSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Mes projets")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Chaque image que tu travailles devient un projet, sauvegardé automatiquement avec tout son historique. Tes projets restent dans ce navigateur — ils ne sont jamais envoyés sur nos serveurs. Exporte-les en")}{" "}<strong>{tr(".spectra")}</strong> {tr("pour les garder en lieu sûr ou les ouvrir sur un autre ordinateur.")}
      </p>

      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <HudButton action="new-project" compact onClick={() => { startNewProject(); goToSection("analyze"); }} />
        <HudButton action="import-project" compact onClick={() => projectFileInputRef.current?.click()} />
        <label style={{ display: "none" }}>
          {tr("Ouvrir un fichier .spectra")}
          <input
            ref={projectFileInputRef}
            type="file"
            accept=".spectra,application/zip"
            style={{ display: "none" }}
            onChange={(e) => {
              handleImportProject(e.target.files?.[0] || null);
              e.target.value = "";
            }}
          />
        </label>
        {storageInfo && storageInfo.quota > 0 && (
          <span style={{ fontSize: 12, color: "#888" }}>
            {tr("Espace utilisé dans ce navigateur :")}{" "}{formatBytes(storageInfo.used)} {tr("sur")}{" "}{formatBytes(storageInfo.quota)}
          </span>
        )}
      </div>

      {projectError && <p style={{ color: "#c89b3c", marginTop: 12, fontSize: 13 }}>{projectError}</p>}

      {projects.length === 0 ? (
        <p style={{ marginTop: 20, fontSize: 14, color: "#888" }}>
          {tr("Aucun projet pour l'instant. Charge une image dans n'importe quel outil : le projet est créé et sauvegardé automatiquement.")}
        </p>
      ) : (
        <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 8 }}>
          {projects.map((p) => (
            <div
              key={p.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: 10,
                borderRadius: 8,
                background: "rgba(255,255,255,0.05)",
                border: p.id === projectId ? "1px solid #3ddc84" : "1px solid transparent",
                flexWrap: "wrap",
              }}
            >
              {projectThumbs[p.id] && (
                <img
                  src={projectThumbs[p.id]}
                  alt=""
                  style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6, flexShrink: 0 }}
                />
              )}
              <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                <div style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {p.name}
                  {p.id === projectId && (
                    <span style={{ marginLeft: 8, fontSize: 11, color: "#3ddc84", fontWeight: 400 }}>{tr("● en cours")}</span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: "#888" }}>
                  {p.stepCount} {tr("étape(s) —")}{" "}{formatBytes(p.totalBytes)} {tr("— modifié le")}{" "}
                  {new Date(p.updatedAt).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" })}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <HudButton action="open-project" compact onClick={() => handleOpenProject(p.id)} />
                <HudButton action="rename-project" compact onClick={() => handleRenameProject(p.id, p.name)} />
                <HudButton action="export-project" compact onClick={() => handleExportProject(p.id)} />
                <HudButton action="delete-project" compact onClick={() => handleDeleteProject(p.id, p.name)} />
              </div>
            </div>
          ))}
        </div>
      )}
      </>
      )}

      {activeSection === "batch" && (
      <>
      {/* ── Traitement par lots ── */}
      <div ref={batchSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Traitement par lots")}</h2>
      <p style={{ color: "#888", fontSize: 13, marginTop: 0 }}>
        {tr("Applique une recette à plusieurs images d'un coup (")}{BATCH_MAX_FILES} {tr("max, 100 Mo au total). Les étapes sont appliquées sans perte : l'image n'est compressée qu'une seule fois, à la fin.")}
      </p>

      <div
        className={`dropzone${batchDragging ? " dropzone-active" : ""}`}
        style={{ marginTop: 12 }}
        onDragOver={(e) => {
          e.preventDefault();
          setBatchDragging(true);
        }}
        onDragLeave={() => setBatchDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setBatchDragging(false);
          void loadBatchFiles(e.dataTransfer.files);
        }}
      >
        <input
          ref={batchFileInputRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            void loadBatchFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <p style={{ margin: "8px 0 0", fontSize: 13, color: "var(--muted)" }}>
          <HudButton action="choose-files" compact onClick={() => batchFileInputRef.current?.click()} />{" "}
          {tr("ou glisse-dépose plusieurs images ici")}
        </p>
      </div>

      {batchFiles.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 13, color: "#888", marginBottom: 6 }}>
            {batchFiles.length} {tr("image(s) —")}{" "}{formatBytes(batchFiles.reduce((s, f) => s + f.size, 0))}
            <HudButton action="remove-all" compact onClick={() => { setBatchFiles([]); setBatchError(null); clearBatchResult(); }} style={{ marginLeft: 12 }} />
          </div>
          <div style={{ maxHeight: 180, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
            {batchFiles.map((f, i) => (
              <div
                key={`${f.name}-${i}`}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "4px 10px",
                  borderRadius: 6,
                  background: "rgba(255,255,255,0.05)",
                  fontSize: 13,
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {f.name} <span style={{ color: "#888" }}>({formatBytes(f.size)})</span>
                </span>
                <HudButton action="remove-image" iconOnly label={tr("Retirer {a}", { a: f.name })} onClick={() => setBatchFiles((prev) => prev.filter((_, j) => j !== i))} />
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        <label>
          {tr("Recette :")}{" "}
          <select value={batchRecipeId} onChange={(e) => setBatchRecipeId(e.target.value)}>
            <optgroup label={tr("Prédéfinies")} style={{ color: "#3ddc84", background: "#0b0f14", fontStyle: "normal" }}>
              {PRESET_RECIPES.map((r) => (
                <option key={r.id} value={r.id}>{tr(r.name)}</option>
              ))}
            </optgroup>
            {savedRecipes.length > 0 && (
              <optgroup label={tr("Mes recettes")} style={{ color: "#3ddc84", background: "#0b0f14", fontStyle: "normal" }}>
                {savedRecipes.map((r) => (
                  <option key={r.id} value={r.id}>{tr(r.name)}</option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        {savedRecipes.some((r) => r.id === batchRecipeId) && (
          <HudButton action="delete-recipe" compact onClick={() => { if (window.confirm(tr("Supprimer cette recette ?"))) deleteRecipe(batchRecipeId); }} style={{ marginLeft: 8 }} />
        )}
      </div>

      {(() => {
        const selected = [...PRESET_RECIPES, ...savedRecipes].find((r) => r.id === batchRecipeId);
        if (!selected) return null;
        return (
          <ol style={{ fontSize: 13, color: "#aaa", paddingLeft: 20, margin: "10px 0 0" }}>
            {describeRecipe(selected.recipe).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        );
      })()}

      <p style={{ fontSize: 12, color: "#888", margin: "10px 0 0" }}>
        {tr("Astuce : bâtis ta chaîne sur une seule image avec « ➜ Continuer », puis clique sur « 💾 Enregistrer comme recette » dans la barre d'historique.")}
      </p>

      <HudButton action="process-batch" disabled={batchFiles.length === 0} busy={batchLoading}
        label={tr("Traiter {a} image(s)", { a: batchFiles.length })}
        busyLabel={tr("Traitement de {a} image(s)…", { a: batchFiles.length })}
        onClick={handleBatch} style={{ marginTop: 16 }} />

      {batchError && <p style={{ color: "red", marginTop: 16 }}>{batchError}</p>}

      {batchCounts && batchResultUrl && (
        <div
          style={{
            marginTop: 20,
            padding: 12,
            background: "rgba(255,255,255,0.06)",
            borderRadius: 8,
            fontSize: 14,
          }}
        >
          <div style={{ fontWeight: 600, color: batchCounts.failed === 0 ? "#2a8a4a" : "#c89b3c" }}>
            {batchCounts.ok} {tr("réussie(s)")}{batchCounts.failed > 0 ? tr(", {a} en échec (détails dans rapport.txt)", { a: batchCounts.failed }) : ""}
          </div>
          <div style={{ marginTop: 8 }}>
            <HudLink action="download-batch" compact href={batchResultUrl} download="noxel-spectra-lot.zip" />
          </div>
        </div>
      )}
      </>
      )}

      {activeSection === "ai" && (
      <>
      {/* ── Dessin IA (FLUX.2 [pro], crédits) ── */}
      <div ref={aiSectionRef} />
      <p style={{ color: "#888", fontSize: 13, marginTop: 16 }}>
        {tr("Décris une image et l'IA la dessine. Tu peux ensuite la retoucher, la redimensionner pour les réseaux ou la convertir avec les autres outils de NOXEL SPECTRA.")}
      </p>
      <Suspense fallback={null}>
      <AiDrawTool onUseImage={(f) => { void loadMainFile(f); goToSection("adjust"); }} />
      </Suspense>
      </>
      )}

      {activeSection === "pricing" && (
      <>
      <div ref={pricingSectionRef} />
      <Suspense fallback={null}>
      <PricingPage />
      </Suspense>
      </>
      )}

      {activeSection === "copyright" && (
      <>
      {/* ── Auteur, droits et licence ── */}
      <div ref={copyrightSectionRef} />
      <h2 style={{ fontSize: 18, marginBottom: 4 }}>{tr("Auteur, droits et licence")}</h2>
      <Suspense fallback={null}>
      <RightsTool
        file={file}
        apiUrl={apiUrl}
        renderContinueButton={renderContinueButton}
        registerRecipePart={(url, rights) => {
          recipeParts.current[url] = { output: { rights } };
        }}
      />
      </Suspense>
      </>
      )}
        </div>
      </main>
      {loginOpen && <LoginModal onClose={() => setLoginOpen(false)} />}
      {/* Nivo, l'assistant de support NOXEL (faits de SPECTRA, API de NOXEL SEO) */}
      <NivoChat locale={lang} site="spectra" />
      <Suspense fallback={null}><NoxelBrandHost api={apiUrl} module="spectra" /></Suspense>
      {exifPrompt && (
        <ExifNotice
          items={exifPrompt.files.flatMap((f, i) => {
            const meta = exifPrompt.metas[i];
            return meta ? [{ name: f.name, meta }] : [];
          })}
          total={exifPrompt.files.length}
          busy={exifBusy}
          onStrip={() => void resolveExifPrompt(true)}
          onKeep={() => void resolveExifPrompt(false)}
        />
      )}
    </div>
    </>
  );
}
