import { randomUUID } from "node:crypto";
import { buyVipAction, setAutoRenewAction } from "../actions";
import { titleOf } from "../../domain/types";
import { getBalanceCents } from "../../domain/users";
import { getMembership, isVipActive, listPlans } from "../../domain/vip";
import { t } from "../../i18n";
import { formatUsd } from "../../lib/money";
import { Shell } from "../../components/Shell";
import { SubmitButton } from "../../components/SubmitButton";
import { container } from "../../server/container";
import { requireUser } from "../../server/session";

export const dynamic = "force-dynamic";

export default async function VipPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const db = container().db;
  const [plans, membership, balance] = await Promise.all([listPlans(db), getMembership(db, user.id), getBalanceCents(db, user.id)]);
  const active = isVipActive(membership);
  const tx = t(user.lang);
  return (
    <Shell user={user} active="vip" flash={{ ok: sp.ok, err: sp.err, okText: sp.ok === "vip" ? tx.web.vipActivated : undefined }}>
      <section className="vip-hero" style={{ marginTop: 28 }}>
        <div className="crown">👑</div>
        <h1>{tx.web.vipTitle}</h1>
        <p className="muted" style={{ marginTop: 6 }}>{active ? tx.web.vipActive(membership!.expires_at) : tx.web.vipNone}</p>
        {membership && (
          <form action={setAutoRenewAction} style={{ marginTop: 16 }}>
            <input type="hidden" name="on" value={membership.auto_renew ? "0" : "1"} />
            <SubmitButton className="btn ghost">{membership.auto_renew ? "✅" : "⬜️"} {tx.web.autoRenew}</SubmitButton>
          </form>
        )}
      </section>
      <h2 className="section-title">{active ? tx.web.extend : tx.web.getVip}</h2>
      <div className="plans">
        {plans.map((p) => (
          <article className="card plan" key={p.id}>
            <h3>{titleOf(p, user.lang)}</h3>
            <div className="row">
              <span className="price">{formatUsd(p.price_cents)}</span>
              <span className="stock">{tx.web.perDays(p.days)}</span>
            </div>
            {balance < p.price_cents ? (
              <a className="btn ghost" href="/wallet">{tx.btnTopup} · {formatUsd(p.price_cents - balance)}</a>
            ) : (
              <form action={buyVipAction}>
                <input type="hidden" name="planId" value={p.id} />
                <input type="hidden" name="idem" value={`web:${randomUUID()}`} />
                <SubmitButton className="btn gold block">{active ? tx.web.extend : tx.web.getVip}</SubmitButton>
              </form>
            )}
          </article>
        ))}
      </div>
    </Shell>
  );
}
