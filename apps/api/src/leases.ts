import { type Env, positive, readEnv } from './env.js';

/**
 * Every lease: how long a claim may go unrenewed before another pod, or
 * the sweeper, may take it. Together because they are tuned together.
 * With `JUNCTION_LIVENESS=lease` (Lambda) they are also how a dead pod is
 * noticed, so shorter is faster recovery for more writes.
 */
export interface Leases {
  /** `JUNCTION_RUN_LEASE_MS`: a run, held by the pod advancing it. */
  runMs: number;
  /** `JUNCTION_FRAME_LEASE_MS`: a step. */
  frameMs: number;
  /** `JUNCTION_TOOL_LEASE_MS`: a tool call handed to a worker on a push transport, before it goes out again. */
  toolMs: number;
  /**
   * `JUNCTION_RESERVATION_LEASE_MS`: a rate-limit reservation, before it is
   * refunded. Err long: expiring one whose call is genuinely running
   * double-counts the take, which is the failure a reservation exists to prevent.
   */
  reservationMs: number;
}

export const DEFAULT_LEASES: Leases = { runMs: 60_000, frameMs: 90_000, toolMs: 5 * 60_000, reservationMs: 10 * 60_000 };

const shape = {
  JUNCTION_RUN_LEASE_MS: positive(DEFAULT_LEASES.runMs),
  JUNCTION_FRAME_LEASE_MS: positive(DEFAULT_LEASES.frameMs),
  JUNCTION_TOOL_LEASE_MS: positive(DEFAULT_LEASES.toolMs),
  JUNCTION_RESERVATION_LEASE_MS: positive(DEFAULT_LEASES.reservationMs),
};

export function leasesFromEnv(env: Env = process.env): Leases {
  const read = readEnv(shape, env);
  return {
    runMs: read.JUNCTION_RUN_LEASE_MS,
    frameMs: read.JUNCTION_FRAME_LEASE_MS,
    toolMs: read.JUNCTION_TOOL_LEASE_MS,
    reservationMs: read.JUNCTION_RESERVATION_LEASE_MS,
  };
}
