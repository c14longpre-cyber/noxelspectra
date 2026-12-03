import * as Sentry from "@sentry/node";
import { hasMetadata, metadataBytes } from "./metadataCheck";

// Vie privée : aucune donnée personnelle envoyée à Sentry (pas d'IP, pas de
// corps de requête, pas de cookies, pas de query string, pas d'utilisateur).
const SENSITIVE_HEADERS = ["cookie", "authorization", "x-forwarded-for", "x-real-ip", "forwarded", "referer", "user-agent"];

Sentry.init({
  dsn:
    process.env.SENTRY_DSN ||
    "https://ba780166e2a30533cb4531f9f15a47ae@o4512186773078016.ingest.us.sentry.io/4512186795229184",
  // @sentry/node 11 a remplacé `sendDefaultPii` par `dataCollection` :
  // on coupe explicitement chaque catégorie de données personnelles.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: { deny: SENSITIVE_HEADERS }, response: false },
    httpBodies: [],
    urlQueryParams: false,
    stackFrameVariables: false,
  },
  integrations: [Sentry.httpIntegration({ maxRequestBodySize: "none" })],
  beforeSend(event) {
    if (event.request) {
      delete event.request.data;
      delete event.request.cookies;
      delete event.request.query_string;
      const headers = event.request.headers;
      if (headers) {
        for (const key of Object.keys(headers)) {
          if (SENSITIVE_HEADERS.includes(key.toLowerCase())) delete headers[key];
        }
      }
    }
    delete event.user;
    return event;
  },
});
import express from "express";
import cors from "cors";
import multer from "multer";
import sharp, { type Metadata } from "sharp";
import dotenv from "dotenv";
import archiver = require("archiver");
import { pngsToIco } from "./ico";
import helmet from "helmet";
import { Potrace } from "potrace";
import { parseRecipe, runRecipe, mapWithLimit, shadowLayer, parseShadowStops } from "./ops";
import { removeBackground, bgModelAvailable, BG_MODEL_NAME, BgOccupe } from "./bgremove";
import { parseRights, hasRights, readRights, missingAfterExport, applyRights } from "./rights";
import { renderTextOverlay } from "./textOverlay";
import cookieParser from "cookie-parser";
import authRoutes from "./account/auth.routes";
import oauthRoutes from "./account/oauth.routes";
import { billingRouter, stripeWebhook } from "./account/billing.routes";
import { aiRouter } from "./account/ai.routes";
import { codesRouter } from "./account/codes.routes";
import { ssoRouter } from "./account/sso.routes";
import { quotaOutils } from "./account/middleware";
import { rateLimit } from "express-rate-limit";
import { PLANS } from "./account/plans";
import { comptesActifs } from "./account/config";
import { routeurMarque } from "./account/noxelBrand";
import { requireUser as requireUserBrand } from "./account/middleware";
import { getSupabase as getSupabaseBrand } from "./account/supabase";
import { journalRouter } from "./account/journal.routes";

dotenv.config();

type SupportedFormat = "jpeg" | "png" | "webp" | "avif" | "gif";

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.substring(0, 2), 16) || 0;
  const g = parseInt(clean.substring(2, 4), 16) || 0;
  const b = parseInt(clean.substring(4, 6), 16) || 0;
  return { r, g, b };
}

// Sharp signale l'AVIF comme « heif » (compression av1). Sans cette
// correction, tout outil qui garde le format d'origine transformait
// silencieusement un AVIF en PNG (fichier 4x plus lourd).
function detectFormat(meta: { format?: string; compression?: string }, fallback: string): string {
  if (meta.format === "heif" && meta.compression === "av1") return "avif";
  return meta.format || fallback;
}

// Photos de téléphone : l'orientation est une étiquette EXIF que les navigateurs
// appliquent à l'affichage. Sharp ne recopie pas l'EXIF, donc sans autoOrient
// l'image produite sortait couchée. Toutes les routes travaillent sur l'image
// redressée, et ses dimensions sont celles que l'utilisateur voit.
const oriented = (buf: Buffer) => sharp(buf, { autoOrient: true, limitInputPixels: MAX_INPUT_PIXELS });

// Mémoire limitée sur Railway : pas de cache d'images entre les requêtes, 2 fils par opération
sharp.cache(false);
sharp.concurrency(2);
function orientedSize(meta: Metadata): { width: number; height: number } {
  return meta.autoOrient || { width: meta.width || 0, height: meta.height || 0 };
}

// Nombre d'un champ de formulaire, borné. Contrairement à `parseFloat(v) || défaut`,
// un 0 envoyé par l'interface reste 0 (saturation 0, décalage 0, opacité 0…).
function num(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
// Au-delà, une seule requête pourrait réclamer des gigaoctets de mémoire
const MAX_OUTPUT_SIDE = 12000;
// Image reçue : 50 mégapixels au plus (photo de 8 000 × 6 000), lu dans l'en-tête sans décoder
const MAX_INPUT_PIXELS = 50_000_000;

// Refuse une image trop grande ou illisible AVANT tout traitement (une « bombe » de quelques Ko
// peut déclarer 100 000 × 100 000 pixels et réclamer des dizaines de gigaoctets au décodage)
async function limiteImage(req: express.Request, res: express.Response, next: express.NextFunction) {
  const fichiers: Express.Multer.File[] = [];
  if (req.file) fichiers.push(req.file);
  if (Array.isArray(req.files)) fichiers.push(...req.files);
  else if (req.files) for (const liste of Object.values(req.files)) fichiers.push(...liste);
  for (const f of fichiers) {
    if (f.mimetype === "image/svg+xml" || /\.svg$/i.test(f.originalname)) continue;
    try {
      const m = await sharp(f.buffer, { limitInputPixels: false }).metadata();
      const px = (m.width || 0) * (m.height || 0) * Math.max(1, m.pages || 1);
      if (px > MAX_INPUT_PIXELS) {
        return res.status(413).json({ ok: false, code: "image_too_large", error: `Image trop grande (${m.width} × ${m.height} px). Maximum : 50 mégapixels, par exemple 8 000 × 6 000.` });
      }
    } catch {
      return res.status(400).json({ ok: false, code: "unreadable_image", error: "Fichier illisible ou format d'image non pris en charge." });
    }
  }
  next();
}

// Fichier qui n'est pas une image (ou image abîmée) : erreur de l'utilisateur, pas du serveur
const UNREADABLE = /unsupported image format|input buffer|corrupt|premature end|not a known file format|bad seek|vipsjpeg|pngload|webpload|heifload/i;
function sendFailure(res: express.Response, err: unknown, message: string) {
  if (err instanceof BgOccupe) {
    res.setHeader("Retry-After", "60");
    return res.status(503).json({ ok: false, code: "busy", error: err.message });
  }
  if (err instanceof Error && /pixel limit/i.test(err.message)) {
    return res.status(413).json({ ok: false, code: "image_too_large", error: "Image trop grande. Maximum : 50 mégapixels, par exemple 8 000 × 6 000." });
  }
  if (err instanceof Error && UNREADABLE.test(err.message)) {
    return res.status(400).json({ ok: false, error: "Ce fichier n'est pas une image lisible (JPEG, PNG, WebP, AVIF, GIF, TIFF ou SVG)" });
  }
  return res.status(500).json({ ok: false, error: message });
}

const app = express();
const PORT = process.env.PORT || 5000;

// ALLOWED_ORIGINS (comma-separated) restricts CORS.
// Unset in production: only the official NOXEL Spectra domains are allowed.
// Unset outside production: all origins are allowed (local dev).
const DEFAULT_PRODUCTION_ORIGINS = [
  "https://noxelspectra.com",
  "https://www.noxelspectra.com",
  "https://app.noxelspectra.com",
  "https://video.noxelspectra.com",
];
let allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
if (allowedOrigins.length === 0 && process.env.NODE_ENV === "production") {
  allowedOrigins = DEFAULT_PRODUCTION_ORIGINS;
  console.warn(
    "ALLOWED_ORIGINS non défini : liste CORS par défaut utilisée (" + DEFAULT_PRODUCTION_ORIGINS.join(", ") + ")"
  );
}

// Derrière le proxy de Railway : req.ip = adresse du visiteur (quotas et limites de connexion)
app.set("trust proxy", 1);

// En-têtes de sécurité (API seulement : pas de page HTML). Les images et fichiers produits sont lus
// par app., video. et www.noxelspectra.com, d'où la politique de ressources « cross-origin ».
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
    credentials: true,  // cookie de session SPECTRA
    exposedHeaders: ["X-Original-Width", "X-Original-Height", "X-Output-Width", "X-Output-Height", "X-Original-Size", "X-Output-Size", "X-Quota-Limit", "X-Quota-Remaining", "X-Credits-Remaining", "X-Credits-Used"],
  })
);
app.use(cookieParser());
// Webhook Stripe : corps brut (signature), donc AVANT express.json()
app.post("/api/billing/webhook", express.raw({ type: "application/json" }), stripeWebhook);
app.use(express.json({ limit: "100kb" }));

// Filtres / réglages : l'app redemande un aperçu à chaque mouvement de curseur (après 500 ms) ;
// ces aperçus ne comptent pas dans le quota du jour, seulement dans une limite de cadence par adresse.
const apercuLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-6", legacyHeaders: false,
  message: { ok: false, code: "rate_limited", error: "Trop d'aperçus d'affilée : attends quelques secondes." } });

// Comptes, forfaits et dessin IA (facultatifs : sans configuration, les routes répondent 503)
// GitHub, LinkedIn, Microsoft et GET /api/auth/providers avant les autres routes de compte
app.use("/api/auth", ssoRouter);
app.use("/api/auth", oauthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api", billingRouter);
app.use("/api", aiRouter);
// NOXEL Brand 1.0 : profil de marque commun aux modules (account/noxelBrand.ts, identique dans les 4 backends)
app.use("/api/brand", routeurMarque({ module: "spectra", getSupabase: getSupabaseBrand, requireAuth: requireUserBrand, userIdOf: (req) => (req as any).demandeur?.user?.id }));
app.use("/api", codesRouter);
app.use("/api", journalRouter); // journal commun : images allégées pour un site venu de NOXEL SEO
if (!comptesActifs()) console.warn("Comptes SPECTRA désactivés (SPECTRA_JWT_SECRET, SUPABASE_URL ou SUPABASE_SERVICE_KEY manquant) : outils gratuits seulement.");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB max
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "NOXEL Spectra", version: "0.1.0", backgroundRemoval: bgModelAvailable() ? BG_MODEL_NAME : false });
});

// Formats where "quality" meaningfully controls output size — target-size search only applies here
const QUALITY_ADJUSTABLE_FORMATS = ["jpeg", "webp", "avif"];

function encodeAtQuality(
  buffer: Buffer,
  format: SupportedFormat,
  quality: number
): Promise<Buffer> {
  let pipeline = oriented(buffer);
  switch (format) {
    case "jpeg":
      pipeline = pipeline.jpeg({ quality });
      break;
    case "webp":
      pipeline = pipeline.webp({ quality });
      break;
    case "avif":
      pipeline = pipeline.avif({ quality });
      break;
    case "png":
      pipeline = pipeline.png({ compressionLevel: 9 });
      break;
    case "gif":
      pipeline = pipeline.gif();
      break;
  }
  return pipeline.toBuffer();
}

// Binary search for the highest quality that stays under targetBytes.
// Caps at 7 iterations — enough precision (±1 quality step) without excessive re-encoding.
async function encodeToTargetSize(
  buffer: Buffer,
  format: SupportedFormat,
  targetBytes: number
): Promise<{ output: Buffer; qualityUsed: number; metTarget: boolean }> {
  let low = 1;
  let high = 100;
  let best: Buffer | null = null;
  let bestQuality = 1;

  for (let i = 0; i < 7; i++) {
    const mid = Math.floor((low + high) / 2);
    const candidate = await encodeAtQuality(buffer, format, mid);
    if (candidate.length <= targetBytes) {
      best = candidate;
      bestQuality = mid;
      low = mid + 1; // room to try higher quality, still under target
    } else {
      high = mid - 1;
    }
    if (low > high) break;
  }

  if (best) {
    return { output: best, qualityUsed: bestQuality, metTarget: true };
  }

  // Even quality=1 exceeds the target — return the smallest we can produce.
  const smallest = await encodeAtQuality(buffer, format, 1);
  return { output: smallest, qualityUsed: 1, metTarget: false };
}

// POST /api/convert — multipart form:
//   file            required
//   format          jpeg|png|webp|avif|gif
//   quality         1-100 (manual mode, ignored if targetSizeKB is set)
//   targetSizeKB    optional — auto-search for the best quality under this size
//                   (jpeg/webp/avif only; ignored for png/gif)
app.post("/api/convert", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const format = (req.body.format || "webp") as SupportedFormat;
    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    if (!allowedFormats.includes(format)) {
      return res.status(400).json({ ok: false, error: `Format non pris en charge : ${format}` });
    }

    const originalSize = req.file.size;
    const targetSizeKBRaw = req.body.targetSizeKB ? parseInt(req.body.targetSizeKB) : null;
    const useTargetSize =
      targetSizeKBRaw && targetSizeKBRaw > 0 && QUALITY_ADJUSTABLE_FORMATS.includes(format);

    let outputBuffer: Buffer;
    let qualityUsed: number;
    let metTarget = true;

    if (useTargetSize) {
      const targetBytes = targetSizeKBRaw! * 1024;
      const result = await encodeToTargetSize(req.file.buffer, format, targetBytes);
      outputBuffer = result.output;
      qualityUsed = result.qualityUsed;
      metTarget = result.metTarget;
    } else {
      const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 75));
      outputBuffer = await encodeAtQuality(req.file.buffer, format, quality);
      qualityUsed = quality;
    }

    const mimeType = format === "jpeg" ? "image/jpeg" : `image/${format}`;
    const outputSize = outputBuffer.length;
    const reductionPct = Math.round((1 - outputSize / originalSize) * 100);

    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="converted.${format}"`);
    res.setHeader("X-Original-Size", String(originalSize));
    res.setHeader("X-Output-Size", String(outputSize));
    res.setHeader("X-Reduction-Pct", String(reductionPct));
    res.setHeader("X-Quality-Used", String(qualityUsed));
    res.setHeader("X-Met-Target", String(metTarget));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Original-Size, X-Output-Size, X-Reduction-Pct, X-Quality-Used, X-Met-Target"
    );

    return res.send(outputBuffer);
  } catch (err) {
    console.error("Conversion error:", err);
    return sendFailure(res, err, "Conversion échouée");
  }
});

// POST /api/palette — multipart form: file, count (3-10, default 6)
// Returns dominant colors as hex + percentage of image they cover.
app.post("/api/palette", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const count = Math.min(10, Math.max(3, parseInt(req.body.count) || 6));

    // Downscale first — palette extraction doesn't need full resolution,
    // and it keeps this fast even on large uploads.
    const { data, info } = await oriented(req.file.buffer)
      .resize(200, 200, { fit: "inside", withoutEnlargement: true })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const channels = info.channels; // 3 (RGB) since alpha removed
    const totalPixels = data.length / channels;

    // Quantize each channel to 16 levels (4 bits) to bucket visually similar
    // colors together, then average the actual pixel values within each
    // bucket for an accurate representative color (not just the bucket center).
    const buckets = new Map();

    for (let i = 0; i < data.length; i += channels) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const key = (r >> 4) + "-" + (g >> 4) + "-" + (b >> 4);

      const existing = buckets.get(key);
      if (existing) {
        existing.count++;
        existing.r += r;
        existing.g += g;
        existing.b += b;
      } else {
        buckets.set(key, { count: 1, r, g, b });
      }
    }

    const allBuckets = [...buckets.values()].sort((a, b) => b.count - a.count);

    // Pure frequency ranking tends to return several near-identical dark or
    // near-identical light shades from a busy background, crowding out
    // smaller-but-visually-distinct accent colors. Greedily pick buckets
    // that are sufficiently far apart in RGB space, falling back to the
    // remaining most-frequent buckets only if the image is too monochrome
    // to fill the requested count with distinct colors.
    const MIN_DISTANCE = 70;
    const selected: { r: number; g: number; b: number; count: number }[] = [];

    for (const bucket of allBuckets) {
      if (selected.length >= count) break;
      const r = bucket.r / bucket.count;
      const g = bucket.g / bucket.count;
      const b = bucket.b / bucket.count;
      const isDistinct = selected.every((s) => {
        const dr = s.r - r;
        const dg = s.g - g;
        const db = s.b - b;
        return Math.sqrt(dr * dr + dg * dg + db * db) >= MIN_DISTANCE;
      });
      if (isDistinct) selected.push({ r, g, b, count: bucket.count });
    }

    if (selected.length < count) {
      for (const bucket of allBuckets) {
        if (selected.length >= count) break;
        const r = bucket.r / bucket.count;
        const g = bucket.g / bucket.count;
        const b = bucket.b / bucket.count;
        const alreadyIn = selected.some((s) => s.r === r && s.g === g && s.b === b);
        if (!alreadyIn) selected.push({ r, g, b, count: bucket.count });
      }
    }

    const palette = selected.map((s) => {
      const r = Math.round(s.r);
      const g = Math.round(s.g);
      const b = Math.round(s.b);
      const hex =
        "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
      const percent = Math.round((s.count / totalPixels) * 1000) / 10;
      return { hex, rgb: [r, g, b], percent };
    });

    return res.json({ ok: true, totalPixels, palette });
  } catch (err) {
    console.error("Palette extraction error:", err);
    return sendFailure(res, err, "Extraction de la palette échouée");
  }
});
// POST /api/resize — multipart form:
//   file             required
//   width, height    at least one required (pixels)
//   maintainAspect   "true" (default) fits inside width/height keeping ratio; "false" stretches to exact size
//   fit              optional "cover": fills width×height exactly by cropping the centre, never stretches (overrides maintainAspect)
//   extract          optional JSON {left, top, width, height} in pixels of the upright image: cut first, then resize
//   format           optional — if omitted, keeps the original format
//   quality          1-100 (default 85, ignored for png/gif)
app.post("/api/resize", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const { width: originalWidth, height: originalHeight } = orientedSize(meta);

    const width = req.body.width ? parseInt(req.body.width) : undefined;
    const height = req.body.height ? parseInt(req.body.height) : undefined;

    if (!width && !height) {
      return res.status(400).json({ ok: false, error: "Indique une largeur ou une hauteur" });
    }
    if ((width && (width < 1 || width > MAX_OUTPUT_SIDE)) || (height && (height < 1 || height > MAX_OUTPUT_SIDE))) {
      return res.status(400).json({ ok: false, error: "La largeur et la hauteur doivent être entre 1 et " + MAX_OUTPUT_SIDE + " px" });
    }

    const maintainAspect = req.body.maintainAspect !== "false";
    const cover = req.body.fit === "cover" && !!width && !!height;

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    if (!allowedFormats.includes(format)) {
      return res.status(400).json({ ok: false, error: "Format non pris en charge : " + format });
    }

    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 85));

    // Zone choisie par l'utilisateur (outil Réseaux sociaux), en pixels de l'image redressée :
    // découpée d'abord, puis mise aux dimensions exactes du réseau, sans jamais étirer
    let zone: { left: number; top: number; width: number; height: number } | null = null;
    if (req.body.extract) {
      try {
        const z = JSON.parse(String(req.body.extract));
        const left = Math.max(0, Math.round(Number(z.left)));
        const top = Math.max(0, Math.round(Number(z.top)));
        const w = Math.round(Number(z.width));
        const h = Math.round(Number(z.height));
        if (![left, top, w, h].every(Number.isFinite) || w < 1 || h < 1) throw new Error();
        zone = { left, top, width: Math.min(w, originalWidth - left), height: Math.min(h, originalHeight - top) };
        if (zone.width < 1 || zone.height < 1) throw new Error();
      } catch {
        return res.status(400).json({ ok: false, error: "Zone de recadrage invalide" });
      }
    }

    let pipeline = (zone ? oriented(req.file.buffer).extract(zone) : oriented(req.file.buffer)).resize({
      width,
      height,
      fit: zone && width && height ? "cover" : cover ? "cover" : maintainAspect ? "inside" : "fill",
      position: "centre",
      withoutEnlargement: false,
    });

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const { data: outputBuffer, info } = await pipeline.toBuffer({ resolveWithObject: true });
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Disposition", "attachment; filename=\"resized." + format + "\"");
    res.setHeader("X-Original-Width", String(originalWidth));
    res.setHeader("X-Original-Height", String(originalHeight));
    res.setHeader("X-Output-Width", String(info.width));
    res.setHeader("X-Output-Height", String(info.height));
    res.setHeader("X-Original-Size", String(req.file.size));
    res.setHeader("X-Output-Size", String(outputBuffer.length));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Original-Width, X-Original-Height, X-Output-Width, X-Output-Height, X-Original-Size, X-Output-Size"
    );

    return res.send(outputBuffer);
  } catch (err) {
    console.error("Resize error:", err);
    return sendFailure(res, err, "Redimensionnement échoué");
  }
});
// POST /api/favicon — multipart form: file
// Returns a ZIP containing favicon.ico + the standard PNG sizes used across web/PWA/iOS.
app.post("/api/favicon", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const sizes = [16, 32, 48, 180, 192, 512];
    const buffers = {};

    for (const size of sizes) {
      buffers[size] = await oriented(req.file.buffer)
        .resize(size, size, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();
    }

    const icoBuffer = pngsToIco([16, 32, 48].map((size) => ({ size, png: buffers[size] })));

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="favicon-package.zip"');

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (err) => {
      console.error("Zip error:", err);
      res.destroy(err);
    });
    archive.pipe(res);
    archive.append(icoBuffer, { name: "favicon.ico" });
    archive.append(buffers[16], { name: "favicon-16x16.png" });
    archive.append(buffers[32], { name: "favicon-32x32.png" });
    archive.append(buffers[48], { name: "favicon-48x48.png" });
    archive.append(buffers[180], { name: "apple-touch-icon.png" });
    archive.append(buffers[192], { name: "favicon-192x192.png" });
    archive.append(buffers[512], { name: "favicon-512x512.png" });
    await archive.finalize();
  } catch (err) {
    console.error("Favicon generation error:", err);
    if (!res.headersSent) {
      return sendFailure(res, err, "Création des favicons échouée");
    }
  }
});
// Traces a single boolean mask (0/255 grayscale) into an SVG <path> filled with the given color.
// Wrapped as a Promise since potrace only offers a callback API.
function traceMaskToPathTag(maskPngBuffer: Buffer, fillColor: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const tracer = new Potrace();
    tracer.setParameters({
      threshold: 128,
      turdSize: 2,
      optCurve: true,
      alphaMax: 1,
      optTolerance: 0.15,
      color: fillColor,
      background: "transparent",
    });
    tracer.loadImage(maskPngBuffer, (err) => {
      if (err) return reject(err);
      try {
        resolve(tracer.getPathTag(fillColor) as string);
      } catch (e) {
        reject(e);
      }
    });
  });
}

// POST /api/vectorize — multipart form: file, colors (2-16, default 6)
// Extracts the dominant colors, builds one black/white mask per color (pixels
// nearest to that color become white / traceable foreground), traces each mask
// with potrace, and combines the resulting paths into a single multi-color SVG.
app.post("/api/vectorize", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const colorCount = Math.min(16, Math.max(2, parseInt(req.body.colors) || 6));
    const cleanup = req.body.cleanup !== "false";

    // Downscale before tracing — potrace cost and output complexity both grow
    // fast with resolution, and this feature targets logos/simple graphics.
    const MAX_DIM = 900;
    const { data, info } = await oriented(req.file.buffer)
      .resize(MAX_DIM, MAX_DIM, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const width = info.width;
    const height = info.height;
    const channels = info.channels;
    const pixelCount = width * height;

    // Step 1 — bucket pixels into coarse color groups (same approach as /api/palette).
    const ALPHA_THRESHOLD = 128;
    const buckets = new Map();
    for (let i = 0; i < data.length; i += channels) {
      if (data[i + 3] < ALPHA_THRESHOLD) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const key = (r >> 4) + "-" + (g >> 4) + "-" + (b >> 4);
      const existing = buckets.get(key);
      if (existing) {
        existing.count++;
        existing.r += r;
        existing.g += g;
        existing.b += b;
      } else {
        buckets.set(key, { count: 1, r, g, b });
      }
    }

    const allBuckets = [...buckets.values()].sort((a, b) => b.count - a.count);

    // Step 2 — greedily pick diverse representative colors (avoids colorCount
    // near-duplicate dark shades crowding out visually distinct accent colors).
    const MIN_DISTANCE = 45;
    const palette: { r: number; g: number; b: number }[] = [];
    for (const bucket of allBuckets) {
      if (palette.length >= colorCount) break;
      const r = bucket.r / bucket.count;
      const g = bucket.g / bucket.count;
      const b = bucket.b / bucket.count;
      const isDistinct = palette.every((p) => {
        const dr = p.r - r;
        const dg = p.g - g;
        const db = p.b - b;
        return Math.sqrt(dr * dr + dg * dg + db * db) >= MIN_DISTANCE;
      });
      if (isDistinct) palette.push({ r, g, b });
    }
    if (palette.length < colorCount) {
      for (const bucket of allBuckets) {
        if (palette.length >= colorCount) break;
        const r = bucket.r / bucket.count;
        const g = bucket.g / bucket.count;
        const b = bucket.b / bucket.count;
        const already = palette.some((p) => p.r === r && p.g === g && p.b === b);
        if (!already) palette.push({ r, g, b });
      }
    }

    // Step 3 — assign every pixel to its nearest palette color.
    // Refine the palette with a few Lloyd's-algorithm iterations over the
    // bucketed pixel data — each pass reassigns buckets to their nearest
    // current color and recomputes that color as the true weighted average,
    // converging on cleaner, more accurate cluster colors than the initial
    // frequency-based picks alone.
    const KMEANS_ITERATIONS = 5;
    for (let iter = 0; iter < KMEANS_ITERATIONS; iter++) {
      const sums = palette.map(() => ({ r: 0, g: 0, b: 0, weight: 0 }));
      for (const bucket of allBuckets) {
        const br = bucket.r / bucket.count;
        const bg = bucket.g / bucket.count;
        const bb = bucket.b / bucket.count;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let c = 0; c < palette.length; c++) {
          const dr = palette[c].r - br;
          const dg = palette[c].g - bg;
          const db = palette[c].b - bb;
          const dist = dr * dr + dg * dg + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = c;
          }
        }
        sums[bestIdx].r += bucket.r;
        sums[bestIdx].g += bucket.g;
        sums[bestIdx].b += bucket.b;
        sums[bestIdx].weight += bucket.count;
      }
      for (let c = 0; c < palette.length; c++) {
        if (sums[c].weight > 0) {
          palette[c] = {
            r: sums[c].r / sums[c].weight,
            g: sums[c].g / sums[c].weight,
            b: sums[c].b / sums[c].weight,
          };
        }
      }
    }

    // If the client supplied edited colors (after reviewing the auto-detected
    // palette), use those exactly instead of the auto-computed ones.
    if (req.body.palette) {
      try {
        const userColors = JSON.parse(req.body.palette);
        if (Array.isArray(userColors) && userColors.length > 0) {
          palette.length = 0;
          for (const hex of userColors) {
            palette.push(hexToRgb(hex));
          }
        }
      } catch {
        // Ignore malformed palette overrides and keep the auto-detected one.
      }
    }

    const assignments = new Int16Array(pixelCount);
    for (let p = 0; p < pixelCount; p++) {
      const i = p * channels;
      if (data[i + 3] < ALPHA_THRESHOLD) {
        assignments[p] = -1;
        continue;
      }
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let c = 0; c < palette.length; c++) {
        const dr = palette[c].r - r;
        const dg = palette[c].g - g;
        const db = palette[c].b - b;
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = c;
        }
      }
      assignments[p] = bestIdx;
    }

    // Step 4 — for each palette color, build a mask PNG (white = this color,
    // black = elsewhere) and trace it with potrace into a filled <path>.
    const pathTags: string[] = [];
    for (let c = 0; c < palette.length; c++) {
      const mask = Buffer.alloc(pixelCount);
      for (let p = 0; p < pixelCount; p++) {
        mask[p] = assignments[p] === c ? 0 : 255;
      }
      const maskPng = await sharp(mask, { raw: { width, height, channels: 1 } })
        .blur(0.4)
        .png()
        .toBuffer();

      const hex =
        "#" +
        [palette[c].r, palette[c].g, palette[c].b]
          .map((v) => Math.round(v).toString(16).padStart(2, "0"))
          .join("");

      try {
        const pathTag = await traceMaskToPathTag(maskPng, hex);
        pathTags.push(pathTag);
      } catch (traceErr) {
        console.error("Trace failed for one color layer, skipping:", traceErr);
      }
    }

    let svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      width +
      " " +
      height +
      '">' +
      pathTags.join("") +
      "</svg>";

    if (cleanup) {
      svg = svg
        .replace(/(\d+\.\d{3,})/g, (m) => parseFloat(m).toFixed(2))
        .replace(/>\s+</g, "><");
    }

    return res.json({ ok: true, width, height, colorsUsed: palette.length, svg });
  } catch (err) {
    console.error("Vectorize error:", err);
    return sendFailure(res, err, "Vectorisation échouée");
  }
});
// POST /api/vectorize-colors — multipart form: file, colors (2-16, default 6)
// Runs the same color-detection pipeline as /api/vectorize (bucket +
// diversity selection + k-means refinement) but returns only the palette,
// skipping the slow tracing step — lets the client review/edit colors first.
app.post("/api/vectorize-colors", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const colorCount = Math.min(16, Math.max(2, parseInt(req.body.colors) || 6));

    const MAX_DIM = 900;
    const { data, info } = await oriented(req.file.buffer)
      .resize(MAX_DIM, MAX_DIM, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const width = info.width;
    const height = info.height;
    const channels = info.channels;

    const ALPHA_THRESHOLD = 128;
    const buckets = new Map();
    for (let i = 0; i < data.length; i += channels) {
      if (data[i + 3] < ALPHA_THRESHOLD) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const key = (r >> 4) + "-" + (g >> 4) + "-" + (b >> 4);
      const existing = buckets.get(key);
      if (existing) {
        existing.count++;
        existing.r += r;
        existing.g += g;
        existing.b += b;
      } else {
        buckets.set(key, { count: 1, r, g, b });
      }
    }

    const allBuckets = [...buckets.values()].sort((a, b) => b.count - a.count);

    const MIN_DISTANCE = 45;
    const palette: { r: number; g: number; b: number }[] = [];
    for (const bucket of allBuckets) {
      if (palette.length >= colorCount) break;
      const r = bucket.r / bucket.count;
      const g = bucket.g / bucket.count;
      const b = bucket.b / bucket.count;
      const isDistinct = palette.every((p) => {
        const dr = p.r - r;
        const dg = p.g - g;
        const db = p.b - b;
        return Math.sqrt(dr * dr + dg * dg + db * db) >= MIN_DISTANCE;
      });
      if (isDistinct) palette.push({ r, g, b });
    }
    if (palette.length < colorCount) {
      for (const bucket of allBuckets) {
        if (palette.length >= colorCount) break;
        const r = bucket.r / bucket.count;
        const g = bucket.g / bucket.count;
        const b = bucket.b / bucket.count;
        const already = palette.some((p) => p.r === r && p.g === g && p.b === b);
        if (!already) palette.push({ r, g, b });
      }
    }

    const KMEANS_ITERATIONS = 5;
    for (let iter = 0; iter < KMEANS_ITERATIONS; iter++) {
      const sums = palette.map(() => ({ r: 0, g: 0, b: 0, weight: 0 }));
      for (const bucket of allBuckets) {
        const br = bucket.r / bucket.count;
        const bg = bucket.g / bucket.count;
        const bb = bucket.b / bucket.count;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let c = 0; c < palette.length; c++) {
          const dr = palette[c].r - br;
          const dg = palette[c].g - bg;
          const db = palette[c].b - bb;
          const dist = dr * dr + dg * dg + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = c;
          }
        }
        sums[bestIdx].r += bucket.r;
        sums[bestIdx].g += bucket.g;
        sums[bestIdx].b += bucket.b;
        sums[bestIdx].weight += bucket.count;
      }
      for (let c = 0; c < palette.length; c++) {
        if (sums[c].weight > 0) {
          palette[c] = {
            r: sums[c].r / sums[c].weight,
            g: sums[c].g / sums[c].weight,
            b: sums[c].b / sums[c].weight,
          };
        }
      }
    }

    const result = palette.map((p) => {
      const r = Math.round(p.r);
      const g = Math.round(p.g);
      const b = Math.round(p.b);
      const hex =
        "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
      return { hex, rgb: [r, g, b] };
    });

    return res.json({ ok: true, width, height, palette: result });
  } catch (err) {
    console.error("Vectorize color-preview error:", err);
    return sendFailure(res, err, "Détection des couleurs échouée");
  }
});
// POST /api/analyze — multipart form: file
// Real analysis, not guesses: actually encodes the image into several
// candidate formats (WebP, AVIF, and JPEG or PNG depending on alpha),
// measures the real output size of each, and recommends the smallest.
// Also flags simple-graphic images (good vectorize candidates) and
// stripped-out-EXIF/ICC savings.
app.post("/api/analyze", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const originalSize = req.file.size;
    const hasAlpha = !!meta.hasAlpha;
    const { width, height } = orientedSize(meta);
    const sourceFormat = detectFormat(meta, "unknown");
    const isAnimated = (meta.pages || 1) > 1;

    const metadataOverheadBytes =
      (meta.exif ? meta.exif.length : 0) +
      (meta.icc ? meta.icc.length : 0) +
      (meta.iptc ? meta.iptc.length : 0) +
      (meta.xmp ? meta.xmp.length : 0);

    // Downscaled working copy for fast color-complexity analysis.
    const ANALYZE_MAX_DIM = 400;
    const { data, info } = await oriented(req.file.buffer)
      .resize(ANALYZE_MAX_DIM, ANALYZE_MAX_DIM, { fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const channels = info.channels;
    const ALPHA_THRESHOLD = 128;
    const buckets = new Set();
    let opaqueCount = 0;
    for (let i = 0; i < data.length; i += channels) {
      if (data[i + 3] < ALPHA_THRESHOLD) continue;
      opaqueCount++;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      buckets.add((r >> 4) + "-" + (g >> 4) + "-" + (b >> 4));
    }
    const distinctColorBuckets = buckets.size;
    const complexityRatio = opaqueCount > 0 ? distinctColorBuckets / opaqueCount : 0;
    const isSimpleGraphic = distinctColorBuckets <= 48 || complexityRatio < 0.02;
    const imageType = isSimpleGraphic ? "graphic" : "photo";

    // Real candidate encodes — actual bytes, not estimates.
    const testFormats: { format: SupportedFormat; quality: number }[] = [
      { format: "webp", quality: 80 },
      { format: "avif", quality: 75 },
    ];
    if (!hasAlpha) testFormats.push({ format: "jpeg", quality: 80 });
    if (hasAlpha) testFormats.push({ format: "png", quality: 90 });

    const candidates: { format: string; quality: number; size: number; savingsPercent: number }[] = [];
    for (const t of testFormats) {
      try {
        const out = await encodeAtQuality(req.file.buffer, t.format, t.quality);
        candidates.push({
          format: t.format,
          quality: t.quality,
          size: out.length,
          savingsPercent: Math.round((1 - out.length / originalSize) * 1000) / 10,
        });
      } catch (e) {
        console.error("Analyze: skipping format " + t.format, e);
      }
    }
    candidates.sort((a, b) => a.size - b.size);
    const recommendation = candidates[0] || null;

    const notes: string[] = [];
    if (isAnimated) {
      notes.push(
        "Cette image est animée (" + (meta.pages || 1) + " images) : chaque format ci-dessous est une conversion fixe qui perdrait l'animation. Utilise Convertir avec prudence, ou garde l'original si l'animation compte."
      );
    }
    if (metadataOverheadBytes > 5000) {
      notes.push(
        Math.round(metadataOverheadBytes / 1024) +
          " Ko de métadonnées intégrées (EXIF, ICC…) pourraient être retirés."
      );
    }
    if (isSimpleGraphic && hasAlpha) {
      notes.push(
        "Cette image ressemble à un graphique simple ou à un logo : la vectoriser en SVG pourrait donner un fichier encore plus léger, agrandissable sans perte. Essaie Vectoriser."
      );
    }
    if (sourceFormat === "png" && imageType === "photo") {
      notes.push(
        "Ce PNG ressemble à une photo : la compression sans perte du PNG rend probablement le fichier bien plus lourd que nécessaire."
      );
    }

    return res.json({
      ok: true,
      sourceFormat,
      width,
      height,
      originalSize,
      hasAlpha,
      isAnimated,
      imageType,
      metadataOverheadBytes,
      recommendation,
      alternatives: candidates,
      notes,
    });
  } catch (err) {
    console.error("Analyze error:", err);
    return sendFailure(res, err, "Analyse échouée");
  }
});
// POST /api/responsive — multipart form:
//   file      required
//   widths    optional, comma-separated (e.g. "320,640,1024") — default set below
//   format    optional, default webp
//   quality   optional 1-100, default 80 (ignored for png/gif)
// Generates one resized file per width (never upscaling past the original),
// zips them together, and returns a ready-to-use srcset string in a header.
app.post("/api/responsive", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const originalWidth = orientedSize(meta).width;

    const DEFAULT_WIDTHS = [320, 640, 768, 1024, 1280, 1600, 1920];
    let requestedWidths: number[] = DEFAULT_WIDTHS;
    if (req.body.widths) {
      const parsed = String(req.body.widths)
        .split(",")
        .map((w: string) => parseInt(w.trim()))
        .filter((w: number) => !isNaN(w) && w > 0);
      if (parsed.length > 0) requestedWidths = parsed;
    }

    let widths = requestedWidths.filter((w) => w <= originalWidth);
    if (widths.length === 0) widths = [originalWidth];
    widths = [...new Set(widths)].sort((a, b) => a - b);

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      format = "webp";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 80));

    const baseName =
      (req.file.originalname || "image")
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "-")
        .replace(/-+/g, "-") || "image";

    const buffers: { width: number; buffer: Buffer }[] = [];
    for (const w of widths) {
      let pipeline = oriented(req.file.buffer).resize({ width: w, withoutEnlargement: true });
      switch (format) {
        case "jpeg":
          pipeline = pipeline.jpeg({ quality });
          break;
        case "png":
          pipeline = pipeline.png({ compressionLevel: 9 });
          break;
        case "webp":
          pipeline = pipeline.webp({ quality });
          break;
        case "avif":
          pipeline = pipeline.avif({ quality });
          break;
        case "gif":
          pipeline = pipeline.gif();
          break;
      }
      const buf = await pipeline.toBuffer();
      buffers.push({ width: w, buffer: buf });
    }

    const srcsetParts = buffers.map(
      (b) => baseName + "-" + b.width + "." + format + " " + b.width + "w"
    );
    const srcset = srcsetParts.join(", ");
    const largestWidth = widths[widths.length - 1];

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="responsive-images.zip"'
    );
    res.setHeader("X-Srcset", encodeURIComponent(srcset));
    res.setHeader("X-Sizes-Generated", widths.join(","));
    res.setHeader("X-Default-Src", baseName + "-" + largestWidth + "." + format);
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Srcset, X-Sizes-Generated, X-Default-Src"
    );

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (err) => {
      console.error("Zip error:", err);
      res.destroy(err);
    });
    archive.pipe(res);
    for (const b of buffers) {
      archive.append(b.buffer, {
        name: baseName + "-" + b.width + "." + format,
      });
    }
    const htmlSnippet =
      "<img\n  src=\"" + baseName + "-" + largestWidth + "." + format + "\"\n  srcset=\"" + srcset + "\"\n  sizes=\"100vw\"\n  alt=\"\"\n/>";
    archive.append(htmlSnippet, { name: "example.html" });
    await archive.finalize();
  } catch (err) {
    console.error("Responsive sizes error:", err);
    if (!res.headersSent) {
      return sendFailure(res, err, "Création des tailles responsives échouée");
    }
  }
});
// POST /api/strip-metadata — multipart form: file
// Re-encodes the image in its original format at high fidelity, without
// carrying over EXIF/GPS/ICC/IPTC/XMP data. Reports how many bytes of
// metadata were actually removed.
app.post("/api/strip-metadata", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const metadataBytesRemoved = metadataBytes(meta);

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    const sourceFormat = detectFormat(meta, "png");

    // Nothing to remove: send the file back exactly as it came. Re-encoding it anyway changed the
    // pixels and the weight while the screen said "no metadata found" (Jordan_Roastme.avif:
    // 115.7 KB → 95.6 KB), which contradicts the promise of this tool.
    if (!hasMetadata(meta) && allowedFormats.includes(sourceFormat)) {
      const mime = sourceFormat === "jpeg" ? "image/jpeg" : "image/" + sourceFormat;
      res.setHeader("Content-Type", mime);
      res.setHeader("Content-Disposition", 'attachment; filename="cleaned.' + sourceFormat + '"');
      res.setHeader("X-Original-Size", String(req.file.size));
      res.setHeader("X-Output-Size", String(req.file.size));
      res.setHeader("X-Metadata-Bytes-Removed", "0");
      res.setHeader("X-Grew-Larger", "false");
      res.setHeader("X-Format", sourceFormat);
      res.setHeader("X-Untouched", "true");
      res.setHeader("Access-Control-Expose-Headers", "X-Original-Size, X-Output-Size, X-Metadata-Bytes-Removed, X-Grew-Larger, X-Format, X-Untouched");
      return res.send(req.file.buffer);
    }
    const format: SupportedFormat = (allowedFormats.includes(sourceFormat) ? sourceFormat : "png") as SupportedFormat;

    // Sharp only carries over metadata when withMetadata() is called, so a
    // plain re-encode already strips it — a high quality keeps this
    // effectively lossless to the eye for a "clean my file" action.
    let pipeline = oriented(req.file.buffer);
    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality: 92 });
        break;
      case "png":
        // Max out compression effort — a naive re-encode of a photographic
        // PNG can otherwise end up larger than a well-optimized source file.
        pipeline = pipeline.png({ compressionLevel: 9 }); // PNG vraiment sans perte (effort/quality = palette)
        break;
      case "webp":
        pipeline = pipeline.webp({ quality: 92 });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality: 88 });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    // Privacy comes first: always return the cleaned (metadata-stripped)
    // file, even if a lossless re-encode ends up slightly larger for some
    // photographic PNGs. Silently keeping the original just to save a few
    // KB would mean quietly keeping the GPS/EXIF data this tool exists to
    // remove — the frontend explains the size change instead.
    let outputBuffer: Buffer = await pipeline.toBuffer();

    // Formats avec perte : une qualité fixe élevée peut gonfler un fichier
    // déjà compressé (ex. AVIF q70 réencodé en q88 = 4x plus lourd, sans
    // gain visuel). On descend la qualité jusqu'à repasser sous le poids
    // d'origine — encodeAtQuality ne recopie jamais les métadonnées.
    if (outputBuffer.length > req.file.size && QUALITY_ADJUSTABLE_FORMATS.includes(format)) {
      for (const q of [80, 70, 60, 50]) {
        const candidate = await encodeAtQuality(req.file.buffer, format, q);
        if (candidate.length < outputBuffer.length) outputBuffer = candidate;
        if (candidate.length <= req.file.size) break;
      }
    }
    const grewLarger = outputBuffer.length > req.file.size;

    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="cleaned.' + format + '"'
    );
    res.setHeader("X-Original-Size", String(req.file.size));
    res.setHeader("X-Output-Size", String(outputBuffer.length));
    res.setHeader("X-Metadata-Bytes-Removed", String(metadataBytesRemoved));
    res.setHeader("X-Grew-Larger", String(grewLarger));
    res.setHeader("X-Format", format);
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Original-Size, X-Output-Size, X-Metadata-Bytes-Removed, X-Grew-Larger, X-Format, X-Untouched"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Strip metadata error:", err);
    return sendFailure(res, err, "Nettoyage des métadonnées échoué");
  }
});

// POST /api/rotate — multipart form:
//   file             required
//   angle            optional, degrees (default 0) — 90/180/270 or arbitrary
//   flipHorizontal   optional "true" — mirror left-right
//   flipVertical     optional "true" — mirror top-bottom
//   format           optional, default keeps the original format
//   quality          optional 1-100, default 90 (ignored for png/gif)
app.post("/api/rotate", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const hasAlpha = !!meta.hasAlpha;

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 90));

    const angle = parseInt(req.body.angle) || 0;
    const flipHorizontal = req.body.flipHorizontal === "true";
    const flipVertical = req.body.flipVertical === "true";

    let pipeline = oriented(req.file.buffer);
    if (angle !== 0) {
      pipeline = pipeline.rotate(angle, {
        background: hasAlpha
          ? { r: 0, g: 0, b: 0, alpha: 0 }
          : { r: 255, g: 255, b: 255 },
      });
    }
    if (flipHorizontal) pipeline = pipeline.flop();
    if (flipVertical) pipeline = pipeline.flip();

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const { data: outputBuffer, info } = await pipeline.toBuffer({ resolveWithObject: true });
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="rotated.' + format + '"'
    );
    res.setHeader("X-Output-Width", String(info.width));
    res.setHeader("X-Output-Height", String(info.height));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Output-Width, X-Output-Height"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Rotate error:", err);
    return sendFailure(res, err, "Rotation échouée");
  }
});
// Standard sepia color matrix — a well-known, public-domain color
// transform (not tied to any specific product), used widely across
// open-source image tools.
const SEPIA_MATRIX: [[number, number, number], [number, number, number], [number, number, number]] = [
  [0.393, 0.769, 0.189],
  [0.349, 0.686, 0.168],
  [0.272, 0.534, 0.131],
];

// POST /api/adjust — multipart form:
//   file          required
//   brightness    optional, 0.3-2 (default 1, sharp modulate multiplier)
//   contrast      optional, 0.3-2 (default 1, linear transform around midpoint)
//   saturation    optional, 0-2 (default 1, sharp modulate multiplier)
//   sharpen       optional, 0-10 (default 0, sigma — 0 disables)
//   blurAmount    optional, 0-20 (default 0, sigma — 0 disables)
//   effect        optional "none" | "grayscale" | "sepia" (default none)
//   invert        optional "true" — inverts colors, preserves alpha
//   format        optional, default keeps the original format
//   quality       optional 1-100, default 90 (ignored for png/gif)
app.post("/api/adjust", upload.single("file"), limiteImage, apercuLimiter, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 90));

    const brightness = Math.min(2, Math.max(0.3, parseFloat(req.body.brightness) || 1));
    const contrast = Math.min(2, Math.max(0.3, parseFloat(req.body.contrast) || 1));
    const saturation = num(req.body.saturation, 0, 2, 1);
    const sharpenAmount = Math.min(10, Math.max(0, parseFloat(req.body.sharpen) || 0));
    const blurAmount = Math.min(20, Math.max(0, parseFloat(req.body.blurAmount) || 0));
    const effect = req.body.effect === "grayscale" || req.body.effect === "sepia" ? req.body.effect : "none";
    const invert = req.body.invert === "true";
    const pixelateSize = Math.min(50, Math.max(0, parseInt(req.body.pixelate) || 0));
    const reduceNoiseRaw = parseInt(req.body.reduceNoise) || 0;
    const reduceNoise = [3, 5, 7].includes(reduceNoiseRaw) ? reduceNoiseRaw : 0;
    const vignetteIntensity = Math.min(100, Math.max(0, parseInt(req.body.vignetteIntensity) || 0));
    const quantizeColors = Math.min(256, Math.max(0, parseInt(req.body.quantizeColors) || 0));

    const { width: originalWidth, height: originalHeight } = orientedSize(meta);

    let pipeline = oriented(req.file.buffer);
    if (pixelateSize > 1 && originalWidth > 0 && originalHeight > 0) {
      const downW = Math.max(1, Math.round(originalWidth / pixelateSize));
      const downH = Math.max(1, Math.round(originalHeight / pixelateSize));
      const smallBuf = await oriented(req.file.buffer)
        .resize(downW, downH, { kernel: "nearest" })
        .toBuffer();
      pipeline = sharp(smallBuf).resize(originalWidth, originalHeight, {
        kernel: "nearest",
      });
    }

    if (reduceNoise > 0) {
      pipeline = pipeline.median(reduceNoise);
    }

    if (brightness !== 1 || saturation !== 1) {
      pipeline = pipeline.modulate({ brightness, saturation });
    }
    if (contrast !== 1) {
      const b = 128 * (1 - contrast);
      pipeline = pipeline.linear(contrast, b);
    }
    if (sharpenAmount > 0) {
      pipeline = pipeline.sharpen({ sigma: sharpenAmount });
    }
    if (blurAmount > 0) {
      pipeline = pipeline.blur(blurAmount);
    }
    if (effect === "grayscale") {
      pipeline = pipeline.grayscale();
    } else if (effect === "sepia") {
      pipeline = pipeline.recomb(SEPIA_MATRIX);
    }
    if (invert) {
      pipeline = pipeline.negate({ alpha: false });
    }

    if (vignetteIntensity > 0 && originalWidth > 0 && originalHeight > 0) {
      const vignetteSvg =
        '<svg width="' + originalWidth + '" height="' + originalHeight + '" xmlns="http://www.w3.org/2000/svg">' +
        '<defs><radialGradient id="v" cx="50%" cy="50%" r="75%">' +
        '<stop offset="55%" stop-color="white" stop-opacity="0"/>' +
        '<stop offset="100%" stop-color="black" stop-opacity="' + (vignetteIntensity / 100) + '"/>' +
        "</radialGradient></defs>" +
        '<rect width="100%" height="100%" fill="url(#v)"/>' +
        "</svg>";
      const vignetteBuffer = await sharp(Buffer.from(vignetteSvg)).png().toBuffer();
      pipeline = pipeline.composite([{ input: vignetteBuffer, blend: "multiply" }]);
    }

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png(
          quantizeColors > 0
            ? { quality, palette: true, colours: quantizeColors }
            : { compressionLevel: 9 }
        );
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const outputBuffer = await pipeline.toBuffer();
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="adjusted.' + format + '"'
    );
    res.setHeader("X-Original-Size", String(req.file.size));
    res.setHeader("X-Output-Size", String(outputBuffer.length));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Original-Size, X-Output-Size"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Adjust error:", err);
    return sendFailure(res, err, "Réglages échoués");
  }
});

// POST /api/crop — multipart form:
//   file       required
//   x, y       required, top-left corner in pixels (integers >= 0)
//   width      required, crop width in pixels (> 0)
//   height     required, crop height in pixels (> 0)
//   format     optional, default keeps the original format
//   quality    optional 1-100, default 90 (ignored for png/gif)
app.post("/api/crop", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const { width: originalWidth, height: originalHeight } = orientedSize(meta);

    const x = parseInt(req.body.x);
    const y = parseInt(req.body.y);
    const cropWidth = parseInt(req.body.width);
    const cropHeight = parseInt(req.body.height);

    if (
      [x, y, cropWidth, cropHeight].some((v) => isNaN(v)) ||
      x < 0 ||
      y < 0 ||
      cropWidth <= 0 ||
      cropHeight <= 0 ||
      x + cropWidth > originalWidth ||
      y + cropHeight > originalHeight
    ) {
      return res.status(400).json({
        ok: false,
        error: "Zone de rognage invalide pour une image de " + originalWidth + " × " + originalHeight + " px",
      });
    }

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 90));

    let pipeline = oriented(req.file.buffer).extract({
      left: x,
      top: y,
      width: cropWidth,
      height: cropHeight,
    });

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const outputBuffer = await pipeline.toBuffer();
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="cropped.' + format + '"'
    );
    res.setHeader("X-Output-Width", String(cropWidth));
    res.setHeader("X-Output-Height", String(cropHeight));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Output-Width, X-Output-Height"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Crop error:", err);
    return sendFailure(res, err, "Rognage échoué");
  }
});
// POST /api/drop-shadow — multipart form:
//   file        required
//   offsetX     optional, px (default 15)
//   offsetY     optional, px (default 15)
//   blur        optional, sigma (default 8, min 0.3 if > 0)
//   opacity     optional 0-100 (default 60)
//   color       optional #rrggbb (default #000000)
//   color2      optional #rrggbb — ombre en dégradé de color vers color2
//   stops       optional JSON [{ at: 0-1, color: "#rrggbb" }, …] — dégradé de 2 à 10 couleurs
//   gradient    optional "linear" (défaut) | "radial" (du centre vers l'extérieur)
//   angle       optional, degrés du dégradé (0 = gauche → droite, 90 = haut → bas)
// Works best on images with transparency (logos, vectorized icons);
// on fully-opaque images it shadows the whole rectangle.
app.post("/api/drop-shadow", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const { width, height } = orientedSize(meta);

    const offsetX = Math.round(num(req.body.offsetX, -500, 500, 15));
    const offsetY = Math.round(num(req.body.offsetY, -500, 500, 15));
    // blur() n'accepte pas de sigma sous 0,3 : 0 = ombre nette
    const blurAmount = num(req.body.blur, 0, 100, 8);
    const opacity = num(req.body.opacity, 0, 100, 60) / 100;

    const padding = Math.ceil(blurAmount * 3) + Math.max(Math.abs(offsetX), Math.abs(offsetY));
    const canvasWidth = width + padding * 2;
    const canvasHeight = height + padding * 2;

    // Force PNG at every intermediate step — the original upload's format
    // (e.g. JPEG) may not support alpha at all, which otherwise silently
    // breaks the alpha-channel extraction a few lines below.
    const sourceWithAlpha = await oriented(req.file.buffer)
      .ensureAlpha()
      .png()
      .toBuffer();

    const hex = (v: unknown) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined);
    const shadowWithOpacity = await shadowLayer(sourceWithAlpha, width, height, blurAmount, opacity, {
      color: hex(req.body.color),
      color2: hex(req.body.color2),
      stops: parseShadowStops(req.body.stops),
      gradient: req.body.gradient === "radial" ? "radial" : "linear",
      angle: num(req.body.angle, -360, 360, 0),
    });

    const outputBuffer = await sharp({
      create: {
        width: canvasWidth,
        height: canvasHeight,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([
        {
          input: shadowWithOpacity,
          left: padding + offsetX,
          top: padding + offsetY,
        },
        { input: sourceWithAlpha, left: padding, top: padding },
      ])
      .png()
      .toBuffer();

    res.setHeader("Content-Type", "image/png");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="drop-shadow.png"'
    );
    res.setHeader("X-Output-Width", String(canvasWidth));
    res.setHeader("X-Output-Height", String(canvasHeight));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Output-Width, X-Output-Height"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Drop shadow error:", err);
    return sendFailure(res, err, "Ombre portée échouée");
  }
});
// POST /api/glow — multipart form:
//   file        required
//   intensity   optional 0-30 (default 12) — controls both blur radius
//               and brightness boost of the "screen"-blended glow layer
//   format      optional, default keeps the original format
//   quality     optional 1-100, default 90 (ignored for png/gif)
app.post("/api/glow", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 90));
    const intensity = num(req.body.intensity, 0, 30, 12);

    const sigma = Math.max(0.3, intensity * 0.3);
    const glowLayer = await oriented(req.file.buffer)
      .blur(sigma)
      .modulate({ brightness: 1 + intensity / 30 })
      .toBuffer();

    // Intensité 0 : aucune lueur (le mode screen éclaircirait quand même l'image)
    let pipeline = intensity > 0 ? oriented(req.file.buffer).composite([{ input: glowLayer, blend: "screen" }]) : oriented(req.file.buffer);

    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const outputBuffer = await pipeline.toBuffer();
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="glow.' + format + '"'
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Glow error:", err);
    return sendFailure(res, err, "Effet lumineux échoué");
  }
});
// POST /api/watermark — multipart form:
//   file        required — the image to watermark
//   type        "text" | "logo" (default "text")
//   text        required if type=text — watermark text
//   logo        required if type=logo — the logo/image file
//   position    "top-left"|"top-right"|"bottom-left"|"bottom-right"|"center"|"tiled" (default "bottom-right")
//   opacity     0-100 (default 60)
//   size        text: font size px (0 = auto); logo: target width as % of image width (0 = auto 20%)
//   color       text watermark color (default #ffffff)
//   format      optional, default keeps the original format
//   quality     optional 1-100, default 90 (ignored for png/gif)
app.post("/api/watermark", upload.fields([{ name: "file", maxCount: 1 }, { name: "logo", maxCount: 1 }]), limiteImage, quotaOutils(), async (req, res) => {
  try {
    const files = req.files as { [field: string]: Express.Multer.File[] } | undefined;
    const mainFile = files?.file?.[0];
    if (!mainFile) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }

    const meta = await oriented(mainFile.buffer).metadata();
    const { width, height } = orientedSize(meta);

    const type = req.body.type === "logo" ? "logo" : "text";
    const position = req.body.position || "bottom-right";
    const opacity = num(req.body.opacity, 0, 100, 60) / 100;
    const sizeParam = parseInt(req.body.size) || 0;

    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 90));

    let overlayBuffer: Buffer;
    let overlayWidth: number;
    let overlayHeight: number;

    if (type === "text") {
      const text = (req.body.text || "NOXEL").slice(0, 200);
      const color = req.body.color || "#ffffff";
      const fontSize = sizeParam > 0 ? sizeParam : Math.max(18, Math.round(width * 0.04));
      overlayBuffer = await renderTextOverlay({ text, color, opacity, fontSize });
      let ometa = await sharp(overlayBuffer).metadata();
      // Un filigrane plus grand que l'image ferait planter composite()
      if ((ometa.width || 0) > width || (ometa.height || 0) > height) {
        overlayBuffer = await sharp(overlayBuffer).resize({ width, height, fit: "inside" }).png().toBuffer();
        ometa = await sharp(overlayBuffer).metadata();
      }
      overlayWidth = ometa.width || 1;
      overlayHeight = ometa.height || 1;
    } else {
      const logoFile = files?.logo?.[0];
      if (!logoFile) {
        return res.status(400).json({ ok: false, error: "Aucun logo reçu" });
      }
      const targetWidth = sizeParam > 0 ? Math.round(width * (sizeParam / 100)) : Math.round(width * 0.2);
      const resizedLogo = await oriented(logoFile.buffer)
        .resize({ width: Math.max(1, targetWidth) })
        .ensureAlpha()
        .png()
        .toBuffer();
      const lmeta = await sharp(resizedLogo).metadata();
      overlayWidth = lmeta.width || targetWidth;
      overlayHeight = lmeta.height || targetWidth;
      overlayBuffer = await sharp(resizedLogo)
        .composite([
          {
            input: {
              create: {
                width: overlayWidth,
                height: overlayHeight,
                channels: 4,
                background: { r: 0, g: 0, b: 0, alpha: opacity },
              },
            },
            blend: "dest-in",
          },
        ])
        .png()
        .toBuffer();
    }

    const margin = Math.round(Math.min(width, height) * 0.03);
    const composites: { input: Buffer; left: number; top: number }[] = [];

    if (position === "tiled") {
      const stepX = overlayWidth + margin * 2;
      const stepY = overlayHeight + margin * 2;
      for (let y = margin; y < height; y += stepY) {
        for (let x = margin; x < width; x += stepX) {
          composites.push({
            input: overlayBuffer,
            left: Math.min(x, Math.max(0, width - overlayWidth)),
            top: Math.min(y, Math.max(0, height - overlayHeight)),
          });
        }
      }
    } else {
      let left: number;
      let top: number;
      switch (position) {
        case "top-left":
          left = margin;
          top = margin;
          break;
        case "top-right":
          left = width - overlayWidth - margin;
          top = margin;
          break;
        case "bottom-left":
          left = margin;
          top = height - overlayHeight - margin;
          break;
        case "center":
          left = Math.round((width - overlayWidth) / 2);
          top = Math.round((height - overlayHeight) / 2);
          break;
        case "bottom-right":
        default:
          left = width - overlayWidth - margin;
          top = height - overlayHeight - margin;
      }
      composites.push({
        input: overlayBuffer,
        left: Math.max(0, left),
        top: Math.max(0, top),
      });
    }

    let pipeline = oriented(mainFile.buffer).composite(composites);
    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality });
        break;
      case "png":
        pipeline = pipeline.png({ compressionLevel: 9 });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
    }

    const outputBuffer = await pipeline.toBuffer();
    const mimeType = format === "jpeg" ? "image/jpeg" : "image/" + format;

    res.setHeader("Content-Type", mimeType);
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="watermarked.' + format + '"'
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Watermark error:", err);
    return sendFailure(res, err, "Filigrane échoué");
  }
});

// POST /api/copyright — multipart form:
//   file            required
//   author          optional — embedded as EXIF Artist
//   copyrightText   optional — embedded as EXIF Copyright
//   format          optional, default keeps the original format
//   quality         optional 1-100, default 90 (ignored for png/gif)
// Most reliable on JPEG — other formats' EXIF support varies by viewer.
// POST /api/copyright — intègre auteur, droits et licence (XMP IPTC/PLUS + EXIF de secours)
//   file     requis
//   rights   JSON des champs (voir rights.ts) — ou, ancien format : author + copyrightText
//   format   optionnel (jpeg, png, webp, avif, gif) — défaut : format d'origine
// Seuls les champs remplis sont écrits ; GPS, appareil et autres données de
// l'original ne sont PAS recopiés. Le fichier exporté est relu pour vérifier
// chaque champ (en-têtes X-Rights-*).
app.post("/api/copyright", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }
    let rights;
    try {
      rights = req.body.rights
        ? parseRights(req.body.rights)
        : parseRights({ creator: req.body.author, copyrightNotice: req.body.copyrightText });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err instanceof Error ? err.message : "Données invalides" });
    }
    if (!hasRights(rights)) {
      return res.status(400).json({ ok: false, error: "Renseigne au moins un champ (auteur, titulaire, mention…)" });
    }

    const meta = await oriented(req.file.buffer).metadata();
    const allowedFormats = ["jpeg", "png", "webp", "avif", "gif"];
    let format = req.body.format;
    if (!format || !allowedFormats.includes(format)) {
      const sourceFormat = detectFormat(meta, "png");
      format = allowedFormats.includes(sourceFormat) ? sourceFormat : "png";
    }
    const quality = Math.min(100, Math.max(1, parseInt(req.body.quality) || 92));

    // rotate() : applique l'orientation EXIF, puisque l'EXIF d'origine n'est pas recopié
    const applied = applyRights(sharp(req.file.buffer).rotate(), rights);
    let pipeline = applied.pipeline;
    switch (format) {
      case "jpeg":
        pipeline = pipeline.jpeg({ quality, mozjpeg: true });
        break;
      case "webp":
        pipeline = pipeline.webp({ quality });
        break;
      case "avif":
        pipeline = pipeline.avif({ quality });
        break;
      case "gif":
        pipeline = pipeline.gif();
        break;
      default:
        pipeline = pipeline.png({ compressionLevel: 9 });
    }
    const outputBuffer = await pipeline.toBuffer();

    // Vérification : on relit le fichier produit
    const outMeta = await sharp(outputBuffer).metadata();
    const readBack = readRights(outMeta.xmp ? outMeta.xmp.toString("utf8") : undefined);
    const missing = missingAfterExport(rights, readBack);
    const asked = Object.keys(rights).filter((k) => !(k === "status" && rights.status === "unknown"));

    res.setHeader("Content-Type", format === "jpeg" ? "image/jpeg" : "image/" + format);
    res.setHeader("Content-Disposition", 'attachment; filename="image-droits.' + (format === "jpeg" ? "jpg" : format) + '"');
    res.setHeader("X-Original-Size", String(req.file.size));
    res.setHeader("X-Output-Size", String(outputBuffer.length));
    res.setHeader("X-Format", format);
    res.setHeader("X-Rights-Xmp", String(applied.xmp && format !== "gif"));
    res.setHeader("X-Rights-Embedded", String(asked.length - missing.length));
    res.setHeader("X-Rights-Missing", missing.join(","));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Original-Size, X-Output-Size, X-Format, X-Rights-Xmp, X-Rights-Embedded, X-Rights-Missing"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Rights metadata error:", err);
    return sendFailure(res, err, "Intégration des droits échouée");
  }
});

// POST /api/read-rights — lit les droits déjà présents (XMP) pour préremplir le formulaire
app.post("/api/read-rights", upload.single("file"), limiteImage, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }
    const meta = await oriented(req.file.buffer).metadata();
    const rights = readRights(meta.xmp ? meta.xmp.toString("utf8") : undefined);
    return res.json({ ok: true, rights, count: Object.keys(rights).length });
  } catch (err) {
    console.error("Read rights error:", err);
    return sendFailure(res, err, "Lecture des droits échouée");
  }
});
// POST /api/remove-background — multipart form:
//   file        requis
//   background  optionnel #rrggbb — remplit le fond (sinon transparent)
//   trim        optionnel "true" — recadre au sujet
//   format      optionnel "png" (défaut, sans perte) | "webp"
app.post("/api/remove-background", upload.single("file"), limiteImage, quotaOutils(), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Aucun fichier reçu" });
    }
    if (!bgModelAvailable()) {
      return res.status(503).json({ ok: false, error: "Suppression d'arrière-plan temporairement indisponible" });
    }
    const background = /^#[0-9a-fA-F]{6}$/.test(req.body.background || "") ? req.body.background : undefined;
    const trim = req.body.trim === "true";
    const format = req.body.format === "webp" ? "webp" : "png";

    const png = await removeBackground(req.file.buffer, { background, trim });
    const outputBuffer =
      format === "webp"
        ? await sharp(png).webp({ quality: 90, alphaQuality: 100 }).toBuffer()
        : await sharp(png).png({ compressionLevel: 9 }).toBuffer();
    const meta = await sharp(outputBuffer).metadata();

    res.setHeader("Content-Type", format === "webp" ? "image/webp" : "image/png");
    res.setHeader("Content-Disposition", `attachment; filename="sans-fond.${format}"`);
    res.setHeader("X-Output-Width", String(meta.width || 0));
    res.setHeader("X-Output-Height", String(meta.height || 0));
    res.setHeader("X-Original-Size", String(req.file.size));
    res.setHeader("X-Output-Size", String(outputBuffer.length));
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Output-Width, X-Output-Height, X-Original-Size, X-Output-Size"
    );
    return res.send(outputBuffer);
  } catch (err) {
    console.error("Remove background error:", err);
    return sendFailure(res, err, "Suppression d'arrière-plan échouée");
  }
});

// POST /api/batch — multipart form:
//   files     1 à 20 images (25 Mo max chacune, 100 Mo max au total)
//   recipe    JSON { steps: [...], output: { format, quality, targetSizeKB?, copyright? } }
// Retourne un zip : les images traitées + rapport.txt. Une image en échec
// n'interrompt pas le lot — elle est notée dans le rapport.
const BATCH_MAX_FILES = 20;
const BATCH_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const batchUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: BATCH_MAX_FILES },
});

function batchSafeName(name: string): string {
  const base = name.replace(/\.[^.]+$/, "");
  // Garde lettres (accentuées incluses), chiffres, espace, tiret, point,
  // soulignement et parenthèses — retire tout ce qui est dangereux (/ \ : * ? " < > |)
  return base.replace(/[^A-Za-z0-9À-ÖØ-öø-ÿ_\-. ()]+/g, "_").trim().slice(0, 80) || "image";
}

app.post("/api/batch", batchUpload.array("files", BATCH_MAX_FILES), limiteImage, quotaOutils((req) => ((req as any).files?.length ?? 1)), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) || [];
  // Multer décode les noms UTF-8 comme du Latin-1 (« été » → « Ã©tÃ© »)
  files.forEach((f) => {
    const decoded = Buffer.from(f.originalname, "latin1").toString("utf8");
    if (!decoded.includes("\uFFFD")) f.originalname = decoded;
  });
  if (files.length === 0) {
    return res.status(400).json({ ok: false, error: "Aucune image reçue" });
  }
  const maxLot = PLANS[((req as any).demandeur?.tier ?? "bronze") as keyof typeof PLANS].batchFiles;
  if (files.length > maxLot) {
    return res.status(403).json({ ok: false, code: "batch_limit", error: `Ton forfait traite ${maxLot} fichiers par lot au plus.` });
  }
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > BATCH_MAX_TOTAL_BYTES) {
    return res.status(413).json({ ok: false, error: "Lot trop lourd (100 Mo maximum au total)" });
  }

  let recipe;
  try {
    recipe = parseRecipe(req.body.recipe);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err instanceof Error ? err.message : "Recette invalide" });
  }

  try {
    const results = await mapWithLimit(files, 2, async (file, i) => {
      try {
        return { file, ok: true as const, result: await runRecipe(file.buffer, recipe) };
      } catch (err) {
        // Pas de nom de fichier dans les journaux (donnée potentiellement personnelle)
        console.error(`Batch item error: #${i + 1}/${files.length}, ${file.size} octets, ${file.mimetype}`, err);
        return { file, ok: false as const, error: "Traitement impossible (fichier illisible ou non supporté)" };
      }
    });

    const usedNames = new Set<string>();
    const report: string[] = ["NOXEL Spectra — rapport de traitement par lots", ""];
    let okCount = 0;
    const entries: { name: string; data: Buffer }[] = [];

    for (const r of results) {
      if (!r.ok) {
        report.push(`✗ ${r.file.originalname} — ${r.error}`);
        continue;
      }
      okCount++;
      const ext = r.result.format === "jpeg" ? "jpg" : r.result.format;
      const base = batchSafeName(r.file.originalname);
      let name = `${base}.${ext}`;
      for (let n = 2; usedNames.has(name.toLowerCase()); n++) name = `${base}-${n}.${ext}`;
      usedNames.add(name.toLowerCase());
      entries.push({ name, data: r.result.data });

      const pct = Math.round((1 - r.result.outputSize / r.result.originalSize) * 100);
      report.push(
        `✓ ${r.file.originalname} → ${name} — ${r.result.width}×${r.result.height}px — ` +
          `${(r.result.originalSize / 1024).toFixed(0)} Ko → ${(r.result.outputSize / 1024).toFixed(0)} Ko ` +
          `(${pct >= 0 ? "-" : "+"}${Math.abs(pct)} %)` +
          (r.result.note ? ` — ${r.result.note}` : "")
      );
    }
    report.push("", `${okCount} réussie(s), ${files.length - okCount} en échec.`);

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="noxel-spectra-lot.zip"');
    res.setHeader("X-Batch-Ok", String(okCount));
    res.setHeader("X-Batch-Failed", String(files.length - okCount));
    res.setHeader("Access-Control-Expose-Headers", "X-Batch-Ok, X-Batch-Failed");

    // Images déjà compressées : store (niveau 0) évite de recompresser pour rien
    const archive = archiver("zip", { zlib: { level: 0 } });
    archive.on("error", (err: Error) => {
      console.error("Batch zip error:", err);
      res.destroy(err);
    });
    archive.pipe(res);
    for (const e of entries) archive.append(e.data, { name: e.name });
    archive.append(report.join("\n"), { name: "rapport.txt" });
    await archive.finalize();
  } catch (err) {
    console.error("Batch error:", err);
    if (!res.headersSent) {
      return sendFailure(res, err, "Traitement par lots échoué");
    }
  }
});

// Let Sentry capture the error before our own handler responds to the client.
Sentry.setupExpressErrorHandler(app);

// Global error handler — catches multer errors (oversized file, wrong
// field, etc.) and anything else that reaches next(err), so a failure
// always comes back as a clean JSON response instead of a generic crash.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        ok: false,
        error: "Fichier trop volumineux (25 Mo maximum)",
      });
    }
    if (err.code === "LIMIT_FILE_COUNT" || (err.code === "LIMIT_UNEXPECTED_FILE" && err.field === "files")) {
      return res.status(400).json({
        ok: false,
        error: "Trop d'images (20 maximum par lot)",
      });
    }
    return res.status(400).json({ ok: false, error: err.message });
  }
  console.error("Unhandled error:", err);
  if (!res.headersSent) {
    return sendFailure(res, err, "Erreur serveur");
  }
});
app.listen(PORT, () => {
  console.log(`✅ NOXEL Spectra backend running on http://localhost:${PORT}`);
});
