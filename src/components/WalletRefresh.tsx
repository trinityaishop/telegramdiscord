"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function WalletRefresh({ pending }: { pending: boolean }) {
  const router = useRouter();

  useEffect(() => {
    if (!pending) return;
    const stopAt = Date.now() + 15 * 60_000;
    const refresh = () => {
      if (Date.now() < stopAt && document.visibilityState === "visible") router.refresh();
    };
    const timer = window.setInterval(refresh, 4_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [pending, router]);

  return null;
}
