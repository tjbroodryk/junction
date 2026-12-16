import { TENANT_HEADER } from '@junction/shared/v1';

/** The service key the app tests boot with, as `JUNCTION_API_KEY`. */
export const SERVICE_KEY = 'ck_live_test.0000000000000000000000000000000000000000000000000000000000000000';

/** The headers of a request for `tenant`, or across the install without one. */
export function serviceHeaders(tenant?: string, key = SERVICE_KEY): Record<string, string> {
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(tenant ? { [TENANT_HEADER]: tenant } : {}) };
}
