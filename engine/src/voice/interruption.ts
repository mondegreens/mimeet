// Somebody begins to speak while a translated voice sounds to them: the other side over the person's voice, or the person over the voice
// they listen to. At the first sound of them the voice gets quieter; when they go on speaking it stops at the next gap between words, lets
// them speak, and goes on from the same place. Nothing is dropped. Sound alone never stops a voice, and sounds that bring no speech, or
// speech that brings no words (a cough, a noise, the voice's own echo), soon no longer lower it. Capture ends both by itself, so a lost
// message or a dead worker never leaves a voice quiet or silent.
import { tokens } from './interpreting.ts';
import type { Speaker } from './who-speaks.ts';

/** Somebody whose speech has sounded for this long without a break wants to speak: an answer of a word or two ("yes, sure") is over by then,
 *  and is given over a voice without asking it to stop. */
const SPEAKING_MS = 900;
/** The same for one who speaks in pieces with short pauses: so much sound of theirs together is no answer of a word or two any more. */
const PIECES_MS = 1300;
/** The same by the speech detector, for one who speaks so quietly that their sound breaks off all the time. */
const DETECTED_MS = 1600;
/** Of somebody the detector does not hear, or without one, nobody knows for how long they speak: then as many words tell it. */
const WORDS = 3;
/** A word is recognized at least this long after its speech was told of: one that comes sooner was said before. */
const WORD_COMES_AFTER_MS = 300;
/** The voice goes on this long after the last new word: words come in steps, and a shorter time ends between two of them. */
const EACH_WORD_HOLDS_MS = 1000;
/** The voice goes on this long after their sound was told to be over, a fifth of a second after it: a gap between two words is shorter. */
const AFTER_SOUND_MS = 100;
/** Somebody who speaks again within this time only took a breath, and the voice stops for them again. */
const BREATH_MS = 1000;
/** Held for longer than this, the voice falls behind what the person is saying now. */
const LONGEST_MS = 6000;
/** After it went on the voice is not stopped again for this long by somebody who may be a translation: two Mimeets facing each other would
 *  give way in turns for ever. A person who speaks up again after a pause is given way to at once. */
const REST_MS = 10_000;
/** Somebody begins to speak when their words come after a pause this long; the next phrase of a long speech comes sooner. */
const PAUSE_MS = 1000;
/** Words are recognized within this time of their sound: later ones are of speech the detector did not tell of. */
const WORDS_COME_WITHIN_MS = 1500;
/** The voice counts as silent when nothing of it was heard for this long. */
const SILENT_AFTER_MS = 600;
/** Its next phrase within this time goes on with the last one: somebody who spoke up in the pause between them is cut in on, not cutting in late. */
const SAME_TURN_MS = 3000;
/** A translation comes seconds after its words. The voice gives way to somebody who began to speak after those
 *  words were begun, though it sounds only now. Over somebody who spoke before them it is heard: the person cut in on purpose. Two who
 *  begin this close together began at once. */
const SAME_MOMENT_MS = 1000;
/** The detector says within this time whether a sound is speech. */
const SOUND_LOWERS_MS = 600;
/** Speech keeps the voice quieter for this long, or a noise taken for speech would keep it so; every new word of it renews that. */
const SPEECH_LOWERS_MS = 4000;
const RENEWED_BEFORE_MS = 2000;
/** Speech is told this long after it began, a sound much sooner: a voice that began meanwhile was not interrupted by it. */
const SPEECH_TOLD_AFTER_MS = 300;
const SOUND_TOLD_AFTER_MS = 100;
/** After this many in a row that brought nothing, sounds are believed again only once speech was heard, and speech once words were. */
const IN_VAIN = 3;
/** Words of which this share stands beside the same neighbour in what the voice is saying are its own echo from the listener's loudspeaker:
 *  the small words of a language are in any two sentences, but not in the same places. */
const ECHO_SHARE = 0.6;

/** Whether these words are the voice's own. A single word has no neighbour to tell it by. */
function echoes(said: readonly string[], voice: readonly string[]): boolean {
  if (said.length < 2) return said.every((word) => voice.includes(word));
  const pairs = new Set(voice.slice(1).map((word, i) => `${voice[i]} ${word}`));
  const beside = said.map((word, i) => pairs.has(`${said[i - 1]} ${word}`) || pairs.has(`${word} ${said[i + 1]}`));
  return beside.filter(Boolean).length >= ECHO_SHARE * said.length;
}

export type GivesWay = { hold: (ms: number) => void; lower: (ms: number) => void };

export class Interruption {
  private readonly capture: GivesWay;
  /** since when the voice has sounded with no more than short pauses, and when it was last heard */
  private soundsFrom = 0;
  private soundedAt = -Infinity;
  /** since when the listener has been speaking, when their last words came, and the words of the open phrase */
  private speaksFrom = 0;
  private spokeAt = -Infinity;
  private words = '';
  /** since when the detector hears them speak, or null; when it last heard them fall silent; and since when they have been speaking with no
   *  more than short pauses */
  private heardFrom: number | null = null;
  private silentFrom = -Infinity;
  private talksFrom = 0;
  /** since when their sound has gone on without a break, or null; and when it was last over */
  private loudFrom: number | null = null;
  private quietFrom = -Infinity;
  /** how long they have sounded since `talksFrom`, without the sound that goes on now */
  private loudMs = 0;
  /** they said a word of their own since then, and not one the voice says */
  private saidWord = false;
  private heldFrom: number | null = null;
  private heldUntil = 0;
  private notBefore = 0;
  private loweredUntil = 0;
  private soundsInVain = 0;
  private speechInVain = 0;
  constructor(capture: GivesWay) { this.capture = capture; }
  /** Capture reported that more of the voice was heard; `saidFrom` is when the person began to say what it says now. */
  sounded(now: number, saidFrom: number | null = null): void {
    // a voice that was held has not begun anew
    if (now - Math.max(this.soundedAt, this.heldUntil) > SAME_TURN_MS) this.soundsFrom = saidFrom === null ? now : Math.min(now, saidFrom + SAME_MOMENT_MS);
    this.soundedAt = now;
    this.stopFor(now);
  }
  /** A sound began on the listener's side; nobody knows yet whether it is speech. */
  soundBegan(now: number): void {
    this.loudFrom = now;
    if (this.heardFrom !== null && this.goesOnSpeaking(now)) return;
    if (this.heardFrom !== null || this.soundsInVain >= IN_VAIN || this.speechInVain >= IN_VAIN || !this.soundsBefore(now - SOUND_TOLD_AFTER_MS, now)) return;
    this.soundsInVain++;
    this.lower(now, SOUND_LOWERS_MS);
  }
  /** The sound is over; whether it was speech and whether more of it follows, nobody knows yet. */
  soundEnded(now: number): void {
    if (this.loudFrom !== null) this.loudMs += now - this.loudFrom;
    this.loudFrom = null; this.quietFrom = now;
    if (this.held(now)) this.release(now, AFTER_SOUND_MS);
  }
  /** The speech detector hears that they began to speak. */
  speechBegan(now: number): void {
    if (now - this.silentFrom > PAUSE_MS) { this.talksFrom = now; this.loudMs = 0; }
    this.heardFrom = now; this.saidWord = false;
    this.soundsInVain = 0;
    if (this.goesOnSpeaking(now)) return;
    if (this.speechInVain >= IN_VAIN || !this.soundsBefore(now - SPEECH_TOLD_AFTER_MS, now)) return;
    this.speechInVain++;
    this.lower(now, SPEECH_LOWERS_MS);
  }
  speechEnded(now: number): void {
    this.heardFrom = null; this.silentFrom = now;
    if (this.held(now)) this.release(now, 0);
    if (now >= this.loweredUntil) return;
    this.loweredUntil = 0;
    this.capture.lower(0);
  }
  /** Nobody tells any more when they speak: what was told last says nothing about now. */
  detectorLost(): void { this.heardFrom = null; this.silentFrom = -Infinity; this.loudFrom = null; this.quietFrom = -Infinity; }
  /** The listener's open words changed; `voice` is what the voice says about now, `speaker` whose words they are. */
  heard(text: string, voice: string, now: number, speaker: Speaker = null): void {
    if (!text.trim() || text === this.words) return;
    this.words = text;
    if (speaker === 'translation') { this.wasTheirTranslation(now); return; }
    // two voices that stopped for each other come back within a second: somebody silent for longer has begun anew
    if (speaker === 'person' && !this.held(now) && this.talksFrom > this.heldUntil) this.notBefore = 0;
    if (now - this.spokeAt > PAUSE_MS) this.speaksFrom = now;
    this.spokeAt = now;
    const { list, perWord } = tokens(text), said = list.map((t) => t.key).filter(Boolean);
    const isEcho = echoes(said, tokens(voice).list.map((t) => t.key).filter(Boolean));
    if (!isEcho) this.speechInVain = 0;
    if (!isEcho && this.heardFrom !== null && now < this.loweredUntil && this.loweredUntil - now < RENEWED_BEFORE_MS) this.lower(now, SPEECH_LOWERS_MS);
    if (!isEcho && this.heardFrom !== null && now - this.heardFrom >= WORD_COMES_AFTER_MS) this.saidWord = true;
    if (this.heardFrom !== null) {
      // words come after their sound: those told after it was over keep nothing silent
      if (!this.held(now)) this.stopFor(now); else if (this.loudFrom !== null || now - this.quietFrom > WORDS_COME_WITHIN_MS) this.give(now, EACH_WORD_HOLDS_MS);
      return;
    }
    if (now - this.silentFrom <= WORDS_COME_WITHIN_MS) return;
    if (this.held(now)) this.give(now, EACH_WORD_HOLDS_MS);
    else if (!isEcho && said.length >= WORDS * perWord && this.speaksFrom > this.soundsFrom) this.stop(now);
  }
  /** The listener's phrase is over: the next words begin another. */
  phraseEnded(): void { this.words = ''; }
  /** Stops the voice for somebody the detector has heard for long enough, unless the voice began over them. */
  private stopFor(now: number): void {
    if (this.held(now) || !this.saidWord || this.heardFrom === null) return;
    // the detector tells of the end half a second late: nobody whose sound is over by now is stopped for, unless none of it was heard
    const speaks = this.loudFrom !== null || this.quietFrom < this.heardFrom;
    // a noise that sounded before they spoke is not their speech
    const loudFrom = this.loudFrom === null ? now : Math.max(this.loudFrom, this.heardFrom - SPEECH_TOLD_AFTER_MS);
    const longEnough = now - loudFrom >= SPEAKING_MS || this.loudMs + now - loudFrom >= PIECES_MS || now - this.heardFrom >= DETECTED_MS;
    if (speaks && longEnough && this.talksFrom - SPEECH_TOLD_AFTER_MS > this.soundsFrom) this.stop(now);
  }
  private stop(now: number): void {
    if (now < this.notBefore || now - this.soundedAt > SILENT_AFTER_MS) return;
    this.heldFrom = now;
    this.give(now, EACH_WORD_HOLDS_MS);
  }
  /** Whether the voice was stopped for them and they speak on, after no more than a breath: then it stays or falls silent again. */
  private goesOnSpeaking(now: number): boolean {
    if (this.heldFrom === null || now - this.heldUntil > BREATH_MS) return false;
    this.give(now, EACH_WORD_HOLDS_MS);
    return true;
  }
  /** What sounds is their translation: a voice that stays silent because they seemed to speak on after a breath goes on at once. */
  private wasTheirTranslation(now: number): void {
    if (this.saidWord) return;
    this.loudMs = 0;
    if (this.held(now)) this.release(now, 0);
    this.heldFrom = null;
  }
  private release(now: number, afterMs: number): void {
    if (now + afterMs >= this.heldUntil) return;
    this.heldUntil = now + afterMs; this.notBefore = this.heldUntil + REST_MS;
    this.capture.hold(afterMs);
  }
  private held(now: number): boolean { return this.heldFrom !== null && now < this.heldUntil; }
  /** Whether the voice sounds now and did at `moment` already. */
  private soundsBefore(moment: number, now: number): boolean { return now - this.soundedAt <= SILENT_AFTER_MS && this.soundsFrom <= moment; }
  private lower(now: number, ms: number): void { this.loweredUntil = now + ms; this.capture.lower(ms); }
  private give(now: number, ms: number): void {
    const until = Math.min(now + ms, this.heldFrom! + LONGEST_MS);
    // somebody who speaks on after the longest hold is not waited for any more
    if (until <= Math.max(this.heldUntil, now)) return;
    this.heldUntil = until; this.notBefore = until + REST_MS;
    this.capture.hold(until - now);
  }
}
