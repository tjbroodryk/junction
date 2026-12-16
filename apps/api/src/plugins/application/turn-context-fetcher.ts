import type { ContextPlugin, TurnContext, TurnContextRequest } from '@junction/shared/v1';
import { ErrorKinds, HarnessError } from '../../harness/domain/errors.js';

/** Asks a context plugin's endpoint what a turn is sent. The harness's only view of the callback. */
export interface TurnContextFetcher {
  fetch(plugin: ContextPlugin & { name: string }, request: TurnContextRequest, signal?: AbortSignal): Promise<TurnContext>;
}

export const TURN_CONTEXT_FETCHER = Symbol('TurnContextFetcher');

/** For a world with no callback endpoint (the memory world, `junction sim`): a run naming a context plugin fails its turn. */
export class NoTurnContextFetcher implements TurnContextFetcher {
  async fetch(plugin: ContextPlugin & { name: string }): Promise<TurnContext> {
    throw HarnessError.terminal(ErrorKinds.ContextInvalid, `The run names the context plugin "${plugin.name}", but this install has no callback client for it.`);
  }
}
