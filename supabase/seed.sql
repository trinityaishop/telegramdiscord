-- Starter catalog + VIP plans. Edit freely; products can also be managed
-- from the bot with /product {json}.
insert into vip_plans(id, days, price_cents, title_en, title_es, sort) values
  ('monthly',   30,  1900, 'VIP · 1 month',  'VIP · 1 mes',   1),
  ('quarterly', 90,  4900, 'VIP · 3 months', 'VIP · 3 meses', 2),
  ('yearly',    365, 14900,'VIP · 1 year',   'VIP · 1 año',   3)
on conflict (id) do nothing;

insert into products(sku, kind, title_en, title_es, description_en, description_es, price_cents, sort) values
  ('demo-key', 'key', 'Demo License Key', 'Licencia de prueba',
   'Example key product. Load real keys with /addkeys demo-key.',
   'Producto de ejemplo. Carga claves reales con /addkeys demo-key.', 990, 1)
on conflict (sku) do nothing;

-- A couple of coupons and a free-sample file product for demos.
insert into coupons(code, percent, max_uses, min_cents) values
  ('WELCOME10', 10, 0, 0),
  ('VIP20', 20, 100, 1000)
on conflict (code) do nothing;
