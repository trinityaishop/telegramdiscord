// Single entry point for the job map. Routing by buyer platform lives in dispatch.ts;
// this module keeps the import path the worker already uses.
export { handlers } from "./dispatch";
