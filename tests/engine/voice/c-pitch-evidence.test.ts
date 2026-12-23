// Pitch evidence for an Automatic stock voice. Failures a person would hear: the translation of a higher voice spoken by the lower
// stock voice (or the reverse), for the whole call when the first seconds held someone else, or a voice that switches with every speaker.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PitchEvidence, pitchFrames } from '../../../engine/src/voice/pitch-evidence.ts';

/** A voiced tone with one harmonic, as 16-bit mono at `rate`. */
function tone(hz: number, seconds: number, rate = 48000, amplitude = 8000): Int16Array {
  const out = new Int16Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    out[i] = Math.round(amplitude * (0.7 * Math.sin(2 * Math.PI * hz * t) + 0.3 * Math.sin(4 * Math.PI * hz * t)));
  }
  return out;
}
/** Feeds audio the way the source path does: 100 ms chunks. */
function feed(evidence: PitchEvidence, pcm: Int16Array, rate = 48000): void {
  const chunk = rate / 10;
  for (let at = 0; at < pcm.length; at += chunk) evidence.add(pcm.subarray(at, Math.min(pcm.length, at + chunk)), rate);
}

describe('pitch of voiced frames', () => {
  // catches: the octave check is removed, so a voice reads an octave low
  it('measures a voiced tone within a tenth of its pitch', () => {
    for (const hz of [110, 220]) {
      const frames = pitchFrames(tone(hz, 0.5, 8000));
      assert.ok(frames.length > 10, `${hz} Hz gave ${frames.length} voiced frames`);
      const sorted = [...frames].sort((a, b) => a - b), mid = sorted[Math.floor(sorted.length / 2)]!;
      assert.ok(Math.abs(mid - hz) / hz < 0.1, `${hz} Hz measured as ${mid.toFixed(1)} Hz`);
    }
  });

  // catches: silence or a masked interval counts as voiced
  it('finds no voiced frame in silence', () => {
    assert.deepEqual(pitchFrames(new Int16Array(8000)), []);
  });
});

describe('the Automatic voice follows the lane\'s own source', () => {
  // catches: the split is inverted or the evidence ignored
  it('chooses the higher stock voice for a higher voice and the lower one for a lower voice', () => {
    const higher = new PitchEvidence(), lower = new PitchEvidence();
    feed(higher, tone(220, 2));
    feed(lower, tone(110, 2));
    assert.equal(higher.preset, 'higher');
    assert.equal(lower.preset, 'lower');
  });

  // catches: a choice is made from silence
  it('makes no choice from silence', () => {
    const evidence = new PitchEvidence();
    feed(evidence, new Int16Array(48000 * 2));
    assert.equal(evidence.preset, null);
  });

  // catches: a fixed 48 kHz rate is assumed
  it('reaches the same choice at 16 kHz and 44.1 kHz', () => {
    for (const rate of [16000, 44100]) {
      const evidence = new PitchEvidence();
      feed(evidence, tone(220, 2, rate), rate);
      assert.equal(evidence.preset, 'higher', `${rate} Hz`);
    }
  });

  // catches: every new speaker changes the voice
  it('keeps one voice when somebody else says something short', () => {
    const evidence = new PitchEvidence();
    feed(evidence, tone(110, 6));
    feed(evidence, tone(230, 3));
    assert.equal(evidence.preset, 'lower');
  });

  // the first seconds of a lane may hold another person's voice: the lane's own speaker would then get the wrong voice for the whole call
  // catches: the choice is locked after the first seconds
  it('corrects a first choice made on somebody else\'s voice', () => {
    const evidence = new PitchEvidence();
    feed(evidence, tone(110, 3.5));
    assert.equal(evidence.preset, 'lower');
    feed(evidence, tone(230, 8));
    assert.equal(evidence.preset, 'higher');
  });

  // catches: evidence from the whole call outweighs the person speaking now without limit
  it('still follows a new speaker late in a long call', () => {
    const evidence = new PitchEvidence();
    for (let i = 0; i < 40; i++) feed(evidence, tone(110, 10, 16000), 16000);
    for (let i = 0; i < 40; i++) feed(evidence, tone(230, 10, 16000), 16000);
    assert.equal(evidence.preset, 'higher');
  });
});
