import { logoutAction } from "../app/actions";
import type { User } from "../domain/types";
import { getBalanceCents } from "../domain/users";
import { errorText, t } from "../i18n";
import { formatUsd } from "../lib/money";
import { container } from "../server/container";

type Tab = "shop" | "wallet" | "vip" | "orders" | "invite";

export async function Shell({ user, active, flash, children }: {
  user: User;
  active: Tab;
  flash?: { ok?: string; err?: string; okText?: string };
  children: React.ReactNode;
}) {
  const tx = t(user.lang).web;
  const balance = await getBalanceCents(container().db, user.id);
  const tabs: [Tab, string, string][] = [["shop", "/", tx.shop], ["wallet", "/wallet", tx.wallet], ["vip", "/vip", tx.vip], ["orders", "/orders", tx.orders], ["invite", "/invite", tx.invite]];
  return (
    <>
      <header className="top">
        <div className="top-inner">
          <a href="/" className="brand"><span className="brand-mark">⚡</span>Shop</a>
          <nav className="nav">
            {tabs.map(([id, href, label]) => (
              <a key={id} href={href} aria-current={active === id ? "page" : undefined}>{label}</a>
            ))}
          </nav>
          <a href="/wallet" className="pill" title={tx.balance}>{formatUsd(balance)}</a>
          <form action={logoutAction}><button className="btn ghost" style={{ padding: "7px 10px" }} title={tx.logout} aria-label={tx.logout}>⎋</button></form>
        </div>
      </header>
      <main className="wrap">
        {flash?.err && <div className="flash err" role="alert">{errorText(user.lang, flash.err)}</div>}
        {flash?.ok && flash.okText && <div className="flash ok" role="status">{flash.okText}</div>}
        {children}
      </main>
    </>
  );
}
