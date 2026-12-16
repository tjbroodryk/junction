// The push scheduler's timer on Lambda (JUNCTION_LAMBDA_TIMER_FUNCTION).
//
// A durable function: it waits out a wake's delay with no compute running,
// then invokes the advance function with the wake, asynchronously, as any
// immediate wake is sent. Lambda refuses a second execution of one name, and
// the sender names each execution after the wake's dedupe key, so a wake
// scheduled twice waits once.
//
// Node rather than the API image: it is ten lines, and a wait in a function
// this small is what keeps a long delay cheap. Deploy with durable execution
// enabled, its execution timeout above the longest delay (a run's timer can be
// days), and permission to invoke the advance function.
//
// Event: { delaySeconds, wake }   Env: JUNCTION_PUSH_TARGET, the advance function, as the API has it

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';

const lambda = new LambdaClient({});
const advance = process.env.JUNCTION_PUSH_TARGET;

export const handler = withDurableExecution(async (event, context) => {
  if (event.delaySeconds > 0) await context.wait({ seconds: event.delaySeconds });
  // A step, so a replay after the invoke does not invoke again.
  await context.step('wake', async () => {
    await lambda.send(new InvokeCommand({ FunctionName: advance, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(event.wake)) }));
  });
});
