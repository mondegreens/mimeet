// Who reads for Ask, and how much. One table: every number has its measurement or document beside it, and every
// budget is derived from it, never set by hand. A frame is at most the smallest of the reader's window, the size measured
// within the place's time bar, the size with proven quality, and the money one question may cost. Raise a number only from a
// new measurement (the app's model trace records size and time of every Ask request) and name it here.

export type Reader = 'sonnet' | 'isaac';
/** Who writes every answer, in a call and on Home: Isaac when the person gave a Pokee key, else Claude. The other one is never asked
 *  in its place: the person chose the service by its key, and hears when it does not answer. */
export const readerFor = (keys: { anthropic?: string; pokee?: string }): Reader | null => (keys.pokee ? 'isaac' : keys.anthropic ? 'sonnet' : null);
export type Place = 'call' | 'home';

type Row = {
  model: string;
  /** the most the provider accepts in one request (tokens of its own count) */
  windowTokens: number;
  /** the largest frame whose first text came within the in-call bar (p90 ≤ 2.5 s) */
  callTokens: number;
  /** the largest frame on which its answers were measured right */
  provenTokens: number;
  /** characters per token on meeting text, the low end measured (fewer characters per token = more tokens: the safe side) */
  charsPerToken: number;
  source: string;
};

export const READERS: Record<Reader, Row> = {
  sonnet: {
    model: 'claude-sonnet-5-5', windowTokens: 1_000_000, callTokens: 60_000, provenTokens: 275_000, charsPerToken: 2.5,
    source: 'Measured in December 2026: first text p90 1.16 s at 40K, 1.83 s at 60K cached (20 each); 36 of 36 scored right up to 275K; 2.53-2.99 characters per token by its own count',
  },
  isaac: {
    model: 'pokee-isaac', windowTokens: 10_000_000, callTokens: 8_000, provenTokens: 215_000, charsPerToken: 3.0,
    source: 'In a call (a question minutes after the last, so the prompt is cold): 8K, the only size whose cold first text stayed under 2.5 s (p95 1.11 s, n=20); cold first reads take 2.8 s at 37K. Quality: 33 of 36 with the stop sequence at up to 215K, 27 of 27 at 215K; 2.97-3.84 characters per token by its own count. Window: "up to approximately 10M" (Pokee API reference)',
  },
};

/** Requests read in parallel for one question on Home: 4 at a time keep the p95 first text at 2.6 s at 25K tokens, 10 at 5.3 s. */
export const PARALLEL_READS = 4;

/** Ask on Home with Claude only: as much as a call's question reads (60K), the size measured fast; about $0.12 uncached. */
const HOME_CLAUDE_TOKENS = READERS.sonnet.callTokens;

/** The most tokens one request of this reader may carry at this place. */
export function budgetTokens(reader: Reader, place: Place): number {
  const r = READERS[reader];
  const placeTokens = place === 'call' ? r.callTokens : reader === 'sonnet' ? HOME_CLAUDE_TOKENS : r.provenTokens;
  return Math.min(r.windowTokens, r.provenTokens, placeTokens);
}
/** A read that may take longer than the in-call bar (a question about the whole call, an earlier meeting read whole): the size
 *  with proven quality. A configured cost policy (models/cost-governor.ts) applies in a call. */
export function fullReadTokens(reader: Reader): number { return Math.min(READERS[reader].windowTokens, READERS[reader].provenTokens); }
export const charsFor = (reader: Reader, tokens: number): number => Math.floor(tokens * READERS[reader].charsPerToken);
