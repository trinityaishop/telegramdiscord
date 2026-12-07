import { shopProducts } from "../domain/catalog";
import { getBalanceCents } from "../domain/users";
import { t } from "../i18n";
import { ProductCard } from "../components/ProductCard";
import { Shell } from "../components/Shell";
import { container } from "../server/container";
import { requireUser } from "../server/session";

export const dynamic = "force-dynamic";

export default async function ShopPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const db = container().db;
  const [products, balance] = await Promise.all([shopProducts(db, user.id), getBalanceCents(db, user.id)]);
  const tx = t(user.lang).web;
  return (
    <Shell user={user} active="shop" flash={{ err: sp.err }}>
      <section className="hero">
        <h1 className="grad">{tx.heroTitle}</h1>
        <p>{tx.heroSub}</p>
        <div className="chips">
          {tx.chips.map((c) => <span className="chip" key={c}>{c}</span>)}
        </div>
      </section>
      <div className="grid">
        {products.map((p) => <ProductCard key={p.id} p={p} lang={user.lang} balance={balance} returnTo="/" />)}
      </div>
    </Shell>
  );
}
