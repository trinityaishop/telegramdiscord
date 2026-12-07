import type { JobHandler } from "./common";
import { growthHandlers } from "./growth";
import { coreHandlers } from "./handlers";
import { supplierHandlers } from "./supplier";

// The single map from job kind → handler. A duplicate kind is a bug, so fail fast at import.
const modules: Record<string, JobHandler>[] = [coreHandlers, growthHandlers, supplierHandlers];
const seen = new Set<string>();
for (const m of modules) {
  for (const kind of Object.keys(m)) {
    if (seen.has(kind)) throw new Error(`duplicate job handler: ${kind}`);
    seen.add(kind);
  }
}

export const handlers: Record<string, JobHandler> = Object.assign({}, ...modules);
