import { DomainError } from "../db/client";
import type { ProductInput } from "./catalog";
import type { ProductKind } from "./types";

// Turns raw admin-form fields into a validated ProductInput. Pure and synchronous
// so the web admin and any future importer share one validation path, and so it
// can be unit-tested without a database. Every failure is an INVALID_INPUT
// DomainError, which the actions layer maps to a flash message.

const KINDS: readonly ProductKind[] = ["key", "course", "file", "bundle", "supplied"];
const SKU = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const MAX_USD_CENTS = 10_000_000; // $100,000 — a sanity cap, not a business rule

const bad = (msg: string): never => {
  throw new DomainError("INVALID_INPUT", msg);
};

export function parseUsdToCents(raw: string): number {
  const s = raw.trim().replace(",", ".");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s)) bad("price must be a USD amount such as 19.90");
  const cents = Math.round(Number(s) * 100);
  if (cents <= 0 || cents > MAX_USD_CENTS) bad("price must be above $0 and at most $100,000");
  return cents;
}

/** "win11*1, office*2" → [{sku:"win11",qty:1},{sku:"office",qty:2}] */
export function parseBundleItems(raw: string): { sku: string; qty: number }[] {
  const parts = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length === 0) bad("a bundle needs at least one item, e.g. win11*1, office*1");
  return parts.map((part) => {
    const m = /^([a-z0-9][a-z0-9_-]{0,63})(?:\s*\*\s*(\d{1,3}))?$/i.exec(part);
    if (!m) bad(`bad bundle item "${part}" — write it as sku*qty`);
    const qty = m![2] ? Number(m![2]) : 1;
    if (qty < 1) bad(`bundle item ${m![1]} needs a quantity of at least 1`);
    return { sku: m![1], qty };
  });
}

export function parseProductForm(f: Record<string, string>): ProductInput {
  const sku = (f.sku ?? "").trim();
  if (!SKU.test(sku)) bad("sku: letters, numbers, - or _ only (max 64 characters)");

  const kind = (f.kind ?? "") as ProductKind;
  if (!KINDS.includes(kind)) bad("kind must be key, course, file, bundle or supplied");

  const title_en = (f.title_en ?? "").trim();
  if (!title_en || title_en.length > 120) bad("English title is required (max 120 characters)");
  const title_es = (f.title_es ?? "").trim() || title_en;

  const courseRaw = (f.course_chat_id ?? "").trim();
  const course_chat_id = courseRaw === "" ? null : Number(courseRaw);
  if (course_chat_id !== null && !Number.isSafeInteger(course_chat_id)) bad("course chat id must be a whole number");
  if (kind === "course" && course_chat_id === null) bad("a course needs the chat id it grants access to");

  const sortRaw = (f.sort ?? "").trim();
  const sort = sortRaw === "" ? 0 : Number(sortRaw);
  if (!Number.isSafeInteger(sort) || sort < 0 || sort > 10_000) bad("sort must be a whole number from 0 to 10000");

  // A supplied product is bought from its supplier after payment, so it needs the upstream id.
  const supplierIdRaw = (f.supplier_product_id ?? "").trim();
  const supplier_product_id = supplierIdRaw === "" ? null : Number(supplierIdRaw);
  if (kind === "supplied") {
    if (supplier_product_id === null || !Number.isSafeInteger(supplier_product_id) || supplier_product_id <= 0) {
      bad("a supplied product needs its supplier product id (a whole number)");
    }
  } else if (supplier_product_id !== null) {
    bad("only supplied products take a supplier product id");
  }

  const imageRaw = (f.image_url ?? "").trim();
  if (imageRaw && !/^https:\/\/\S+$/.test(imageRaw)) bad("image must be an https:// link");

  const noteEn = (f.delivery_note_en ?? "").trim();
  const noteEs = (f.delivery_note_es ?? "").trim();
  if (noteEn.length > 80 || noteEs.length > 80) bad("delivery notes may be at most 80 characters");

  return {
    sku,
    kind,
    title_en,
    title_es,
    description_en: (f.description_en ?? "").trim() || title_en,
    description_es: (f.description_es ?? "").trim() || title_es,
    price_cents: parseUsdToCents(f.price_usd ?? ""),
    course_chat_id,
    image_url: imageRaw || null,
    active: f.active === "on",
    sort,
    free_sample: f.free_sample === "on",
    watermark: f.watermark === "on",
    items: kind === "bundle" ? parseBundleItems(f.items ?? "") : undefined,
    supplier: kind === "supplied" ? "eklas" : null,
    supplier_product_id: kind === "supplied" ? supplier_product_id : null,
    preorder: f.preorder === "on",
    delivery_note_en: noteEn || null,
    delivery_note_es: noteEs || noteEn || null,
  };
}

/** One key per line; blanks dropped, duplicates removed here and again in addKeys. */
export function parseKeyLines(raw: string): string[] {
  const keys = raw.split(/\r?\n/).map((k) => k.trim()).filter((k) => k.length > 0);
  if (keys.length === 0) bad("paste at least one key, one per line");
  if (keys.length > 5000) bad("load at most 5000 keys per submit");
  return keys;
}
