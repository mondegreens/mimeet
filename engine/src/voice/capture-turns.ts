// The order in which the worker handles capture's messages. Each lane's messages run one after another; the two lanes never wait for
// each other, so a receipt of one side that waits for the disk does not hold the other side's speech. A hello rebuilds both lanes and
// runs alone. What stops the call's work waits for a hello only, and an answer the worker is waiting for waits for nothing.
import type { CaptureToWorker, VoiceLane } from './interfaces.ts';

export type Turn = VoiceLane | 'alone' | 'after_hello' | 'now';

export function turnOf(m: CaptureToWorker): Turn {
  switch (m.type) {
    case 'cancel_status_reply': case 'source_pin_result': return 'now';
    case 'capture_hello': case 'shutdown': return 'alone';
    case 'lane_prepare': case 'lane_abort': case 'lane_stop': case 'device_route': case 'replay_request': return m.lane;
    case 'lane_commit': return m.cut.lane;
    case 'progress': case 'receipt': return m.receipt.lane;
    case 'capture_fault':
      if (m.scope === 'speak' || m.scope === 'source_mic') return 'speak';
      if (m.scope === 'listen' || m.scope === 'source_remote') return 'listen';
      return 'after_hello';
    case 'views_changed': case 'command_interval': case 'privacy_stop': case 'call_end': case 'heartbeat': return 'after_hello';
  }
}

export class CaptureTurns {
  private hello: Promise<void> = Promise.resolve();
  private readonly lanes: Record<VoiceLane, Promise<void>> = { speak: Promise.resolve(), listen: Promise.resolve() };
  private readonly failed: (error: unknown) => void;
  constructor(failed: (error: unknown) => void) { this.failed = failed; }

  run(turn: Turn, task: () => Promise<void>): void {
    const safely = () => task().catch(this.failed);
    if (turn === 'now') { void safely(); return; }
    if (turn === 'alone') {
      const all = Promise.all([this.hello, this.lanes.speak, this.lanes.listen]).then(safely);
      this.hello = this.lanes.speak = this.lanes.listen = all;
      return;
    }
    if (turn === 'after_hello') { void this.hello.then(safely); return; }
    this.lanes[turn] = this.lanes[turn].then(safely);
  }
}
