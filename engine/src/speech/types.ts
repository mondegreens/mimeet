// Main's view of a transcript line. A line from the call's source path carries the worker's durable identity (source_event_id) and
// its positions in main's consumer view.
import type { SampleRange, SourceRef } from '../voice/interfaces.ts';
export type ChannelName = 'remote' | 'mic';
export type Word = { w: string; s0: number; s1: number; conf: number; speaker?: string };
export type Segment = {
  /** the worker's durable identity of the final ("final:" + its key); a metadata revision updates the line with this id */
  source_event_id?: string;
  /** the journal cursor this line was consumed at */
  projection_cursor?: number;
  /** the master view the recognizer heard, and the final's range there when known */
  master_source_ref?: SourceRef;
  master_range?: SampleRange;
  raw_range?: SampleRange;
  /** pending: metadata may still bring word timing; unknown: it will not (no cut, seek or speaker split uses this line's samples) */
  source_timing?: 'pending' | 'known' | 'unknown';
  admitted?: boolean;
  source_ref?: SourceRef;
  vendor: string; channel: ChannelName; epoch: number; session: string;
  first_sample: number; last_sample: number; text: string; words: Word[]; final: boolean;
  /** Provider transcript format and stable segment index, when supplied (e.g. ElevenLabs committed/diarized pair). */
  vendor_event_kind?: 'committed' | 'diarized'; vendor_segment_index?: number;
  lang?: string; speaker?: string; source?: 'cloud' | 'standby' | 'local' | 'gap';
  /** Deepgram Flux: what closed the turn (model confidence, the silence timeout, a forced end) and the model's end-of-turn confidence */
  eot?: string; eot_conf?: number;
  /** this span overlaps another speaker (crosstalk): low confidence, kept out of style evidence */
  overlap?: boolean;
  /** Scribe v3 partials: the provider's estimate that the speaker finished the turn (commit control only, never audible text). */
  turn_probability?: number;
  /** a final with no provider index: its arrival order within its provider session, so two timing-pending finals of one session
   *  are two records, never one keyed by a placeholder sample range */
  arrival_ordinal?: number;
};
export type Chunk = { channel: ChannelName; epoch: number; first: number; pcm: Int16Array; sample_rate?: number; view_id?: string };


