/**
 * The most calls one tRPC request carries. The browser's batch link splits a larger batch
 * (`providers.tsx`) and the server refuses one (`/api/trpc`), so they must agree.
 */
export const MAX_BATCH_SIZE = 20;
