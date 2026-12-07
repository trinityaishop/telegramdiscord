import { randomUUID } from "node:crypto";
import { buyProductAction, watchProductAction } from "../app/actions";
import { descriptionOf, titleOf, type Lang, type ShopProduct } from "../domain/types";
import { t } from "../i18n";
import { formatUsd } from "../lib/money";
import { Countdown } from "./Countdown";
import { SubmitButton } from "./SubmitButton";

export function ProductCard({ p, lang, balance, returnTo, full = false }: {
  p: ShopProduct;
  lang: Lang;
  balance: number;
  returnTo: string;
  full?: boolean;
}) {
  const tx = t(lang).web;
  const soldOut = p.available !== null && p.available <= 0;
  const short = balance < p.price_cents;
  const discounted = p.price_cents < p.base_price_cents;
  const href = `/product/${encodeURIComponent(p.sku)}`;
  const icon = p.kind === "course" ? "🎓" : p.kind === "bundle" ? "📦" : "🔑";
  return (
    <article className={`card ${p.on_sale ? "sale" : ""} ${p.early_access ? "early" : ""}`}>
      <a href={href} className={`thumb ${p.kind}`} aria-hidden>
        {p.image_url ? <img src={p.image_url} alt="" loading="lazy" /> : icon}
        <span className="tags">
          {p.on_sale && <span className="tag hot">SALE</span>}
          {p.early_access && <span className="tag gold">{tx.earlyAccess}</span>}
        </span>
      </a>
      <a href={href}><h3>{titleOf(p, lang)}</h3></a>
      {p.rating_count > 0 || p.sold_week > 0 ? (
        <div className="proof">
          {p.rating_count > 0 && <span>★ {p.rating_avg} <span className="muted">({tx.reviews(p.rating_count)})</span></span>}
          {p.sold_week > 0 && <span>{tx.soldWeek(p.sold_week)}</span>}
        </div>
      ) : null}
      <p className="desc" style={full ? { WebkitLineClamp: "unset" } : undefined}>{descriptionOf(p, lang)}</p>
      {p.bundle_skus && <p className="stock">{tx.bundleOf}: {p.bundle_skus.join(" + ")}</p>}
      {p.on_sale && p.sale_ends_at && <Countdown endsAt={new Date(p.sale_ends_at).toISOString()} label={tx.endsIn} />}
      <div className="row" style={{ marginTop: "auto" }}>
        <span className="price">
          {discounted && <s className="was">{formatUsd(p.base_price_cents)}</s>}
          {formatUsd(p.price_cents)}
          {p.vip_priced && <span className="vip-badge">{tx.vipPrice}</span>}
        </span>
        <span className={`stock ${p.available !== null && p.available <= 5 ? "low" : ""}`}>
          {p.available === null ? tx.unlimited : soldOut ? tx.soldOut : tx.inStock(p.available)}
        </span>
      </div>
      {soldOut ? (
        p.watching ? <span className="btn ghost block" aria-disabled>{tx.watching}</span> : (
          <form action={watchProductAction}>
            <input type="hidden" name="productId" value={p.id} />
            <input type="hidden" name="returnTo" value={returnTo} />
            <SubmitButton className="btn ghost block">{tx.notifyMe}</SubmitButton>
          </form>
        )
      ) : short ? (
        <a className="btn ghost" href="/wallet">{t(lang).btnTopup} · {formatUsd(p.price_cents - balance)}</a>
      ) : (
        <form action={buyProductAction} className="buy-form">
          <input type="hidden" name="productId" value={p.id} />
          {/* Fresh per render: a double-click resubmits the same key → one order, one charge. */}
          <input type="hidden" name="idem" value={`web:${randomUUID()}`} />
          <input type="hidden" name="returnTo" value={returnTo} />
          {full && <input className="input coupon" name="coupon" placeholder={tx.coupon} autoComplete="off" maxLength={32} />}
          <SubmitButton className="btn block">{`${tx.buy} · ${formatUsd(p.price_cents)}`}</SubmitButton>
        </form>
      )}
    </article>
  );
}
