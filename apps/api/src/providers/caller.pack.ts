import type { CallSettings, ProviderPack } from './provider-pack.js';

/**
 * The caller's own model, called by the caller.
 *
 * Nothing here reaches a network: a turn on this provider opens a
 * `model_call` interrupt (`CallerModelCaller`) and the caller streams the
 * answer back. The pack exists because every provider has one; `create` is
 * what a path that skipped the interrupt would hit, and it says so.
 */
export const callerPack: ProviderPack = {
  kind: 'caller',

  create(_credential, model) {
    throw new Error(`${model.id} is on the caller provider: junction does not call it, the caller does through a model_call interrupt.`);
  },

  callSettings(base): CallSettings {
    return { ...base };
  },

  async verify() {
    // No key is kept for it, so there is nothing to prove.
  },
};
