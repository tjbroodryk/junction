import { sweepOnce } from '../boot/entrypoints/sweep.entrypoint.js';
import { print } from './render.js';

/** `junction sweep`: the `sweep` entrypoint, from the CLI. */
export async function sweep(): Promise<void> {
  print(JSON.stringify(await sweepOnce()));
}
