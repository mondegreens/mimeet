// Is either side of the call not being heard? A pure rule over wall-clock times, so every case
// (lobby, monologue, restart, recording turned on mid-call, wake, a speech-service outage, a dead mic) is tested in isolation
// (tests/engine/hearing.ts). `from` is when listening last (re)started: the call's start, recording turned on, wake from
// sleep, or an engine restart. Nothing heard before `from` counts, so a gap in listening never reads as a silent speaker.

export interface HearingIn {
  now: number;
  from: number;
  lastRemote: number;          // last voice or final from their side (0 = never)
  lastMic: number;             // last voice or final from the person's mic (0 = never)
  remoteTranscribing: boolean; // false when no speech service can transcribe their side (cloud down and local speech down)
  askedOwner: number[];         // times of questions to the person since `from`
  micDenied: boolean;          // macOS microphone access is not granted
  remoteAudioDown?: boolean;   // capture gets no sound from the call at all (its I/O stopped: a device change mid-call)
  micAudioDown?: boolean;      // capture gets no sound from the person's microphone (it did not start, or its I/O stopped)
  speechModelMissing?: boolean; // this Mac transcribes the call itself, and its speech model is not here yet
  latched?: boolean;           // the lasting "nothing since start" warning is on screen: it stays until their voice is heard (so it does not flap while the person speaks)
}

// lasting: stays on the window until the cause is gone (certain causes); otherwise shown once and fading like any warning
export type HearingWarn = { id: 'hearing' | 'mic'; reason: string; lead: string; text: string; lasting: boolean };

export const HEARING = { firstSpokeS: 45, firstSilentS: 120, ownerPauseS: 10, neverS: 300, silentS: 180, afterOwnerS: 30, ownerRecentS: 150, micAsks: 2, micFirstAskS: 60 };

/** The warnings that should be on screen now (at most one per side). */
export function hearing(h: HearingIn): HearingWarn[] {
  const out: HearingWarn[] = []; const s = (t: number) => (h.now - t) / 1000;
  // their voice heard earlier in this call counts as heard when listening restarts: a restart, wake or recording turned on is
  // not their silence; only a tap that never heard them since the call began is judged by the first rule
  const lastRemote = h.lastRemote > 0 ? Math.max(h.lastRemote, h.from) : 0;
  const heard = lastRemote >= h.from, ownerSpoke = h.lastMic >= h.from;
  if (h.remoteAudioDown) {
    // certain, and nothing else about their side can be judged while it lasts: said at once, until their sound is back
    out.push({ id: 'hearing', reason: 'audio_stopped', lead: 'Not hearing the other side', text: 'Their sound stopped reaching Mimeet, often after an audio device change. Mimeet is reconnecting; if this stays, stop and start recording again.', lasting: true });
  } else if (h.speechModelMissing) {
    out.push({ id: 'hearing', reason: 'speech_model_missing', lead: "This call isn't being transcribed yet", text: 'The speech models are still downloading or did not load. Transcription starts by itself once they are ready.', lasting: true });
  } else if (!h.remoteTranscribing && s(h.from) >= 15) {
    // the call may be fine; what failed is the transcription, and the window must say so rather than blame the speaker
    out.push({ id: 'hearing', reason: 'speech_down', lead: "Their side isn't being transcribed", text: 'The speech services are not answering. The call itself is not affected; retrying.', lasting: true });
  } else if (!heard && (h.latched || (s(h.from) >= (ownerSpoke ? HEARING.firstSpokeS : HEARING.firstSilentS) && (!ownerSpoke || s(h.lastMic) >= HEARING.ownerPauseS || s(h.from) >= HEARING.neverS)))) {
    // a lobby is quiet too, so the wait is longer while the person is silent; while the person speaks, only a pause of the person's with nothing from
    // them counts (a long opening of the person's is not their silence), but 5 minutes with nothing at all from them warns even while the person
    // talks (a long talk over a broken tap may never pause); it clears the moment they are heard
    out.push({ id: 'hearing', reason: 'nothing_since_start', lead: 'Call audio is quiet',
      text: `No speech detected from the call for ${s(h.from) >= HEARING.neverS ? '5 min' : `${ownerSpoke ? HEARING.firstSpokeS : HEARING.firstSilentS} s`}. If they are speaking, check the call app's speaker and the audio permission.`, lasting: true });
  } else if (heard && s(lastRemote) >= HEARING.silentS && s(Math.max(h.lastMic, h.from)) >= HEARING.afterOwnerS && ownerSpoke && s(h.lastMic) <= HEARING.ownerRecentS) {
    // only after the person stops: a long turn of the person's own is not their silence. Not lasting: The person presenting while they listen looks
    // the same (tests/engine/hearing.ts H16), so it is said once and fades
    out.push({ id: 'hearing', reason: 'silent_after_you', lead: 'No recent speech from the call', text: "No speech detected from them for 3 minutes. If they are speaking, check the call app's speaker.", lasting: false });
  }
  if (h.micDenied) out.push({ id: 'mic', reason: 'mic_denied', lead: "Mimeet can't hear you", text: 'Microphone access is off for Mimeet. Turn it on in System Settings, Privacy & Security, Microphone.', lasting: true });
  else if (h.micAudioDown) out.push({ id: 'mic', reason: 'mic_stopped', lead: 'Not hearing you', text: 'Your microphone did not start or stopped. Mimeet is trying again; if this stays, choose another microphone in System Settings › Sound.', lasting: true });
  else if (!ownerSpoke && heard) {
    const asks = h.askedOwner.filter((t) => t >= h.from);
    if (asks.length >= HEARING.micAsks && s(asks[0]) >= HEARING.micFirstAskS)
      out.push({ id: 'mic', reason: 'mic_silent', lead: 'No microphone speech yet', text: `They asked you ${asks.length} questions; no speech was detected from your microphone. If you have spoken, check the input device in System Settings, Sound.`, lasting: true });
  }
  return out;
}
