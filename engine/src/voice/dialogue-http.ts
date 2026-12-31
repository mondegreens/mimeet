// The voice for targets only `eleven_v3` speaks (Chichewa, Lingala): the HTTP dialogue stream. Its input is sealed before the request
// (the endpoint takes complete text), and synthesis starts as soon as the sealed text exists. Text above the documented reliable
// size is sent in parts split only at a valid boundary, in order, and the PCM of the parts continues one parent.
// https://elevenlabs.io/docs/api-reference/text-to-dialogue/stream
import { EventEmitter } from 'node:events';
import { PCMFrames } from './pcm-frames.ts';
import { splitAtBoundaries } from './literals.ts';
import { checkLocators, MAX_HTTP_LOCATORS, type DictionaryLocator } from './dialogue.ts';
import { InterfaceError, synthesisRefused, vendorErrorCode, type PCMFormat, type VoiceTunables } from './interfaces.ts';

/** Total `inputs[].text` the HTTP dialogue endpoint documents as reliable per request. */
export const HTTP_RELIABLE_CHARACTERS = 2000;

export type HttpDialogueOptions = {
  key: string; model: string; voiceId: string; outputFormat: string; format: PCMFormat; locale: string;
  url: string; tunables: VoiceTunables; locators: DictionaryLocator[]; fetchFn?: typeof fetch;
};

/** Why a request was refused: the error's own name where the body gives one, else the HTTP status. */
async function refusalCode(res: Response): Promise<string> {
  const status = `http_${res.status}`;
  if (res.status === 401 || !res.body) { await res.body?.cancel(); return status; }
  try {
    const { detail } = await res.json() as { detail?: { code?: unknown; status?: unknown } };
    return vendorErrorCode(detail?.code, detail?.status) ?? status;
  } catch { return status; }
}

/** One sealed parent: emits `part (text)` before each request, `pcm {first_frame, pcm}` as frames arrive, then `done`. */
export class HttpDialogue extends EventEmitter {
  private readonly o: HttpDialogueOptions;
  constructor(o: HttpDialogueOptions) {
    super(); this.o = o;
    if (!o.key) throw new InterfaceError('key_missing', 'elevenlabs');
    this.on('error', () => {});
  }
  async synthesize(sealed: string, signal: AbortSignal): Promise<{ frames: number; failed: string | null; cancelled: boolean }> {
    const locators = checkLocators(this.o.model, this.o.locators, MAX_HTTP_LOCATORS);
    const decoder = new PCMFrames(this.o.format);
    for (const text of splitAtBoundaries(sealed, HTTP_RELIABLE_CHARACTERS, this.o.locale)) {
      if (signal.aborted) return { frames: decoder.frames, failed: null, cancelled: true };
      this.emit('part', text);
      const failed = await this.request(text, locators, decoder, signal);
      if (failed) return { frames: decoder.frames, failed, cancelled: signal.aborted };
    }
    if (signal.aborted) return { frames: decoder.frames, failed: null, cancelled: true };
    try { decoder.finish(); } catch { return { frames: decoder.frames, failed: 'synthesis_protocol_error', cancelled: false }; }
    return { frames: decoder.frames, failed: decoder.frames === 0 ? 'synthesis_protocol_error' : null, cancelled: false };
  }
  /** One request; returns a failure reason or null. A stall between chunks beyond the keep-alive interval is a timeout. */
  private async request(text: string, locators: DictionaryLocator[], decoder: PCMFrames, signal: AbortSignal): Promise<string | null> {
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let stall = setTimeout(() => abort.abort(), this.o.tunables.source.open_timeout_ms);
    try {
      const res = await (this.o.fetchFn ?? fetch)(`${this.o.url}/v1/text-to-dialogue/stream?output_format=${encodeURIComponent(this.o.outputFormat)}`, {
        method: 'POST', signal: abort.signal, headers: { 'xi-api-key': this.o.key, 'content-type': 'application/json' },
        body: JSON.stringify({ model_id: this.o.model, inputs: [{ text, voice_id: this.o.voiceId }], ...(locators.length ? { pronunciation_dictionary_locators: locators } : {}) }),
      });
      if (!res.ok || !res.body) return synthesisRefused(await refusalCode(res));
      for await (const chunk of res.body) {
        clearTimeout(stall);
        stall = setTimeout(() => abort.abort(), this.o.tunables.voice.context_keepalive_ms);
        if (signal.aborted) return null;
        for (const block of decoder.push(Buffer.from(chunk))) this.emit('pcm', block);
      }
      return null;
    } catch {
      return signal.aborted ? null : abort.signal.aborted ? 'synthesis_timeout' : 'synthesis_protocol_error';
    } finally {
      clearTimeout(stall);
      signal.removeEventListener('abort', onAbort);
    }
  }
}
