/**
 * RF0 characterization freeze for `detectArchitecturePressure`.
 *
 * Each case commits the full observed `{ level, score, signals }` payload plus its
 * `digestJson` — including every `evidenceDetails` entry, whose `observedAt` the engine pins to
 * the epoch so the payload is machine-independent. There is no regeneration path: a scoring,
 * severity, threshold, or cap change fails here instead of silently redefining "pressure".
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { digestJson, type Json } from "@archcontext/contracts";
import { detectArchitecturePressure, type ArchitecturePressure, type PressureInput } from "../src/index";

interface BaselineFixture {
  id: string;
  description: string;
  input: PressureInput;
  expected: ArchitecturePressure;
  digest: string;
}

function loadFixtures(name: string): BaselineFixture[] {
  const path = new URL(`./fixtures/refactor-baseline/${name}.json`, import.meta.url);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as BaselineFixture[];
  if (parsed.length === 0) throw new Error(`refactor-baseline fixture is empty: ${name}`);
  return parsed;
}

const fixtures = loadFixtures("architecture-pressure");

describe("RF0 baseline: detectArchitecturePressure payloads", () => {
  for (const fixture of fixtures) {
    test(`${fixture.id} — ${fixture.description}`, () => {
      const actual = detectArchitecturePressure(fixture.input);
      expect(actual).toEqual(fixture.expected);
      expect(digestJson(actual as unknown as Json)).toBe(fixture.digest);
    });
  }
});
