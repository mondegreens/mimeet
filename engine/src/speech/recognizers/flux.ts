// Deepgram Flux, used for the microphone only when speech.mic_primary names it. Facts (Deepgram Flux documentation, checked
// 2026): /v2/listen serves Flux; leaving eager_eot_threshold unset means no early end-of-turn events; KeepAlive messages are
// refused, so keepalive is a protocol ping; CloseStream decodes buffered audio, sends its Updates and closes without an EndOfTurn.
// The drain therefore ends an open turn with ForceEndTurn and closes the stream after its EndOfTurn; a turn the buffered audio opens
// after CloseStream is committed from its last Update when the server closes.
import { Recognizer } from './recognizer.ts';
import { RecognizerSocket } from './socket.ts';
import type { FluxCommitProfile } from '../../voice/interfaces.ts';
import type { ProviderWord, WireChunk } from '../../voice/source-events.ts';

export const FLUX_PCM_RATES: readonly number[] = [8000, 16000, 24000, 44100, 48000];
export type FluxOptions = { url: string; key: string; startSample: number; sampleRate: number; profile: FluxCommitProfile;
  /** 'en' only when English is the only language of the plan; otherwise the multilingual model */
  model: 'flux-general-en' | 'flux-general-multi'; openTimeoutMs: number; pingEveryMs: number };

export function fluxUrl(o: Pick<FluxOptions, 'url' | 'sampleRate' | 'profile' | 'model'>): string {
  if (!FLUX_PCM_RATES.includes(o.sampleRate)) throw new Error(`format_unsupported: linear16 ${o.sampleRate}`);
  const q = new URLSearchParams({ model: o.model, encoding: 'linear16', sample_rate: String(o.sampleRate),
    eot_threshold: String(o.profile.eot_threshold), eot_timeout_ms: String(o.profile.eot_timeout_ms) });
  return `${o.url}?${q}`;
}

export class FluxRecognizer extends Recognizer {
  readonly provider = 'deepgram' as const;
  private readonly socket: RecognizerSocket;
  private openedAt = 0;
  private openTurn = false;
  private lastUpdate: { text: string; language: string | null; words: ProviderWord[] | null } | null = null;
  private closeRequested = false;
  private commitSeq = 0;
  constructor(o: FluxOptions) {
    super(o.startSample, o.sampleRate);
    this.socket = new RecognizerSocket({ url: fluxUrl(o), headers: { Authorization: `Token ${o.key}` }, openTimeoutMs: o.openTimeoutMs, pingEveryMs: o.pingEveryMs });
    this.socket.on('frame', (data: string | Buffer, binary: boolean) => { if (!binary) this.onMessage(String(data)); });
    this.socket.on('protocol_error', (detail: string) => this.emit('vendor_error', { provider: this.provider, type: 'protocol_error', message: detail, fatal: true }));
    this.socket.on('closed', (c: { code: number; reason: string }) => {
      if (this.closeRequested) {
        const open = this.lastUpdate;
        if (this.openTurn && open?.text.trim()) {
          this.emit('committed', { provider_session: this.providerSession, commit_seq: ++this.commitSeq, text: open.text, language_code: open.language, cause: 'drain', words: open.words });
        }
        this.markDrained('server_closed_after_close_stream');
      }
      this.emit('closed', { ...c, expected: this.drained });
    });
  }
  get lastNetworkMs(): number { return this.socket.lastNetworkMs; }
  async open(): Promise<void> { this.openedAt = Date.now(); await this.socket.connect(); }
  sendAudio(chunk: WireChunk): boolean {
    if (this.finishing || !this.providerSession) return false;
    if (!this.socket.send(chunk.bytes)) return false;
    this.sentSamples += chunk.range.end_exclusive - chunk.range.first;
    return true;
  }
  drain(): void {
    if (this.finishing) return;
    this.finishing = true;
    if (this.openTurn) this.socket.send(JSON.stringify({ type: 'ForceEndTurn' })); else this.closeStream();
  }
  private closeStream(): void { this.closeRequested = true; if (!this.socket.send(JSON.stringify({ type: 'CloseStream' }))) this.markDrained('socket_already_closed'); }
  close(): void { this.socket.close(this.drained ? 1000 : 4000); }
  private onMessage(raw: string): void {
    const m = JSON.parse(raw) as Record<string, unknown>;
    if (m.type === 'Connected') {
      if (typeof m.request_id !== 'string' || !m.request_id) throw new Error('flux_connected_without_request_id');
      this.providerSession = m.request_id; this.emit('ready', { provider_session: this.providerSession, cold_start_ms: Date.now() - this.openedAt }); return;
    }
    if (m.type === 'Error') { this.emit('vendor_error', { provider: this.provider, type: String(m.code ?? 'error'), message: String(m.description ?? '').slice(0, 200), fatal: true }); return; }
    if (m.type === 'Warning') { this.emit('health', { reason: 'vendor_warning', detail: String(m.code ?? '') }); return; }
    if (m.type !== 'TurnInfo') return;
    const transcript = typeof m.transcript === 'string' ? m.transcript : '';
    if (m.event === 'StartOfTurn' || m.event === 'Update' || m.event === 'TurnResumed') {
      this.openTurn = true; this.lastUpdate = { text: transcript, language: this.language(m), words: this.words(m) };
      this.emit('partial', { provider_session: this.providerSession, text: transcript, language_code: this.language(m), turn_probability: null });
      return;
    }
    if (m.event !== 'EndOfTurn') return;
    this.openTurn = false; this.lastUpdate = null;
    const index = typeof m.turn_index === 'number' && Number.isSafeInteger(m.turn_index) && m.turn_index >= 0 ? m.turn_index : undefined;
    if (transcript.trim()) {
      this.emit('committed', { provider_session: this.providerSession, commit_seq: ++this.commitSeq, ...(index !== undefined ? { provider_segment_index: index } : {}), text: transcript,
        language_code: this.language(m), cause: this.finishing ? 'drain' : 'endpoint', words: this.words(m) });
    } else this.emit('health', { reason: 'empty_commit' });
    if (this.finishing) this.closeStream();
  }
  private language(m: Record<string, unknown>): string | null {
    return Array.isArray(m.languages) && typeof m.languages[0] === 'string' ? m.languages[0] : null;
  }
  private words(m: Record<string, unknown>): ProviderWord[] | null {
    if (!Array.isArray(m.words)) return null;
    const out: ProviderWord[] = [];
    for (const w of m.words as Record<string, unknown>[]) {
      if (typeof w.word !== 'string' || typeof w.start !== 'number' || typeof w.end !== 'number') return null;
      const confidence = Number(w.confidence);
      out.push({ text: w.word, start_s: w.start, end_s: w.end, type: 'word', speaker_id: null, logprob: confidence > 0 ? Math.log(confidence) : null });
    }
    return out.length ? out : null;
  }
}
