import { notFound } from "next/navigation";
import { alsoBought, shopProduct } from "../../../domain/catalog";
import { recordEvent } from "../../../domain/marketing";
import { getBalanceCents } from "../../../domain/users";
import { t } from "../../../i18n";
import { ProductCard } from "../../../components/ProductCard";
import { Shell } from "../../../components/Shell";
import { container } from "../../../server/container";
import { requireUser } from "../../../server/session";

export const dynamic = "force-dynamic";

export default async function ProductPage({ params, searchParams }: {
  params: Promise<{ sku: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  const user = await requireUser();
  const [{ sku }, sp] = await Promise.all([params, searchParams]);
  const db = container().db;
  const product = await shopProduct(db, user.id, decodeURIComponent(sku));
  if (!product) notFound();
  // The view event powers "still thinking about it?" nudges and the funnel.
  const [balance, related] = await Promise.all([
    getBalanceCents(db, user.id), alsoBought(db, user.id, product.id), recordEvent(db, user.id, "view", product.id),
  ]);
  const returnTo = `/product/${encodeURIComponent(product.sku)}`;
  return (
    <Shell user={user} active="shop" flash={{ err: sp.err }}>
      <div style={{ maxWidth: 460, margin: "40px auto 0" }}>
        <ProductCard p={product} lang={user.lang} balance={balance} returnTo={returnTo} full />
      </div>
      {related.length > 0 && (
        <>
          <h2 className="section-title">{t(user.lang).web.alsoBought}</h2>
          <div className="grid">
            {related.map((p) => <ProductCard key={p.id} p={p} lang={user.lang} balance={balance} returnTo={returnTo} />)}
          </div>
        </>
      )}
    </Shell>
  );
}
