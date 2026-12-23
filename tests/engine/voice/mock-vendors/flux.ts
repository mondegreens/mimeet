import { MockServer, sendJson, type Admission, type UpgradeRequest, type WsPeer } from './ws-host.ts';
import { waitFor, waitForValue } from '../fixtures/wait.ts';

export type FluxMockOptions = { apiKey?: string; inactivityMs?: number; holdForcedEnd?: boolean; closeUpdate?: string };

export const FLUX_MODELS = ['flux-general-en', 'flux-general-multi'];
export const FLUX_RATES = [8000, 16000, 24000, 44100, 48000];
export const FLUX_QUERY_PARAMS = ['model', 'encoding', 'sample_rate', 'eot_threshold', 'eot_timeout_ms', 'eager_eot_threshold'];
export const DEFAULT_FLUX_INACTIVITY_MS = 60000;

export function validateFluxQuery(query: URLSearchParams): string | null {
  for (const name of new Set(query.keys())) if (!FLUX_QUERY_PARAMS.includes(name)) return `unsupported parameter ${name}`;
  if (!FLUX_MODELS.includes(query.get('model') ?? '')) return 'unknown model';
  if (query.get('encoding') !== 'linear16') return 'unsupported encoding';
  if (!FLUX_RATES.includes(Number(query.get('sample_rate')))) return 'unsupported sample_rate';
  const threshold = query.has('eot_threshold') ? Number(query.get('eot_threshold')) : 0.7;
  if (!(threshold >= 0.5 && threshold <= 1)) return 'eot_threshold out of range';
  if (query.has('eot_timeout_ms')) {
    const timeout = Number(query.get('eot_timeout_ms'));
    if (!(timeout >= 500 && timeout <= 60000)) return 'eot_timeout_ms out of range';
  }
  if (query.has('eager_eot_threshold')) {
    const eager = Number(query.get('eager_eot_threshold'));
    if (!(eager >= 0.3 && eager <= 0.9)) return 'eager_eot_threshold out of range';
    if (eager > threshold) return 'eager_eot_threshold above eot_threshold';
  }
  return null;
}

export class FluxSession {
  readonly peer: WsPeer;
  readonly query: URLSearchParams;
  readonly audio: Buffer[] = [];
  readonly controls: string[] = [];
  pings = 0;
  closedCode: number | null = null;
  inactivityClosed = false;
  turnOpen = false;
  private turnIndex = 0;
  private lastTranscript = '';

  constructor(peer: WsPeer, query: URLSearchParams) {
    this.peer = peer;
    this.query = query;
  }

  get rate(): number {
    return Number(this.query.get('sample_rate'));
  }

  get eagerEnabled(): boolean {
    return this.query.has('eager_eot_threshold');
  }

  get wireBytes(): Buffer {
    return Buffer.concat(this.audio);
  }

  startTurn(): void {
    this.turnOpen = true;
    sendJson(this.peer, { type: 'TurnInfo', event: 'StartOfTurn', turn_index: this.turnIndex, transcript: '', words: [], end_of_turn_confidence: 0.1 });
  }

  update(transcript: string): void {
    if (!this.turnOpen) this.startTurn();
    this.lastTranscript = transcript;
    sendJson(this.peer, { type: 'TurnInfo', event: 'Update', turn_index: this.turnIndex, transcript, words: [], end_of_turn_confidence: 0.3 });
  }

  endTurn(transcript: string, trigger: 'model' | 'timeout' | 'manual' = 'model'): void {
    if (!this.turnOpen) this.startTurn();
    this.turnOpen = false;
    sendJson(this.peer, { type: 'TurnInfo', event: 'EndOfTurn', turn_index: this.turnIndex, transcript, words: [], end_of_turn_confidence: 0.95, trigger });
    this.turnIndex += 1;
    this.lastTranscript = '';
  }

  forcedEnd(): void {
    if (!this.turnOpen) return;
    this.endTurn(this.lastTranscript, 'manual');
  }

  drop(): void {
    this.peer.terminate();
  }

  async waitForAudio(count: number, boundMs = 5000): Promise<void> {
    await waitFor(() => this.audio.length >= count, boundMs, `${count} audio frames`);
  }

  async waitForControl(name: string, boundMs = 5000): Promise<void> {
    await waitFor(() => this.controls.includes(name), boundMs, `control ${name}`);
  }
}

export class FluxMock extends MockServer {
  readonly sessions: FluxSession[] = [];
  readonly options: Omit<Required<FluxMockOptions>, 'closeUpdate'> & { closeUpdate: string | null };

  constructor(options: FluxMockOptions = {}) {
    super();
    this.options = {
      apiKey: options.apiKey ?? 'test-deepgram-key',
      inactivityMs: options.inactivityMs ?? DEFAULT_FLUX_INACTIVITY_MS,
      holdForcedEnd: options.holdForcedEnd ?? false,
      closeUpdate: options.closeUpdate ?? null,
    };
  }

  get endpoint(): string {
    return `${this.url}/v2/listen`;
  }

  protected admit(request: UpgradeRequest): Admission {
    if (request.url.pathname !== '/v2/listen') return { accepted: false, status: 404, message: 'Not Found' };
    if (request.headers.authorization !== `Token ${this.options.apiKey}`) return { accepted: false, status: 401, message: 'Unauthorized' };
    return { accepted: true };
  }

  protected connected(peer: WsPeer, request: UpgradeRequest): void {
    const session = new FluxSession(peer, request.url.searchParams);
    this.sessions.push(session);
    let inactivity: ReturnType<typeof setTimeout> | null = null;
    const rearm = (): void => {
      if (inactivity !== null) clearTimeout(inactivity);
      inactivity = setTimeout(() => {
        session.inactivityClosed = true;
        sendJson(peer, { type: 'Error', code: 'INACTIVE_CLIENT' });
        peer.close(1011);
      }, this.options.inactivityMs);
      inactivity.unref();
    };
    peer.on('close', ((code: number) => { session.closedCode = code; if (inactivity !== null) clearTimeout(inactivity); }) as (...args: never[]) => void);
    const problem = validateFluxQuery(request.url.searchParams);
    if (problem !== null) { this.refuse('invalid_request', problem); sendJson(peer, { type: 'Error', description: problem }); peer.close(1008); return; }
    sendJson(peer, { type: 'Connected', request_id: `flux-${this.sessions.length}`, sequence_id: 0 });
    rearm();
    peer.on('ping', (() => { session.pings += 1; rearm(); }) as (...args: never[]) => void);
    peer.on('message', ((data: Buffer, isBinary: boolean) => { rearm(); this.onMessage(session, data, isBinary); }) as (...args: never[]) => void);
  }

  private onMessage(session: FluxSession, data: Buffer, isBinary: boolean): void {
    if (isBinary) { session.audio.push(data); return; }
    let message: Record<string, unknown>;
    try { message = JSON.parse(data.toString('utf8')) as Record<string, unknown>; } catch { this.refuse('invalid_request', 'not json'); session.peer.close(1008); return; }
    const type = String(message.type);
    session.controls.push(type);
    if (type === 'ForceEndTurn') { if (!this.options.holdForcedEnd) session.forcedEnd(); return; }
    if (type === 'CloseStream') {
      if (this.options.closeUpdate !== null) session.update(this.options.closeUpdate);
      session.peer.close(1000);
      return;
    }
    this.refuse(type === 'KeepAlive' ? 'keepalive_message' : 'unknown_message', type);
    sendJson(session.peer, { type: 'Error', description: `unsupported message ${type}` });
    session.peer.close(1008);
  }

  async waitForSession(count: number, boundMs = 5000): Promise<FluxSession> {
    return waitForValue(() => this.sessions[count - 1], boundMs, `flux session ${count}`);
  }
}
