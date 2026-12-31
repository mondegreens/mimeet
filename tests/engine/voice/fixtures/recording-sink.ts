import { field, textOf } from './wait.ts';

export type SinkCall = { method: string; args: unknown[]; arg: unknown; order: number };
export type FinalCall = { lane: unknown; final: unknown; cursor: unknown; excluded: unknown };

function primary(args: unknown[]): unknown {
  const object = args.find((candidate) => candidate !== null && typeof candidate === 'object');
  return object === undefined ? args[0] : object;
}

export class RecordingSink {
  readonly calls: SinkCall[] = [];
  readonly timeline: string[];
  private audible: (arg: unknown) => boolean = () => false;
  private counter = 0;

  constructor(timeline: string[] = []) {
    this.timeline = timeline;
  }

  setAudible(decide: (arg: unknown) => boolean): void {
    this.audible = decide;
  }

  private record(method: string, args: unknown[]): void {
    const arg = primary(args);
    this.calls.push({ method, args, arg, order: this.counter++ });
    this.timeline.push(`sink:${method}:${String(field(arg, 'source_event_id') ?? field(arg, 'final') ?? '')}`);
  }

  final(...args: unknown[]): void { this.record('final', args); }
  withheld(...args: unknown[]): void { this.record('withheld', args); }
  metadata(...args: unknown[]): void { this.record('metadata', args); }
  timingUnknown(...args: unknown[]): void { this.record('timingUnknown', args); }
  partial(...args: unknown[]): void { this.record('partial', args); }
  clause(...args: unknown[]): void { this.record('clause', args); }
  phraseEmpty(...args: unknown[]): void { this.record('phraseEmpty', args); }
  status(...args: unknown[]): void { this.record('status', args); }
  fault(...args: unknown[]): void { this.record('fault', args); }
  recovered(...args: unknown[]): void { this.record('recovered', args); }
  health(...args: unknown[]): void { this.record('health', args); }

  isAudible(...args: unknown[]): boolean {
    this.calls.push({ method: 'isAudible', args, arg: primary(args), order: this.counter++ });
    return this.audible(primary(args));
  }

  of(method: string): unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.arg);
  }

  finals(): unknown[] {
    return this.of('final');
  }

  finalCalls(): FinalCall[] {
    return this.calls.filter((call) => call.method === 'final').map((call) => ({ lane: call.args[0], final: call.args[1], cursor: call.args[2], excluded: call.args[3] }));
  }

  finalTexts(): string[] {
    return this.finals().map((final) => textOf(final));
  }

  /** The reason of each fault, of one lane when given: `fault(lane, reason, interval?)`. */
  faultReasons(lane?: string): string[] {
    return this.calls.filter((call) => call.method === 'fault' && (lane === undefined || call.args[0] === lane)).map((call) => String(call.args[1]));
  }

  statusReasons(): string[] {
    return this.of('status').map((arg) => String(field(arg, 'reason') ?? field(arg, 'state') ?? arg));
  }

  healthReasons(): string[] {
    return this.of('health').map((arg) => String(field(arg, 'reason') ?? arg));
  }

  healthOf(reason: string): unknown[] {
    return this.of('health').filter((arg) => field(arg, 'reason') === reason);
  }
}
