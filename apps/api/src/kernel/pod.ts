/**
 * This pod's id: one running API instance. Leases name it as their holder,
 * liveness registers it, run watchers and the event bus address it. One per
 * boot, from `CoreModule`, so all of them agree on who this is.
 */
export const POD_ID = Symbol('PodId');

export function newPodId(): string {
  return `pod_${crypto.randomUUID().slice(0, 8)}`;
}
