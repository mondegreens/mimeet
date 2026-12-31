// What a recognizer adapter reports to the source owner: provider facts only. Times are seconds from the first sample the session
// received; the owner binds them to the capture view, the final identity and the journal.
import type { CommitCause, RecognizerProvider, SampleRange } from './interfaces.ts';

export type ProviderWord = { text: string; start_s: number; end_s: number; type: 'word' | 'spacing' | 'audio_event';
  speaker_id: string | null; logprob: number | null };
export type ProviderPartial = { provider_session: string; text: string; language_code: string | null; turn_probability: number | null };
/** The words of the open phrase that can no longer change and hold a finished clause: the provider has translated them. */
export type ProviderClause = {
  provider_session: string;
  /** exactly as the commit of this phrase will hold it, from its character `from` on */
  text: string; from: number; language_code: string | null; start_s: number; end_s: number;
};
export type ProviderCommitted = {
  provider_session: string;
  /** this commit's position in its session (1, 2, …): the join key of its later metadata */
  commit_seq: number;
  /** the provider's own stable segment identity when it sends one */
  provider_segment_index?: number;
  text: string;
  language_code: string | null;
  cause: CommitCause;
  /** word timing delivered with the commit itself (Soniox, Flux); Scribe sends timing later as metadata */
  words: ProviderWord[] | null;
};
export type ProviderMetadata = {
  provider_session: string; commit_seq: number;
  kind: 'timestamps' | 'diarization';
  text: string | null; language_code: string | null; words: ProviderWord[];
};
export type ProviderSpeakersMerged = { provider_session: string; from_speaker_id: string; to_speaker_id: string };
export type ProviderError = { provider: RecognizerProvider; type: string; message: string; fatal: boolean };
/** One message of audio exactly as it left for the provider: the bytes a reconnect resends unchanged. */
export type WireChunk = { range: SampleRange; bytes: Buffer; capture_epoch: number; processing_generation: number };
