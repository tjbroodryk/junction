interface Waiting<In, Out> {
  input: In;
  resolve: (out: Out) => void;
  reject: (error: unknown) => void;
}

/**
 * Writes of one kind made in the same turn of the event loop, sent together
 * per group.
 *
 * Held until `setImmediate`, which runs once every continuation already
 * queued has: side-by-side steps resuming off the same resolution all reach their
 * write before the batch goes. `send` answers one result per input, in order.
 * A batch that fails is sent again one input at a time, so a bad write fails
 * its own caller and nobody else's.
 */
export class Coalescer<In, Out> {
  private pending = new Map<string, Waiting<In, Out>[]>();
  private scheduled = false;

  constructor(private readonly send: (inputs: In[]) => Promise<Out[]>) {}

  add(group: string, input: In): Promise<Out> {
    return new Promise<Out>((resolve, reject) => {
      const waiting = this.pending.get(group);
      if (waiting) waiting.push({ input, resolve, reject });
      else this.pending.set(group, [{ input, resolve, reject }]);
      if (this.scheduled) return;
      this.scheduled = true;
      setImmediate(() => this.flush());
    });
  }

  private flush(): void {
    const groups = [...this.pending.values()];
    this.pending = new Map();
    this.scheduled = false;
    for (const waiting of groups) void this.sendAll(waiting);
  }

  private async sendAll(waiting: Waiting<In, Out>[]): Promise<void> {
    try {
      const outs = await this.send(waiting.map((item) => item.input));
      waiting.forEach((item, index) => item.resolve(outs[index] as Out));
    } catch (error) {
      if (waiting.length === 1) return waiting[0]!.reject(error);
      for (const item of waiting) {
        this.send([item.input]).then(([out]) => item.resolve(out as Out), item.reject);
      }
    }
  }
}
