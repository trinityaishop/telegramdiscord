import type { JobHandler } from "./common";
import { growthHandlers } from "./growth";
import { coreHandlers } from "./handlers";

// The single map from job kind → handler. A duplicate kind is a bug, so fail fast at import.
const overlap = Object.keys(coreHandlers).filter((k) => k in growthHandlers);
if (overlap.length) throw new Error(`duplicate job handlers: ${overlap.join(", ")}`);

export const handlers: Record<string, JobHandler> = { ...coreHandlers, ...growthHandlers };
