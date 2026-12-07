import { resendOrderAction } from "../actions";
import { alsoBought } from "../../domain/catalog";
import { listOrders } from "../../domain/orders";
import { titleOf } from "../../domain/types";
import { getBalanceCents } from "../../domain/users";
import { t } from "../../i18n";
import { formatUsd } from "../../lib/money";
import { ProductCard } from "../../components/ProductCard";
import { RevealKey } from "../../components/RevealKey";
import { Shell } from "../../components/Shell";
import { SubmitButton } from "../../components/SubmitButton";
import { container } from "../../server/container";
import { requireUser } from "../../server/session";

export const dynamic = "force-dynamic";

const ICON: Record<string, string> = { key: "🔑", course: "🎓", bundle: "📦", file: "📄" };

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const db = container().db;
  const orders = await listOrders(db, user.id);
  const tx = t(user.lang).web;
  const okText = sp.ok === "purchased" ? tx.purchased : sp.ok === "resent" ? tx.resent : undefined;
  // Upsell right after a purchase, while intent is highest.
  const latest = orders.find((o) => !o.parent_order_id);
  const [related, balance] = sp.ok === "purchased" && latest
    ? await Promise.all([alsoBought(db, user.id, latest.product_id), getBalanceCents(db, user.id)])
    : [[], 0];
  return (
    <Shell user={user} active="orders" flash={{ ok: sp.ok, err: sp.err, okText }}>
      {related.length > 0 && (
        <>
          <h2 className="section-title">{tx.alsoBought}</h2>
          <div className="grid">
            {related.map((p) => <ProductCard key={p.id} p={p} lang={user.lang} balance={balance} returnTo="/orders" />)}
          </div>
        </>
      )}
      <h2 className="section-title">{tx.orders}</h2>
      {orders.length === 0 && <p className="muted">{tx.noOrders}</p>}
      <div className="grid">
        {orders.map((o) => (
          <article className={`card ${o.parent_order_id ? "child" : ""}`} key={o.id}>
            <div className="row">
              <h3>{ICON[o.kind]} {titleOf(o, user.lang)}</h3>
              <span className={`badge ${o.status === "delivered" ? "ok" : "warn"}`}>{tx.orderStatus[o.status] ?? o.status}</span>
            </div>
            <div className="row">
              <span className="price">{o.parent_order_id ? <span className="stock">{tx.inBundle}</span> : formatUsd(o.price_cents)}</span>
              <span className="stock">{o.created_at.toLocaleDateString()}</span>
            </div>
            {o.kind === "key" && <RevealKey orderId={o.id} label={tx.reveal} />}
            {o.kind !== "bundle" && (
              <form action={resendOrderAction}>
                <input type="hidden" name="orderId" value={o.id} />
                <SubmitButton className="btn ghost block">{tx.resend}</SubmitButton>
              </form>
            )}
          </article>
        ))}
      </div>
    </Shell>
  );
}
