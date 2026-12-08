-- Per-product delivery promise, shown to buyers before they pay ("Instant", "Within 1 hour").
-- Additive only: shop_products is left untouched. The app joins products for preorder and the
-- notes (shop_products never returned `preorder`, so storefronts could not show pre-orders).
alter table products
  add column delivery_note_en text check (delivery_note_en is null or char_length(delivery_note_en) <= 80),
  add column delivery_note_es text check (delivery_note_es is null or char_length(delivery_note_es) <= 80);
