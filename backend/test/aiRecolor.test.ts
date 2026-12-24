// Recoloration IA : consigne envoyée au modèle (sans appel réseau) : npx tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { consigneRecoloration, RECOLOR_AI } from "../src/account/ai.routes";

test("la consigne garde la demande, limite le changement aux couleurs et cite les HEX", () => {
  const c = consigneRecoloration("le chandail en bleu marine", ["#1e3a8a", "#3ddc84"]);
  assert.match(c, /le chandail en bleu marine/);
  assert.match(c, /#1e3a8a, #3ddc84/);
  assert.match(c, /Change only colors/);
});

test("sans couleurs imposées, aucune mention de HEX", () => {
  assert.doesNotMatch(consigneRecoloration("ciel orangé", []), /exactly these colors/);
});

test("1 crédit pour une image ramenée à 1 mégapixel au plus", () => {
  assert.equal(RECOLOR_AI.cost, 1);
  assert.equal(RECOLOR_AI.maxInputMP, 1);
});
