import { redirect } from "next/navigation";
import { t } from "../../i18n";
import { container } from "../../server/container";
import { currentUser } from "../../server/session";

export const dynamic = "force-dynamic";

// No passwords: the bot is the identity provider.
export default async function SignIn() {
  if (await currentUser()) redirect("/");
  const bot = container().cfg.TELEGRAM_BOT_USERNAME;
  const tx = t("es").web;
  const en = t("en").web;
  return (
    <main className="wrap center">
      <div className="panel stack" style={{ maxWidth: 420 }}>
        <div className="brand" style={{ justifyContent: "center", fontSize: 24 }}><span className="brand-mark">⚡</span>Shop</div>
        <p>{tx.signedOut}</p>
        <p className="muted">{en.signedOut}</p>
        <a className="btn block" href={`https://t.me/${bot}?start=shop`}>✈️ {tx.openBot} · {en.openBot}</a>
      </div>
    </main>
  );
}
