/** The broker's management API, for what AMQP itself cannot do: list and delete queues, close someone else's connection. */
const MANAGEMENT = process.env.TEST_RABBITMQ_MANAGEMENT_URL ?? 'http://guest:guest@localhost:15673';

function management() {
  const base = new globalThis.URL(MANAGEMENT);
  const auth = `Basic ${btoa(`${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`)}`;
  const origin = `${base.protocol}//${base.host}`;
  return {
    get: async <T>(path: string) => (await fetch(`${origin}${path}`, { headers: { authorization: auth } })).json() as Promise<T>,
    drop: (path: string) => fetch(`${origin}${path}`, { method: 'DELETE', headers: { authorization: auth } }),
  };
}

/** Durable queues outlive the test; the management API is the only way to list them. */
export async function deleteEverythingUnder(prefix: string): Promise<void> {
  const { get, drop } = management();
  try {
    for (const queue of await get<{ name: string }[]>('/api/queues/%2F')) {
      if (queue.name.startsWith(`${prefix}.`)) await drop(`/api/queues/%2F/${encodeURIComponent(queue.name)}`);
    }
    for (const exchange of await get<{ name: string }[]>('/api/exchanges/%2F')) {
      if (exchange.name.startsWith(`${prefix}.`)) await drop(`/api/exchanges/%2F/${encodeURIComponent(exchange.name)}`);
    }
  } catch {
    // Leftovers in a dev broker are untidy, not wrong.
  }
}

/** Closes a client connection from the broker's side, as a crash or a lost host would end it. */
export async function closeConnection(connectionName: string): Promise<void> {
  const { get, drop } = management();
  // The management API lists a new connection a moment after it opens.
  for (let i = 0; i < 50; i += 1) {
    const connections = await get<{ name: string; client_properties?: { connection_name?: string } }[]>('/api/connections');
    const found = connections.find((connection) => connection.client_properties?.connection_name === connectionName);
    if (found) {
      await drop(`/api/connections/${encodeURIComponent(found.name)}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`no connection named ${connectionName}`);
}

/** Messages sitting in a queue, ready or unacked. */
export async function queueDepth(queue: string): Promise<number> {
  const { get } = management();
  const found = await get<{ messages?: number }>(`/api/queues/%2F/${encodeURIComponent(queue)}`);
  return found.messages ?? 0;
}
