import { describe, expect, it } from "vitest";
import { TERMS } from "../src/lib/terms";

describe("terms", () => {
  it("has the same sections in English and Spanish", () => {
    expect(TERMS.en.sections.length).toBe(TERMS.es.sections.length);
    expect(TERMS.en.sections.length).toBeGreaterThan(5);
  });

  it("never names the supplier or promises cash refunds", () => {
    const all = JSON.stringify(TERMS).toLowerCase();
    expect(all).not.toContain("eklas");
    expect(all).not.toContain("supplier");
    expect(all).toContain("not paid out in cash");
  });
});
