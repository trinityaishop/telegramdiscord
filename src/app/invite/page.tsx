import { getSettings, referralLink, referralStats } from "../../domain/marketing";
import { t } from "../../i18n";
import { formatUsd } from "../../lib/money";
import { CopyButton } from "../../components/CopyButton";
import { Shell } from "../../components/Shell";
import { container } from "../../server/container";
import { requireUser } from "../../server/session";

export const dynamic = "force-dynamic";

export default async function InvitePage() {
  const user = await requireUser();
  const c = container();
  const [stats, settings] = await Promise.all([referralStats(c.db, user.id), getSettings(c.db)]);
  const tx = t(user.lang);
  const url = referralLink(c.cfg.TELEGRAM_BOT_USERNAME, user.id);
  const share = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(tx.shareText)}`;
  return (
    <Shell user={user} active="invite">
      <section className="invite-hero" style={{ marginTop: 28 }}>
        <div className="crown">🎁</div>
        <h1>{tx.web.inviteTitle}</h1>
        <p className="muted" style={{ marginTop: 6, maxWidth: 420 }}>{tx.web.inviteSub(settings.referral_percent)}</p>
        <div className="keybox" style={{ marginTop: 18 }}>{url}</div>
        <div className="two-btn">
          <CopyButton text={url} label={tx.web.copy} done={tx.web.copied} />
          <a className="btn ghost block" href={share}>✈️ {tx.web.share}</a>
        </div>
      </section>
      <div className="stats">
        <div className="panel"><div className="label">{tx.web.invited}</div><div className="stat">{stats.invited}</div></div>
        <div className="panel"><div className="label">{tx.web.buyers}</div><div className="stat">{stats.buyers}</div></div>
        <div className="panel"><div className="label">{tx.web.earned}</div><div className="stat pos">{formatUsd(stats.earnedCents)}</div></div>
      </div>
    </Shell>
  );
}
