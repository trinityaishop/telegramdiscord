"use client";

import { useState, useTransition } from "react";
import { revealKeyAction } from "../app/actions";

// Keys are fetched on demand, never embedded in the page HTML, so they don't
// sit in browser caches or screenshots of the orders list.
export function RevealKey({ orderId, label }: { orderId: string; label: string }) {
  const [key, setKey] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [pending, start] = useTransition();
  const [copied, setCopied] = useState(false);

  if (missing) return <p className="muted" style={{ fontSize: 13 }}>⚠️ Contact support · Contacta a soporte</p>;
  if (key) {
    return (
      <button
        type="button"
        className="keybox"
        style={{ cursor: "copy", textAlign: "left", width: "100%", color: "inherit" }}
        onClick={() => navigator.clipboard?.writeText(key).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}
      >
        {copied ? "✓ Copied" : key}
      </button>
    );
  }
  return (
    <button type="button" className="btn ghost" disabled={pending} onClick={() => start(async () => {
      const k = await revealKeyAction(orderId);
      if (k) setKey(k); else setMissing(true);
    })}>
      {pending ? "…" : label}
    </button>
  );
}
