/**
 * CloudWatch metrics in embedded metric format (EMF): JSON lines on stdout that CloudWatch
 * turns into metrics, with no API calls. Counts are summed in memory and flushed once a
 * minute, so a busy service writes a few lines a minute instead of one per message.
 * Keep dimensions to account, channel and code: every distinct combination is a metric.
 */
export type Dimensions = Record<string, string>;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface Entry {
  name: string;
  unit: 'Count' | 'Milliseconds' | 'Seconds' | 'None';
  dims: Dimensions;
  values: number[];
  sum: number;
}

export class Metrics {
  private entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly namespace = 'SftpCampaign',
    private readonly base: Dimensions = {},
    private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  ) {}

  /** Adds to a counter. */
  count(name: string, value = 1, dims: Dimensions = {}): void {
    this.add(name, 'Count', value, dims, false);
  }

  /** Records a measurement; percentiles are computed by CloudWatch from the values. */
  timing(name: string, ms: number, dims: Dimensions = {}): void {
    this.add(name, 'Milliseconds', ms, dims, true);
  }

  gauge(name: string, value: number, dims: Dimensions = {}): void {
    this.add(name, 'None', value, dims, true);
  }

  private add(name: string, unit: Entry['unit'], value: number, dims: Dimensions, keepValues: boolean): void {
    const all = { ...this.base, ...dims };
    const key = `${name}|${Object.entries(all)
      .sort()
      .map(([k, v]) => `${k}=${v}`)
      .join(',')}`;
    let e = this.entries.get(key);
    if (!e) {
      e = { name, unit, dims: all, values: [], sum: 0 };
      this.entries.set(key, e);
    }
    e.sum += value;
    if (keepValues) e.values.push(value);
  }

  flush(): void {
    const now = Date.now();
    for (const e of this.entries.values()) {
      const meta = {
        Timestamp: now,
        CloudWatchMetrics: [
          {
            Namespace: this.namespace,
            Dimensions: [Object.keys(e.dims)],
            Metrics: [{ Name: e.name, Unit: e.unit }],
          },
        ],
      };
      // Counters are one summed value; measurements are arrays (EMF allows up to 100 per line).
      const batches = e.values.length ? chunk(e.values, 100) : [e.sum];
      for (const value of batches) this.write(JSON.stringify({ _aws: meta, ...e.dims, [e.name]: value }));
    }
    this.entries.clear();
  }

  start(intervalMs = 60_000): void {
    this.timer ??= setInterval(() => this.flush(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.flush();
  }
}
