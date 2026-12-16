/**
 * Every table in this service's database, in one barrel.
 *
 * Drizzle needs one object holding the whole schema to build its relational
 * query API, and `test/integration/schema-drift.test.ts` compares this with
 * what the migrations make, so a table that is not re-exported here is one
 * the test says the migrations have and the code does not.
 *
 * The declarations themselves live with the context that owns them. A barrel
 * that *defined* the tables would put the tool call ledger and the token
 * bucket in the same file, and the comment explaining why `tool_call` has a
 * surrogate key belongs next to `tool_call`.
 */
export * from '../tenancy/infrastructure/postgres/schema.js';
export * from '../credentials/infrastructure/postgres/schema.js';
export * from '../models/infrastructure/postgres/schema.js';
export * from '../limits/infrastructure/postgres/schema.js';
export * from '../conversations/infrastructure/postgres/schema.js';
export * from '../tools/infrastructure/postgres/schema.js';
export * from '../usage/infrastructure/postgres/schema.js';
export * from '../deployment/infrastructure/postgres/schema.js';
export * from '../harness/infrastructure/postgres/schema.js';
export * from '../event-bus/infrastructure/postgres/schema.js';
export * from '../plugins/infrastructure/postgres/schema.js';
