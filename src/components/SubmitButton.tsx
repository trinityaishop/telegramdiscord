"use client";

import { useFormStatus } from "react-dom";

// Disables itself while the action runs: blocks double-submits at the UI
// layer (the idempotency key blocks them at the database layer).
export function SubmitButton({ children, className = "btn", disabled }: { children: React.ReactNode; className?: string; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={disabled || pending} aria-busy={pending}>
      {pending ? "…" : children}
    </button>
  );
}
