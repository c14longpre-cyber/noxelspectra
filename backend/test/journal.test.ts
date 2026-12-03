// Journal commun : validation d'une image allégée (sans appel réseau) : npx tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { evenementImage } from "../src/account/journal.routes";

test("domaine nu, outil connu, gain jamais négatif", () => {
  const e = evenementImage({ site: "https://www.Toiture.ca/page", tool: "resize", before: 120000, after: 80000 });
  assert.deepEqual(e, { domain: "toiture.ca", data: { tool: "resize", before: 120000, after: 80000, saved: 40000 } });
  assert.equal(evenementImage({ site: "toiture.ca", tool: "convert", before: 1000, after: 1500 })?.data.saved, 0);
});

test("demandes refusées : site ou outil inconnu, tailles invalides", () => {
  assert.equal(evenementImage({ site: "localhost", tool: "resize", before: 10, after: 5 }), null);
  assert.equal(evenementImage({ site: "toiture.ca", tool: "recolor", before: 10, after: 5 }), null);
  assert.equal(evenementImage({ site: "toiture.ca", tool: "resize", before: 0, after: 5 }), null);
  assert.equal(evenementImage({ site: "toiture.ca", tool: "resize", before: 1.5, after: 1 }), null);
  assert.equal(evenementImage(null), null);
});
