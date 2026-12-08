import { setupDiscordAction, cancelGiveawayAction, createGiveawayAction, resolveRequestAction, addKeysAction, cancelChannelPostAction, createCampaignAction, refundDeliveredAction, scheduleCalendarAction, pendingOrderAction, releasePreordersAction, saveProductAction, scheduleChannelPostAction, testEklasAction, toggleProductAction } from "./actions";
import { attention } from "../../domain/attention";
import { listGiveaways } from "../../domain/giveaways";
import { topRequests } from "../../domain/requests";
import { listPosts } from "../../domain/channel-posts";
import { campaignReport } from "../../domain/channel-growth";
import { listPendingOrders } from "../../domain/supplier";
import { listProducts } from "../../domain/catalog";
import { formatUsd } from "../../lib/money";
import { container } from "../../server/container";
import { requireAdmin } from "../../server/session";

export const dynamic = "force-dynamic";

const FLASH: Record<string, string> = {
  saved: "Product saved.",
  keys: "Keys loaded.",
  shown: "Product is now visible in the shop.",
  hidden: "Product is hidden from the shop.",
  released: "Pre-orders released into fulfilment.",
  giveaway: "Giveaway started and announced.",
  discord: "Discord is set up: commands registered and the server structure built.",
  giveaway_cancelled: "Giveaway stopped.",
  request: "Request updated.",
  order: "Order updated.",
};

export default async function AdminPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const admin = await requireAdmin();
  const sp = await searchParams;
  const products = await listProducts(container().db, { includeInactive: true });
  const pending = await listPendingOrders(container().db);
  const posts = await listPosts(container().db);
  const growth = await campaignReport(container().db);
  const todo = await attention(container().db);
  const giveaways = await listGiveaways(container().db, 5);
  const requests = await topRequests(container().db, { limit: 10 });
  const editing = sp.edit ? products.find((p) => p.sku === sp.edit) : undefined;
  // listProducts selects p.*, so the row carries these flags at runtime even though
  // the ProductWithStock type doesn't declare them.
  const flags = editing as (typeof editing & { free_sample?: boolean; watermark?: boolean; preorder?: boolean; supplier_product_id?: number | null }) | undefined;
  const v = (x: string | number | null | undefined) => (x === null || x === undefined ? "" : String(x));

  return (
    <main className="wrap stack" style={{ padding: "32px 0", gap: 24 }}>
      <header>
        <h1 style={{ margin: 0 }}>Shop admin</h1>
        <p className="muted" style={{ margin: "4px 0 0" }}>Signed in as {admin.first_name ?? admin.username ?? admin.id}. Changes go live immediately.</p>
      </header>

      {sp.ok && FLASH[sp.ok] && <div className="flash ok" role="status">{FLASH[sp.ok]}{sp.ok === "keys" ? ` Added ${sp.added ?? 0}, skipped ${sp.skipped ?? 0} duplicates.` : ""}</div>}
      {sp.err && <div className="flash err" role="alert">Could not save: {sp.err.replaceAll("_", " ").toLowerCase()}</div>}
      {sp.ok === "released" && <div className="flash ok" role="status">Released {sp.released ?? 0} pre-order(s) into fulfilment.</div>}
      {sp.eklas === "pass" && <div className="flash ok" role="status">Supplier key check: PASS.</div>}
      {sp.eklas === "fail" && <div className="flash err" role="alert">Supplier key check: FAIL. Check the Worker secret EKLAS_API_KEY.</div>}

      <section className="panel stack" aria-label="Needs attention">
        <h2 style={{ margin: 0 }}>Needs your attention</h2>
        {todo.openTickets + todo.waitingOrders + todo.openRequests === 0 && <p style={{ margin: 0 }}>✅ Nothing is waiting on you.</p>}
        <ul style={{ margin: 0, paddingLeft: 20 }}>
          {todo.waitingOrders > 0 && <li><a href="#pending">{todo.waitingOrders} order(s) waiting</a> (release pre-orders, check supplier orders)</li>}
          {todo.openRequests > 0 && <li><a href="#requests">{todo.openRequests} product request(s)</a> to review</li>}
          {todo.openTickets > 0 && <li>{todo.openTickets} support ticket(s): answer in the bot with <code>/tickets</code> then <code>/reply NUMBER text</code></li>}
          {todo.openGiveaways > 0 && <li><a href="#giveaways">{todo.openGiveaways} giveaway(s) running</a></li>}
        </ul>
      </section>

      <section className="panel stack" id="pending">
        <h2 style={{ margin: 0 }}>Pending deliveries</h2>
        <p className="muted" style={{ margin: 0 }}>
          Paid orders not yet delivered. <b>Pre-orders</b> wait for you to release them. <b>Supplier orders</b> are checked
          automatically every 30 minutes; use Check now to ask immediately. Refund returns the money to the buyer&apos;s balance.
        </p>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr><th align="left">Waiting since</th><th align="left">Product</th><th align="left">State</th><th align="right">Price</th><th /></tr>
            </thead>
            <tbody>
              {pending.map((o) => (
                <tr key={o.id} style={{ borderTop: "1px solid var(--line, #2a2a2a)" }}>
                  <td>{new Date(o.created_at).toISOString().slice(0, 16).replace("T", " ")} UTC</td>
                  <td><code>{o.sku}</code> {o.title_en}</td>
                  <td>{o.status === "held" ? "Pre-order (not released)" : "Supplier order in progress"}</td>
                  <td align="right">{formatUsd(o.price_cents)}</td>
                  <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                    {o.status === "held" && (
                      <form action={pendingOrderAction} style={{ display: "inline" }}>
                        <input type="hidden" name="order_id" value={o.id} /><input type="hidden" name="op" value="release" />
                        <button type="submit" className="btn ghost">Release</button>
                      </form>
                    )}
                    {o.status === "supplier_pending" && (
                      <form action={pendingOrderAction} style={{ display: "inline" }}>
                        <input type="hidden" name="order_id" value={o.id} /><input type="hidden" name="op" value="check" />
                        <button type="submit" className="btn ghost">Check now</button>
                      </form>
                    )}
                    <form action={pendingOrderAction} style={{ display: "inline", marginLeft: 8 }}>
                      <input type="hidden" name="order_id" value={o.id} /><input type="hidden" name="op" value="refund" />
                      <button type="submit" className="btn ghost">Refund</button>
                    </form>
                  </td>
                </tr>
              ))}
              {pending.length === 0 && <tr><td colSpan={5} className="muted">Nothing waiting. Every paid order has been delivered.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Products</h2>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr><th align="left">SKU</th><th align="left">Title</th><th align="left">Kind</th><th align="right">Price</th><th align="right">Stock</th><th align="left">Status</th><th /></tr>
            </thead>
            <tbody>
              {products.map((p) => (
                <tr key={p.id} style={{ borderTop: "1px solid var(--line, #2a2a2a)" }}>
                  <td><code>{p.sku}</code></td>
                  <td>{p.title_en}</td>
                  <td>{p.kind}</td>
                  <td align="right">{formatUsd(p.price_cents)}</td>
                  <td align="right">{p.available === null ? "∞" : p.available}</td>
                  <td>{p.active ? "Visible" : "Hidden"}</td>
                  <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                    <a href={`/admin?edit=${encodeURIComponent(p.sku)}`}>Edit</a>
                    {p.preorder && (
                      <form action={releasePreordersAction} style={{ display: "inline", marginLeft: 12 }}>
                        <input type="hidden" name="sku" value={p.sku} />
                        <button type="submit" className="btn ghost">Release pre-orders</button>
                      </form>
                    )}
                    <form action={toggleProductAction} style={{ display: "inline", marginLeft: 12 }}>
                      <input type="hidden" name="sku" value={p.sku} />
                      <input type="hidden" name="active" value={p.active ? "false" : "true"} />
                      <button type="submit" className="btn ghost">{p.active ? "Hide" : "Show"}</button>
                    </form>
                  </td>
                </tr>
              ))}
              {products.length === 0 && <tr><td colSpan={7} className="muted">No products yet. Add the first one below.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>{editing ? `Edit ${editing.sku}` : "Add a product"}</h2>
        <p className="muted" style={{ margin: 0 }}>
          Keys and files are added separately below. Bundles list their parts as <code>sku*qty</code>, separated by commas. Price is in US dollars.
        </p>
        <form action={saveProductAction} className="stack" style={{ gap: 12 }}>
          <div className="two">
            <label>SKU (unique, used in links)<input name="sku" required defaultValue={v(editing?.sku)} readOnly={!!editing} pattern="[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}" /></label>
            <label>Kind
              <select name="kind" defaultValue={editing?.kind ?? "key"}>
                <option value="key">Key (license codes)</option>
                <option value="course">Course (chat access)</option>
                <option value="file">File (download)</option>
                <option value="bundle">Bundle (several products)</option>
                <option value="supplied">Supplied (bought from a supplier after payment)</option>
              </select>
            </label>
            <label>Title (English)<input name="title_en" required maxLength={120} defaultValue={v(editing?.title_en)} /></label>
            <label>Title (Spanish, optional)<input name="title_es" maxLength={120} defaultValue={v(editing?.title_es)} /></label>
            <label>Price (USD)<input name="price_usd" required inputMode="decimal" placeholder="19.90" defaultValue={editing ? (editing.price_cents / 100).toFixed(2) : ""} /></label>
            <label>Sort order (lower first)<input name="sort" inputMode="numeric" defaultValue={v(editing?.sort ?? 0)} /></label>
            <label>Description (English)<textarea name="description_en" rows={3} defaultValue={v(editing?.description_en)} /></label>
            <label>Description (Spanish)<textarea name="description_es" rows={3} defaultValue={v(editing?.description_es)} /></label>
            <label>Course chat id (courses only)<input name="course_chat_id" inputMode="numeric" defaultValue={v(editing?.course_chat_id)} /></label>
            <label>Image link (https, optional)<input name="image_url" type="url" defaultValue={v(editing?.image_url)} /></label>
            <label>Bundle items (bundles only)<input name="items" placeholder="win11*1, office*1" /></label>
            <label>Delivery time (English, e.g. Within 1 hour)<input name="delivery_note_en" maxLength={80} defaultValue={v(editing?.delivery_note_en)} /></label>
            <label>Delivery time (Spanish)<input name="delivery_note_es" maxLength={80} defaultValue={v(editing?.delivery_note_es)} /></label>
            <label>Supplier product id (supplied only)<input name="supplier_product_id" inputMode="numeric" defaultValue={v(flags?.supplier_product_id)} /></label>
          </div>
          <div className="chips">
            <label><input type="checkbox" name="active" defaultChecked={editing ? editing.active : true} /> Visible in shop</label>
            <label><input type="checkbox" name="free_sample" defaultChecked={!!flags?.free_sample} /> Free sample (lead magnet)</label>
            <label><input type="checkbox" name="watermark" defaultChecked={!!flags?.watermark} /> Watermark PDFs per buyer</label>
            <label><input type="checkbox" name="preorder" defaultChecked={!!flags?.preorder} /> Pre-order (charge now, deliver when released)</label>
          </div>
          <div><button type="submit" className="btn">{editing ? "Save changes" : "Create product"}</button></div>
        </form>
      </section>

      {container().cfg.DISCORD_BOT_TOKEN && (
        <section className="panel stack" id="discord">
          <h2 style={{ margin: 0 }}>Discord server</h2>
          <p className="muted" style={{ margin: 0 }}>
            One click registers the slash commands and builds the roles, channels and rules in your server. Safe to press again: anything that already exists is skipped.
          </p>
          {sp.detail && <p className="muted" style={{ margin: 0 }}>Discord said: {sp.detail}</p>}
          <form action={setupDiscordAction}><button type="submit" className="btn">Set up Discord</button></form>
          {sp.ok === "discord" && (
            <div className="stack" style={{ gap: 6 }}>
              <p style={{ margin: 0 }}>Created {sp.made} item(s), {sp.had} already existed. Add these four values in Cloudflare (Variables and Secrets), then deploy:</p>
              {([["DISCORD_VIP_ROLE_ID", sp.vip], ["DISCORD_BUYER_ROLE_ID", sp.buyer], ["DISCORD_TOP_BUYER_ROLE_ID", sp.top], ["DISCORD_ANNOUNCE_CHANNEL_ID", sp.announce]] as const).map(([k, val]) => (
                <label key={k}>{k}<input readOnly value={val ?? ""} /></label>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="panel stack" id="giveaways">
        <h2 style={{ margin: 0 }}>Giveaways</h2>
        <p className="muted" style={{ margin: 0 }}>
          Only people who have bought something can enter. Prizes are paid to their in-bot balance automatically when it ends.
          Tick <b>Repeat</b> and a new one starts by itself each time, so you set it once.
        </p>
        <form action={createGiveawayAction} className="stack" style={{ gap: 12 }}>
          <div className="two">
            <label>Title<input name="title" required minLength={3} maxLength={80} defaultValue="Weekly buyer giveaway" /></label>
            <label>Prize per winner (USD)<input name="prize_usd" required inputMode="decimal" defaultValue="10.00" /></label>
            <label>Winners<input name="winners" type="number" min={1} max={20} defaultValue={1} /></label>
            <label>Runs for (days)<input name="days" type="number" min={1} max={90} defaultValue={7} /></label>
          </div>
          <label><input type="checkbox" name="repeat" defaultChecked /> Repeat automatically</label>
          <div><button type="submit" className="btn">Start giveaway</button></div>
        </form>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr><th align="left">Giveaway</th><th align="left">Status</th><th align="right">Entries</th><th align="left">Ends</th><th /></tr></thead>
          <tbody>
            {giveaways.length === 0 && <tr><td colSpan={5} className="muted">No giveaways yet.</td></tr>}
            {giveaways.map((g) => (
              <tr key={g.id} style={{ borderTop: "1px solid var(--line, #2a2a2a)" }}>
                <td>{g.title} · {formatUsd(g.prize_cents)} × {g.winners}{g.repeat_days ? " · repeats" : ""}</td>
                <td>{g.status}</td>
                <td align="right">{g.entries}</td>
                <td>{new Date(g.ends_at).toLocaleDateString("en-US", { timeZone: "America/Bogota" })}</td>
                <td>{g.status === "open" && (
                  <form action={cancelGiveawayAction}><input type="hidden" name="giveaway_id" value={g.id} /><button type="submit" className="btn">Stop</button></form>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel stack" id="requests">
        <h2 style={{ margin: 0 }}>What customers want</h2>
        <p className="muted" style={{ margin: 0 }}>Ranked by votes. Mark one <b>Added</b> after you add the product and everyone who voted gets a message.</p>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr><th align="left">Request</th><th align="right">Votes</th><th /></tr></thead>
          <tbody>
            {requests.length === 0 && <tr><td colSpan={3} className="muted">No open requests.</td></tr>}
            {requests.map((r) => (
              <tr key={r.id} style={{ borderTop: "1px solid var(--line, #2a2a2a)" }}>
                <td>{r.body}</td>
                <td align="right">{r.votes}</td>
                <td>
                  <form action={resolveRequestAction} style={{ display: "flex", gap: 8 }}>
                    <input type="hidden" name="request_id" value={r.id} />
                    <button type="submit" name="op" value="added" className="btn">Added</button>
                    <button type="submit" name="op" value="declined" className="btn">Decline</button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Supplier connection</h2>
        <p className="muted" style={{ margin: 0 }}>Checks the Worker supplier key against the supplier API. Shows pass or fail only.</p>
        <form action={testEklasAction}>
          <button type="submit" className="btn">Test supplier key</button>
        </form>
      </section>

      {sp.ok === "scheduled" && <div className="flash ok" role="status">Post scheduled.</div>}
      {sp.ok === "cancelled" && <div className="flash ok" role="status">Post cancelled.</div>}
      {sp.ok === "refunded" && <div className="flash ok" role="status">Order refunded to balance and key voided.</div>}
      {sp.ok === "campaign" && <div className="flash ok" role="status">Campaign link created.</div>}
      {sp.ok === "calendar" && <div className="flash ok" role="status">Scheduled {sp.n ?? 0} post(s). Skipped {sp.bad ?? 0}{sp.detail ? `: ${sp.detail}` : ""}</div>}
      {sp.ok === "already_refunded" && <div className="flash err" role="alert">That order was already refunded. Nothing changed.</div>}

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Channel posts</h2>
        <p className="muted" style={{ margin: 0 }}>Schedule a post to the free or VIP channel. Send time is Bogotá time. A cancelled post is never sent.</p>
        <form action={scheduleChannelPostAction} className="stack" style={{ gap: 12 }}>
          <label>Channel
            <select name="channel" defaultValue="free"><option value="free">Free channel</option><option value="vip">VIP channel</option></select>
          </label>
          <label>Text (Telegram HTML: b, i, a href)<textarea name="body" rows={5} required maxLength={4096} /></label>
          <label>Image link (https, optional)<input name="image_url" type="url" /></label>
          <label>Send at (Bogotá time)<input name="send_at" type="datetime-local" required /></label>
          <div><button type="submit" className="btn">Schedule post</button></div>
        </form>
        <table>
          <thead><tr><th>Send at (Bogotá)</th><th>Channel</th><th>Status</th><th>Text</th><th /></tr></thead>
          <tbody>
            {posts.length === 0 && <tr><td colSpan={5} className="muted">No posts yet.</td></tr>}
            {posts.map((post) => (
              <tr key={post.id}>
                <td>{new Date(post.send_at).toLocaleString("en-US", { timeZone: "America/Bogota" })}</td>
                <td>{post.channel}</td>
                <td>{post.status}{post.last_error ? ` · ${post.last_error}` : ""}</td>
                <td style={{ maxWidth: 360 }}>{post.body_html.slice(0, 120)}</td>
                <td>
                  {post.status === "scheduled" && (
                    <form action={cancelChannelPostAction}>
                      <input type="hidden" name="post_id" value={post.id} />
                      <button type="submit" className="btn">Cancel</button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Refund a delivered order</h2>
        <p className="muted" style={{ margin: 0 }}>Credits the buyer&apos;s balance with the order price, voids the key so it can&apos;t be used, and tells the buyer. Revoke the key on the supplier side yourself if it came from there. Only runs when you tick the confirm box.</p>
        <form action={refundDeliveredAction} className="stack" style={{ gap: 12 }}>
          <label>Order ID<input name="order_id" required /></label>
          <label>Reason (kept on the order)<input name="reason" required minLength={3} maxLength={200} /></label>
          <label><input type="checkbox" name="confirm" value="yes" required /> I confirm this order should be refunded to balance and its key voided</label>
          <div><button type="submit" className="btn">Refund to balance</button></div>
        </form>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Campaign links (free channel)</h2>
        <p className="muted" style={{ margin: 0 }}>Make one link per place you promote (bio, promoter, ad). Joins through it are counted here. Joins with the main link: {growth.untracked}.</p>
        <form action={createCampaignAction} className="stack" style={{ gap: 12 }}>
          <label>Campaign name (1–32 characters)<input name="name" required maxLength={32} placeholder="instagram-bio" /></label>
          <div><button type="submit" className="btn">Create campaign link</button></div>
        </form>
        <table>
          <thead><tr><th>Campaign</th><th>Joins</th><th>Last join</th><th>Link</th></tr></thead>
          <tbody>
            {growth.campaigns.length === 0 && <tr><td colSpan={4} className="muted">No campaigns yet.</td></tr>}
            {growth.campaigns.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{c.joins}</td>
                <td>{c.last_join ? new Date(c.last_join).toLocaleString("en-US", { timeZone: "America/Bogota" }) : "—"}</td>
                <td style={{ wordBreak: "break-all" }}>{c.invite_link}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Content calendar</h2>
        <p className="muted" style={{ margin: 0 }}>One post per line, up to 50: <code>YYYY-MM-DD HH:mm | free or vip | text</code>. Times are Bogotá time. Each line is checked on its own; skipped lines are listed after you save.</p>
        <form action={scheduleCalendarAction} className="stack" style={{ gap: 12 }}>
          <label>Posts<textarea name="calendar" rows={8} required placeholder={"2026-12-08 10:00 | free | <b>Tip:</b> how to pick a key\n2026-12-09 18:00 | vip | Early access tomorrow"} /></label>
          <div><button type="submit" className="btn">Schedule posts</button></div>
        </form>
      </section>

      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Load keys</h2>
        <p className="muted" style={{ margin: 0 }}>One key per line. Duplicates and keys already in the database are skipped. Keys are encrypted before they are stored.</p>
        <form action={addKeysAction} className="stack" style={{ gap: 12 }}>
          <label>Product SKU<input name="sku" required /></label>
          <label>Keys<textarea name="keys" rows={6} required placeholder={"XXXXX-XXXXX-XXXXX\nYYYYY-YYYYY-YYYYY"} /></label>
          <div><button type="submit" className="btn">Load keys</button></div>
        </form>
      </section>
    </main>
  );
}
