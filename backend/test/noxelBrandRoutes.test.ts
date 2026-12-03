// Routes /api/brand avant la migration : 503 brand_disabled (jamais une erreur 500), 401 sans session
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { routeurMarque } from "../src/account/noxelBrand";

// Faux client Supabase : toute requête répond « table absente », comme avant la migration
const absente = { data: null, error: { code: "PGRST205", message: "Could not find the table in the schema cache" } };
const chaine: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? (ok: (v: unknown) => void) => ok(absente) : chaine), apply: () => chaine });
const faux: any = { from: () => chaine, storage: { from: () => chaine } };

async function appel(connecte: boolean, path: string, init?: RequestInit) {
  const app = express();
  app.use(express.json());
  app.use("/api/brand", routeurMarque({
    module: "spectra", getSupabase: () => faux,
    requireAuth: (req, res, next) => { if (!connecte) { res.status(401).json({ ok: false }); return; } (req as any).uid = "u1"; next(); },
    userIdOf: (req) => (req as any).uid,
  }));
  const srv = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/brand${path}`, init);
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}

test("sans session : 401", async () => {
  assert.equal((await appel(false, "/")).status, 401);
});
test("avant la migration : 503 brand_disabled en lecture et en écriture", async () => {
  const g = await appel(true, "/");
  assert.equal(g.status, 503);
  assert.equal(g.body.code, "brand_disabled");
  const p = await appel(true, "/companies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "NOXEL" }) });
  assert.equal(p.status, 503);
});
test("nom obligatoire : 400 avant tout accès à la base", async () => {
  const p = await appel(true, "/companies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "  " }) });
  assert.equal(p.status, 400);
  assert.equal(p.body.code, "name_required");
});
