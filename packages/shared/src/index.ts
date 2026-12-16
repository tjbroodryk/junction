/**
 * The contract both sides import.
 *
 * `./v1` is the whole of it today. The subpath exists because the major
 * surface is expected to outlive this one: a `/v2` would be a second file
 * beside it, and a caller that pins `@junction/shared/v1` keeps compiling.
 *
 * Note what versioning this is *not*. The fine-grained contract — a field
 * added, a field renamed — is negotiated per request by the `Junction-Version`
 * header and handled by `@junction/versioning`, so this file describes the
 * newest shape and only ever the newest shape.
 */
export * from './v1.js';
