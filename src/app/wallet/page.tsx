import { startTopupAction } from "../actions";

import { getSettings } from "../../domain/marketing";
import { getBalanceCents, walletHistory } from "../../domain/users";
import { listPayments } from "../../payments/topups";
import { t } from "../../i18n";
import { formatUsd } from "../../lib/money";
import { Shell } from "../../components/Shell";
import { SubmitButton } from "../../components/SubmitButton";
import { WalletRefresh } from "../../components/WalletRefresh";
import { container, enabledMethods } from "../../server/container";
import { requireUser } from "../../server/session";

export const dynamic = "force-dynamic";

const PRESETS = [10, 25, 50, 100, 250];
const badge = (s: string) => (s === "finished" ? "ok" : s === "review" || s === "partially_paid" ? "warn" : s === "failed" || s === "expired" ? "err" : "");

export default async function WalletPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const c = container();
  const [balance, history, payments, settings] = await Promise.all([
    getBalanceCents(c.db, user.id), walletHistory(c.db, user.id), listPayments(c.db, user.id, 10), getSettings(c.db),
  ]);
  const pending = payments.filter(
    (payment) => !payment.credited_at && ["created", "waiting", "confirming", "confirmed", "sending"].includes(payment.status),
  );
  const methods = enabledMethods();
  const tx = t(user.lang).web;
  return (
    <Shell user={user} active="wallet" flash={{ err: sp.err }}>
      <WalletRefresh pending={pending.length > 0} />
      {pending.some((payment) => payment.id === sp.topup) && <div className="flash ok" role="status">{tx.topupPending}</div>}
      <div className="two" style={{ marginTop: 28 }}>
        <section className="panel stack">
          <div>
            <div className="label">{tx.balance}</div>
            <div className="balance-big">{formatUsd(balance)}</div>
          </div>
          {user.next_topup_bonus_percent > 0 && <div className="flash ok" style={{ margin: 0 }}>{tx.personalBonus(user.next_topup_bonus_percent)}</div>}
          {settings.topup_bonus.length > 0 && (
            <div>
              <div className="label">{tx.bonusTiers}</div>
              <div className="chips" style={{ marginTop: 8 }}>
                {settings.topup_bonus.map((b) => <span className="chip bonus" key={b.min_cents}>🎁 {formatUsd(b.min_cents)}+ → +{b.percent}%</span>)}
              </div>
            </div>
          )}
          <form action={startTopupAction} className="stack">
            <div className="label">{tx.amount}</div>
            <div className="options">
              {PRESETS.map((v, i) => (
                <label className="opt" key={v}>
                  <input type="radio" name="amount" value={v} defaultChecked={i === 1} />
                  <span>${v}</span>
                </label>
              ))}
            </div>
            <div className="label">{tx.payWith}</div>
            <div className="options">
              {methods.map((m, i) => (
                <label className="opt" key={m.id}>
                  <input type="radio" name="method" value={m.id} defaultChecked={i === 0} />
                  <span>{m.label} <small className="muted">{m.network}</small></span>
                </label>
              ))}
            </div>
            <SubmitButton className="btn block">{tx.continue} →</SubmitButton>
            <p className="muted" style={{ fontSize: 12 }}>
              {formatUsd(c.topupCfg.minCents)} – {formatUsd(c.topupCfg.maxCents)} · {tx.btcNote}
            </p>
          </form>
        </section>
        <section className="stack">
          <div className="panel">
            <h2>{tx.history}</h2>
            <div className="list">
              {history.length === 0 && <p className="muted">—</p>}
              {history.map((h, i) => (
                <div className="li" key={i}>
                  <div>{tx.kinds[h.kind] ?? h.kind}<div className="sub">{h.created_at.toLocaleString()}</div></div>
                  <span className={`amt ${h.amount_cents > 0 ? "pos" : ""}`}>{h.amount_cents > 0 ? "+" : ""}{formatUsd(h.amount_cents)}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="panel">
            <h2>{tx.payments}</h2>
            <div className="list">
              {payments.length === 0 && <p className="muted">—</p>}
              {payments.map((p) => (
                <div className="li" key={p.id}>
                  <div>{formatUsd(p.price_cents)} · {p.pay_currency.toUpperCase()}<div className="sub">{p.created_at.toLocaleString()}</div></div>
                  {p.status === "waiting" && p.invoice_url
                    ? <a className="badge warn" href={p.invoice_url}>pay ↗</a>
                    : <span className={`badge ${badge(p.status)}`}>{p.status.replace("_", " ")}</span>}
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </Shell>
  );
}
