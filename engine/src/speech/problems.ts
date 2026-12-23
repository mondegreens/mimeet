// Why a speech service is not carrying its side of the call, in the window's words.
const VENDOR_NAME: Record<string, string> = { deepgram: 'Deepgram', elevenlabs: 'ElevenLabs', soniox: 'Soniox' };
/** the window's words for why a service is not carrying its side ('' when none): "Deepgram refused (HTTP 400: …), tried again every few minutes" */
export const speechProblemText = (ps: { kind: string; why: string; retry_in_s: number }[]): string => ps.map((p) => {
  const http = /http_(\d{3})(?::\s*(.*))?/.exec(p.why);
  const what = http ? `refused (HTTP ${http[1]}${http[2] ? `: ${http[2].slice(0, 80)}` : ''})`
    : p.why === 'no_key' ? 'has no key (add it in Settings › Keys)'
    : p.why === 'not_ready_in_10s' ? 'connected but never started'
    : /^closed_/.test(p.why) ? 'drops every connection'
    : p.why.replace(/_/g, ' ').slice(0, 100);
  const next = p.retry_in_s >= 50 ? ', tried again every few minutes' : '';   // a countdown would go stale on screen
  return `${VENDOR_NAME[p.kind] ?? p.kind} ${what}${next}`;
}).join('; ');
