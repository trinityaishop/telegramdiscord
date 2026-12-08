-- Covering indexes for foreign keys flagged by the performance advisor. Without them, a
-- delete or join on the parent table scans the child table. orders.key_id is on the
-- key-reveal path, so it matters most.
create index if not exists orders_key_id_fk_idx on orders (key_id);
create index if not exists orders_coupon_code_fk_idx on orders (coupon_code);
create index if not exists product_keys_order_id_fk_idx on product_keys (order_id);
create index if not exists reviews_user_id_fk_idx on reviews (user_id);
create index if not exists login_tokens_user_id_fk_idx on login_tokens (user_id);
create index if not exists coupon_redemptions_order_id_fk_idx on coupon_redemptions (order_id);
create index if not exists coupon_redemptions_user_id_fk_idx on coupon_redemptions (user_id);
create index if not exists events_product_id_fk_idx on events (product_id);
create index if not exists free_claims_order_id_fk_idx on free_claims (order_id);
create index if not exists free_claims_product_id_fk_idx on free_claims (product_id);
create index if not exists stock_watch_product_id_fk_idx on stock_watch (product_id);
create index if not exists bundle_items_item_id_fk_idx on bundle_items (item_id);
create index if not exists vip_memberships_plan_id_fk_idx on vip_memberships (plan_id);
create index if not exists vip_purchases_plan_id_fk_idx on vip_purchases (plan_id);
create index if not exists vip_purchases_user_id_fk_idx on vip_purchases (user_id);
