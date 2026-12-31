// The contract every recognizer adapter keeps with the source owner.
import { EventEmitter } from 'node:events';
import type { RecognizerProvider } from '../../voice/interfaces.ts';
import type { ProviderClause, ProviderCommitted, ProviderError, ProviderMetadata, ProviderPartial, ProviderSpeakersMerged, WireChunk } from '../../voice/source-events.ts';

export type RecognizerEvents = {
  ready: [{ provider_session: string; cold_start_ms: number }];
  partial: [ProviderPartial];
  /** the speaker paused with this text open: it is likely to be the whole phrase. Once for each text of a pause */
  paused: [{ text: string; language_code: string | null }];
  /** a finished clause of the open phrase, while the person goes on speaking (a session that translates) */
  clause: [ProviderClause];
  committed: [ProviderCommitted];
  /** the provider closed its open phrase without words: the text it had shown is taken back */
  closed_empty: [];
  metadata: [ProviderMetadata];
  speakers_merged: [ProviderSpeakersMerged];
  /** a health observation that is not a failure of the session: empty phrase, unavailable safeguard, refused keyterms */
  health: [{ reason: string; detail?: string }];
  /** it writes the same words over and over and no longer hears: what it said before them is committed, and nothing more comes */
  looped: [];
  vendor_error: [ProviderError];
  /** the provider's own completion after drain() */
  drained: [{ how: string }];
  closed: [{ code: number; reason: string; expected: boolean }];
  /** state the owner persists so a restarted worker can tell what this session already did */
  state: [{ key: 'scribe' | 'soniox'; payload: unknown }];
};

export abstract class Recognizer extends EventEmitter<RecognizerEvents> {
  abstract readonly provider: Exclude<RecognizerProvider, 'local'>;
  /** the provider's session identity once known ('' before) */
  providerSession = '';
  /** the first source sample this session received: provider seconds are measured from here */
  startSample: number;
  readonly sampleRate: number;
  /** source samples sent and accepted by the socket, from startSample */
  sentSamples = 0;
  /** pieces of text the provider wrote, where it bills them besides the sound */
  writtenTokens = 0;
  finishing = false;
  drained = false;
  constructor(startSample: number, sampleRate: number) { super(); this.startSample = startSample; this.sampleRate = sampleRate; }
  /** Moves the start of a session that has sent nothing yet: its provider timeline has not begun, so no time shifts. */
  startAt(sample: number): void {
    if (this.sentSamples > 0) throw new Error('recognizer_already_started');
    this.startSample = sample;
  }
  abstract open(): Promise<void>;
  /** Sends one chunk; false when the socket cannot take it (the owner keeps it in the wire replay). Refused once draining. */
  abstract sendAudio(chunk: WireChunk): boolean;
  /** Asks the provider to finish the phrase it holds open while the session goes on; false when it cannot be asked now. The answer
   *  is a `committed` event, or `closed_empty` when the phrase held no words. */
  finishPhrase(_nowMs: number): boolean { return false; }
  /** How much of the sound sent the provider has not gone through yet, where it says so. */
  get unheardMs(): number | null { return null; }
  /** Fences input and asks the provider to finish what it heard; 'drained' follows on the provider's completion. */
  abstract drain(): void;
  abstract close(): void;
  /** Network evidence only: the last frame or pong. */
  abstract get lastNetworkMs(): number;
  /** A periodic check from the owner's health clock (safeguard commits, ping deadlines). */
  tick(_nowMs: number): void { /* adapters with timed duties override */ }
  /** Source sample of a provider time in seconds from this session's start. */
  sampleAt(seconds: number): number { return this.startSample + Math.round(seconds * this.sampleRate); }
  protected markDrained(how: string): void { if (this.drained) return; this.drained = true; this.emit('drained', { how }); }
}
