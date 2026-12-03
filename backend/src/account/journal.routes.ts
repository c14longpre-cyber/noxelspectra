// Journal commun NOXEL (Profil de marque) : une image allégée pour un site connu (lien « Optimiser dans NOXEL SPECTRA »
// de NOXEL SEO, qui passe ?site=) est notée « spectra:images.optimized ». Seulement le domaine, l'outil et les tailles
// avant / après : jamais l'image ni son nom. Ne bloque jamais l'outil (noterEvenement ignore les erreurs).
import { Router, type Request, type Response } from "express";
import { requireUser } from "./middleware";
import { getSupabase } from "./supabase";
import { domaineDe, noterEvenement } from "./noxelBrand";

export const OUTILS_JOURNAL = ["convert", "resize", "social"] as const;
const MAX_OCTETS = 200 * 1024 * 1024;
const PAR_HEURE = 60;

/** Valide la demande : domaine nu, outil connu, tailles entières et plausibles ; null si quelque chose cloche. */
export function evenementImage(body: unknown): { domain: string; data: { tool: string; before: number; after: number; saved: number } } | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const domain = domaineDe(b.site);
  const tool = String(b.tool ?? "");
  const before = Number(b.before), after = Number(b.after);
  if (!domain || !(OUTILS_JOURNAL as readonly string[]).includes(tool)) return null;
  if (!Number.isInteger(before) || !Number.isInteger(after) || before <= 0 || after <= 0 || before > MAX_OCTETS || after > MAX_OCTETS) return null;
  return { domain, data: { tool, before, after, saved: Math.max(0, before - after) } };
}

const compte = new Map<string, { heure: number; n: number }>();

export const journalRouter = Router();

journalRouter.post("/journal/images", requireUser, async (req: Request, res: Response) => {
  const userId = (req as any).demandeur?.user?.id as string;
  const e = evenementImage(req.body);
  if (!e) return res.status(400).json({ ok: false, code: "bad_request", error: "Demande invalide." });
  const heure = Math.floor(Date.now() / 3_600_000);
  const c = compte.get(userId);
  const n = c && c.heure === heure ? c.n : 0;
  if (n >= PAR_HEURE) return res.json({ ok: true, noted: false });  // au-delà, rien n'est noté, sans erreur pour l'outil
  compte.set(userId, { heure, n: n + 1 });
  await noterEvenement(getSupabase, { userId, module: "spectra", type: "images.optimized", domain: e.domain, data: e.data });
  return res.json({ ok: true, noted: true });
});
