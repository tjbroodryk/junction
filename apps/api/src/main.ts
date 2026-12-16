import 'reflect-metadata';
import { bootEntrypoints, selectEntrypoints } from './boot/boot.js';

/**
 * The server, as whichever entrypoints it is asked for (`src/boot`):
 *
 *   bun dist/main.js                       migrate, then serve the API (the default)
 *   bun dist/main.js --migrate             migrations only, then exit: a release job
 *   bun dist/main.js --http --dispatcher   the API and the wake dispatcher in one pod
 *   bun dist/main.js --internal            internal routes only: pushed work
 *
 * or `JUNCTION_ENTRYPOINTS=internal,dispatcher` when there are no flags.
 */
bootEntrypoints(selectEntrypoints(process.argv.slice(2)))
  .then((app) => {
    // Only jobs, and they are done.
    if (!app) process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
