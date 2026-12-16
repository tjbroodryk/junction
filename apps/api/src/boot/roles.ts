/**
 * What the pod's one app does, as the union of the requested
 * entrypoints' roles (`EntrypointOptions.roles`). Each role is named after
 * the entrypoint that turns it on.
 */
export interface AppRoles {
  /** The whole API. Without it only `/v1/health` and `/v1/internal/*` answer. */
  http: boolean;
  /** The always-on wake dispatcher, with the push scheduler. */
  dispatcher: boolean;
}

/** An app built without entrypoints (a test) serves the API and dispatches nothing. */
export const DEFAULT_ROLES: AppRoles = { http: true, dispatcher: false };

export const APP_ROLES = Symbol('AppRoles');
