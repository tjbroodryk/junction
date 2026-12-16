import 'reflect-metadata';
import { fail, parseArgs } from './args.js';
import { checkConfig } from './deployment.js';
import { cancel, emit, group, list, replay, resolve, show, start, stream, watch } from './live.js';
import { migrate } from './migrate.js';
import { sweep } from './sweep.js';
import { bold, dim, print } from './render.js';
import { sim } from './sim.js';

const HELP = `
${bold('junction')} — drive the harness from a terminal

${bold('offline (no database, no network; the synthetic provider stands in for the model)')}
  junction sim agent [--name cli-agent] [--prompt …] [--tools read_file,search] [--tool-calls read_file]
                     [--agents researcher] [--manual] [--fail-first 503] [--output-schema …]
                     [--interactive] [--transcript]
  junction sim tool|workflow …         same flags; workflow takes --workflow file.json

${bold('deployment config')}
  junction config check [source] [--no-secrets]   validate without applying

${bold('operations (DATABASE_URL and the service environment)')}
  junction migrate [--database-url …]   migrations only, then exit; a release step
  junction sweep                        one sweep and one pass over due wakes; for a cron

${bold('live (JUNCTION_URL, JUNCTION_API_KEY, JUNCTION_TENANT: default cli)')}
  junction run agent|tool|workflow …    same flags as sim, plus --group-key, --detach
  junction watch <runId> [--interactive | --tool-output '{…}' | --deny | --no-resolve]
  junction show <runId>                 definition, frames, children, open interrupts
  junction runs [--status waiting,running] [--process name] [--kind agent]
  junction stream <runId>               the model's text as it arrives (SSE)
  junction resolve <interruptId> [--output '{…}' | --approve | --deny | --json '{…}']
  junction cancel <runId> [--reason …]
  junction replay <runId> --from <seq>
  junction group <groupKey> [--close]
  junction emit <event> [--payload '{…}']

${bold('resolving')}
  --tool-output '{"ok":true}'  what every tool call is told    --deny   refuse every approval
  --input '{"decision":"yes"}'  what a human_input node hears   --interactive  ask me instead

${dim('A synthetic model is scripted through its settings; --tool-calls read_file means "call it on turn 1, answer on turn 2".')}
`;

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [command, arg] = positionals;
  const parsed = { positionals, flags };

  switch (command) {
    case 'sim':
      return sim(arg ?? 'agent', parsed);
    case 'config':
      if (arg !== 'check') fail('config takes `check`: junction config check [source] [--no-secrets]');
      return checkConfig(positionals[2], parsed);
    case 'run':
      return start(arg ?? 'agent', parsed);
    case 'watch':
      return watch(arg ?? fail('watch needs a run id'), parsed);
    case 'show':
      return show(arg ?? fail('show needs a run id'));
    case 'runs':
      return list(parsed);
    case 'stream':
      return stream(arg ?? fail('stream needs a run id'), parsed);
    case 'resolve':
      return resolve(arg ?? fail('resolve needs an interrupt id'), parsed);
    case 'cancel':
      return cancel(arg ?? fail('cancel needs a run id'), parsed);
    case 'replay':
      return replay(arg ?? fail('replay needs a run id'), parsed);
    case 'group':
      return group(arg ?? fail('group needs a run key'), parsed);
    case 'emit':
      return emit(arg ?? fail('emit needs an event name'), parsed);
    case 'migrate':
      return migrate(parsed);
    case 'sweep':
      return sweep();
    case undefined:
    case 'help':
    case '--help':
      print(HELP);
      return;
    default:
      fail(`Unknown command "${command}".\n${HELP}`);
  }
}

void main().catch((error: unknown) => fail(error instanceof Error ? (error.stack ?? error.message) : String(error)));
