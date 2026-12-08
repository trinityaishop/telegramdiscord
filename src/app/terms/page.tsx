import { TERMS } from "../../lib/terms";

// Public: buyers and Telegram reviewers must be able to read this without signing in.
export const metadata = { title: "Terms & refund policy" };

export default function TermsPage() {
  return (
    <main className="wrap stack" style={{ padding: "32px 0", gap: 28, maxWidth: 760 }}>
      {(["en", "es"] as const).map((lang) => (
        <article key={lang} className="stack" style={{ gap: 12 }} lang={lang}>
          <h1 style={{ margin: 0 }}>{TERMS[lang].heading}</h1>
          <p className="muted" style={{ margin: 0 }}>{TERMS[lang].updated}</p>
          {TERMS[lang].sections.map((s) => (
            <section key={s.title}>
              <h2 style={{ margin: "8px 0 4px", fontSize: "1.05rem" }}>{s.title}</h2>
              <p style={{ margin: 0 }}>{s.body}</p>
            </section>
          ))}
        </article>
      ))}
    </main>
  );
}
