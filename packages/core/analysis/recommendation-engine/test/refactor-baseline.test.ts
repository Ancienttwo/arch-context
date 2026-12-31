/**
 * RF0 characterization freeze for the recommendation scheduler.
 *
 * RF3 migrates recommendations v2 → v3. These fixtures commit the exact v2 payloads the current
 * engine emits at a fixed `now`, so the migration has to state which fields it changes instead of
 * absorbing a drift. Everything here is deterministic by construction: `now` is literal, every
 * digest input is a literal, and no wall clock or filesystem is read.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { digestJson, type Json } from "@archcontext/contracts";
import {
  planRecommendationRun,
  recommendationFingerprint,
  type PlanRecommendationRunInput
} from "../src/index";

interface BaselineFixture<TInput> {
  id: string;
  description: string;
  input: TInput;
  expected: unknown;
  digest: string;
}

function loadFixtures<TInput>(name: string): BaselineFixture<TInput>[] {
  const path = new URL(`./fixtures/refactor-baseline/${name}.json`, import.meta.url);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as BaselineFixture<TInput>[];
  if (parsed.length === 0) throw new Error(`refactor-baseline fixture is empty: ${name}`);
  return parsed;
}

function expectFrozen(actual: unknown, fixture: BaselineFixture<unknown>): void {
  expect(actual).toEqual(fixture.expected);
  expect(digestJson(actual as Json)).toBe(fixture.digest);
}

const fingerprintFixtures = loadFixtures<Parameters<typeof recommendationFingerprint>[0]>("recommendation-fingerprint");
const planFixtures = loadFixtures<PlanRecommendationRunInput>("plan-recommendation-run");

describe("RF0 baseline: recommendationFingerprint digests", () => {
  for (const fixture of fingerprintFixtures) {
    test(`${fixture.id} — ${fixture.description}`, () => {
      expectFrozen({ fingerprint: recommendationFingerprint(fixture.input) }, fixture);
    });
  }
});

describe("RF0 baseline: planRecommendationRun payloads at a fixed now", () => {
  for (const fixture of planFixtures) {
    test(`${fixture.id} — ${fixture.description}`, () => {
      expectFrozen(planRecommendationRun(fixture.input), fixture);
    });
  }
});
