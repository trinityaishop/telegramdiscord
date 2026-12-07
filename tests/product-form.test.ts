import { describe, expect, it } from "vitest";
import { DomainError } from "../src/db/client";
import { parseBundleItems, parseKeyLines, parseProductForm, parseUsdToCents } from "../src/domain/product-form";

const base = {
  sku: "win11",
  kind: "key",
  title_en: "Windows 11 Pro",
  price_usd: "19.90",
};

const invalid = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe("INVALID_INPUT");
    return;
  }
  throw new Error("expected INVALID_INPUT");
};

describe("parseUsdToCents", () => {
  it("converts whole and fractional dollars exactly", () => {
    expect(parseUsdToCents("19.90")).toBe(1990);
    expect(parseUsdToCents("5")).toBe(500);
    expect(parseUsdToCents("0,99")).toBe(99); // comma decimal separator
    expect(parseUsdToCents(" 12.5 ")).toBe(1250);
  });

  it("rejects zero, negatives, junk and over-cap amounts", () => {
    invalid(() => parseUsdToCents("0"));
    invalid(() => parseUsdToCents("-3"));
    invalid(() => parseUsdToCents("abc"));
    invalid(() => parseUsdToCents("1.234"));
    invalid(() => parseUsdToCents("100001"));
    invalid(() => parseUsdToCents(""));
  });
});

describe("parseBundleItems", () => {
  it("reads sku*qty pairs and defaults the quantity to 1", () => {
    expect(parseBundleItems("win11*2, office")).toEqual([
      { sku: "win11", qty: 2 },
      { sku: "office", qty: 1 },
    ]);
  });

  it("rejects an empty list, a malformed item and a zero quantity", () => {
    invalid(() => parseBundleItems(" , "));
    invalid(() => parseBundleItems("win 11*1"));
    invalid(() => parseBundleItems("win11*0"));
  });
});

describe("parseProductForm", () => {
  it("builds a key product, filling Spanish and descriptions from English", () => {
    const p = parseProductForm(base);
    expect(p).toMatchObject({
      sku: "win11",
      kind: "key",
      title_en: "Windows 11 Pro",
      title_es: "Windows 11 Pro",
      description_en: "Windows 11 Pro",
      price_cents: 1990,
      course_chat_id: null,
      active: false, // unchecked checkbox is absent from the form
      free_sample: false,
      watermark: false,
      items: undefined,
    });
  });

  it("treats a checked 'active' box as visible", () => {
    expect(parseProductForm({ ...base, active: "on" }).active).toBe(true);
  });

  it("requires a chat id for courses", () => {
    invalid(() => parseProductForm({ ...base, sku: "course1", kind: "course" }));
    expect(parseProductForm({ ...base, sku: "course1", kind: "course", course_chat_id: "-1001234567890" }).course_chat_id).toBe(-1001234567890);
  });

  it("parses bundle items only for bundles", () => {
    const b = parseProductForm({ ...base, sku: "pack", kind: "bundle", items: "win11*1, office*2" });
    expect(b.items).toEqual([{ sku: "win11", qty: 1 }, { sku: "office", qty: 2 }]);
  });

  it("rejects bad SKUs, kinds, titles, sort values and non-https images", () => {
    invalid(() => parseProductForm({ ...base, sku: "bad sku!" }));
    invalid(() => parseProductForm({ ...base, kind: "widget" }));
    invalid(() => parseProductForm({ ...base, title_en: "   " }));
    invalid(() => parseProductForm({ ...base, sort: "-1" }));
    invalid(() => parseProductForm({ ...base, image_url: "http://insecure.example/x.png" }));
  });
});

describe("parseKeyLines", () => {
  it("drops blank lines and trims Windows line endings", () => {
    expect(parseKeyLines("AAA-1\r\n\r\n  BBB-2  \n")).toEqual(["AAA-1", "BBB-2"]);
  });

  it("rejects an empty submission", () => {
    invalid(() => parseKeyLines("  \n  "));
  });
});
