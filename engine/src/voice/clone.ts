// The person's own voice for Speak as, made under their own key: a recording
// made in Mimeet's window is sent to ElevenLabs' Instant Voice Cloning under the person's own key, and the voice id it returns is
// what Speak as speaks with. The recording stays on this Mac; the voice itself is kept by ElevenLabs in the person's account
// (it cannot be exported). Docs read POST /v1/voices/add, multipart name + files; Starter plan and above; 1-2 minutes of
// clean audio; the person confirms the voice is theirs (the window asks before it sends).
import fs from 'node:fs';
import path from 'node:path';

export type CloneResult = { ok: true; voice_id: string; requires_verification: boolean } | { ok: false; reason: 'no_key' | 'no_file' | 'key' | 'plan' | 'audio' | 'network' | 'service'; message: string };

/** The voice-cloning endpoint; a test build may point it at a local mock. */
const API = () => (process.env.COPILOT_TEST === '1' && process.env.MC_ELEVENLABS_API_URL) || 'https://api.elevenlabs.io';
const PLAN_MSG = 'Your ElevenLabs plan does not include voice cloning; elevenlabs.io/pricing lists the plans that do. Until then translation uses a stock voice.';

export async function cloneVoice(o: { key: string; file: string; name: string; timeoutMs?: number }): Promise<CloneResult> {
  if (!o.key) return { ok: false, reason: 'no_key', message: 'Your own voice needs an ElevenLabs key: add it in Settings › Keys.' };
  if (!fs.existsSync(o.file)) return { ok: false, reason: 'no_file', message: 'The recording is missing: record your voice again.' };
  const form = new FormData();
  form.set('name', o.name);
  form.set('description', 'Made in Mimeet from a recording on this Mac');
  form.set('remove_background_noise', 'true');
  form.set('files', new Blob([fs.readFileSync(o.file)], { type: o.file.endsWith('.wav') ? 'audio/wav' : 'audio/mp4' }), path.basename(o.file));
  let res: Response;
  try { res = await fetch(`${API()}/v1/voices/add`, { method: 'POST', headers: { 'xi-api-key': o.key }, body: form, signal: AbortSignal.timeout(o.timeoutMs ?? 90_000) }); }
  catch (e) { return { ok: false, reason: 'network', message: `Could not reach ElevenLabs (${String((e as Error).message ?? e).slice(0, 80)}). Check the connection and try again.` }; }
  const text = await res.text().catch(() => '');
  let body: Record<string, unknown> = {}; try { body = JSON.parse(text); } catch { /* not JSON */ }
  const detail = (body.detail && typeof body.detail === 'object' ? body.detail as Record<string, unknown> : {});
  const said = String(detail.message ?? body.detail ?? text).slice(0, 200), status = String(detail.status ?? '');
  if (res.ok && typeof body.voice_id === 'string') return { ok: true, voice_id: body.voice_id, requires_verification: body.requires_verification === true };
  // the service's own reason first: a plan without cloning may come back as 401 as well as 402/403, and "refused the key" would then
  // send the person to a key that works
  if (res.status === 402 || res.status === 403 || /instant_voice_cloning|subscription|plan|upgrade/i.test(status + ' ' + said)) return { ok: false, reason: 'plan', message: PLAN_MSG };
  if (res.status === 401) return { ok: false, reason: 'key', message: 'ElevenLabs refused the key: check it in Settings › Keys.' };
  if (res.status === 400 || res.status === 422) return { ok: false, reason: 'audio', message: `ElevenLabs could not use the recording: ${(said || 'try a longer, quieter recording').replace(/\.$/, '')}.` };
  return { ok: false, reason: 'service', message: `ElevenLabs answered HTTP ${res.status}${said ? `: ${said}` : ''}. Try again in a moment.` };
}
