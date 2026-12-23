import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import * as interfacesModule from '../../../engine/src/voice/interfaces.ts';
import { iface, languageOf, lookupTunable } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { reasonOf } from './fixtures/wait.ts';

const REF_REASONS = ['source_view_mismatch', 'decode_error'];

function refuses(change: (ref: Record<string, unknown>) => void, allowed = REF_REASONS): void {
  const ref = structuredClone(makeSourceRef({ kind: 'mic', rate: 48000 })) as unknown as Record<string, unknown>;
  change(ref);
  assert.throws(() => iface.checkSourceRef(ref), (error: unknown) => allowed.includes(reasonOf(error)), 'a malformed source reference must be refused with a stable reason');
}

describe('source references name everything a consumer needs', () => {
  it('accepts a complete processed view reference at 48 kHz and at 16 kHz', () => {
    iface.checkSourceRef(makeSourceRef({ kind: 'mic', rate: 48000 }));
    iface.checkSourceRef(makeSourceRef({ kind: 'remote', rate: 16000, viewKind: 'converted', parentViewId: 'remote:processed:s16le:48000', resamplerDelayFrames: 40 }));
  });

  it('refuses a raw view', () => refuses((ref) => { ref.view_id = 'mic:raw:s16le:48000'; }));
  it('refuses a zero sample rate', () => refuses((ref) => { ref.sample_rate = 0; }));
  it('refuses a format rate that disagrees with the view rate', () => refuses((ref) => { (ref.format as Record<string, unknown>).sample_rate = 16000; }));
  it('refuses a counter beyond the safe integer range', () => refuses((ref) => { ref.capture_epoch = 2 ** 60; }));
  it('refuses a malformed host time', () => refuses((ref) => { (ref.anchor as Record<string, unknown>).host_ns = '12abc'; }));
  it('refuses a host anchor id that does not match instance, epoch and kind', () => refuses((ref) => { ref.host_anchor_id = 'other:9:remote'; }));
  // catches: processing_delay_frames dropped from the check
  it('refuses a reference with no processing delay', () => refuses((ref) => { delete ref.processing_delay_frames; }));
  it('refuses a reference with no anchor', () => refuses((ref) => { delete ref.anchor; }));
  it('refuses a reference with no call id', () => refuses((ref) => { delete ref.call_id; }));
});

describe('ranges are half-open everywhere', () => {
  // catches: one helper treats the end sample as inclusive
  it('converts to an inclusive range once and gives nothing for an empty range', () => {
    assert.deepEqual(iface.closedRange({ first: 5, end_exclusive: 8 }), { first: 5, last: 7 });
    assert.equal(iface.closedRange({ first: 5, end_exclusive: 5 }), null);
  });

  it('measures length as end minus first and treats touching ranges as disjoint', () => {
    assert.equal(iface.rangeLength({ first: 10, end_exclusive: 25 }), 15);
    assert.equal(iface.rangesOverlap({ first: 0, end_exclusive: 10 }, { first: 10, end_exclusive: 20 }), false);
    assert.equal(iface.rangesOverlap({ first: 0, end_exclusive: 11 }, { first: 10, end_exclusive: 20 }), true);
  });

  it('refuses ranges that run backwards, go negative or are not whole numbers', () => {
    assert.throws(() => iface.checkRange({ first: 9, end_exclusive: 3 }));
    assert.throws(() => iface.checkRange({ first: -1, end_exclusive: 3 }));
    assert.throws(() => iface.checkRange({ first: 0.5, end_exclusive: 3 }));
    iface.checkRange({ first: 0, end_exclusive: 0 });
  });

  it('never places a text boundary inside a surrogate pair or a joined emoji', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const text = `a${family}b`;
    const boundaries = iface.graphemeBoundaries(text);
    const inside = new Set(Array.from({ length: family.length - 1 }, (_, i) => i + 2));
    assert.equal(boundaries.some((b) => inside.has(b)), false, 'a boundary fell inside the emoji');
    assert.ok(boundaries.includes(1));
    assert.ok(boundaries.includes(1 + family.length));
  });

  it('keeps a combining mark with its letter', () => {
    const text = 'e\u0301x';
    assert.equal(iface.graphemeBoundaries(text).includes(1), false);
  });
});

describe('every time helper uses the actual view rate', () => {
  // catches: a 16000 literal in one helper
  it('converts samples and milliseconds at 48 kHz', () => {
    assert.equal(iface.samplesToMs(48000, 48000), 1000);
    assert.equal(iface.samplesToMs(144000, 48000), 3000);
    assert.equal(iface.msToSamples(1000, 48000), 48000);
    assert.equal(iface.msToSamples(20, 48000), 960);
  });

  it('converts at 44.1 kHz and 16 kHz', () => {
    assert.equal(iface.samplesToMs(44100, 44100), 1000);
    assert.equal(iface.msToSamples(100, 16000), 1600);
  });

  it('sizes a frame from its encoding and channel count', () => {
    assert.equal(iface.bytesPerFrame({ sample_rate: 48000, channels: 1, encoding: 's16le' }), 2);
    assert.equal(iface.bytesPerFrame({ sample_rate: 48000, channels: 2, encoding: 'f32le' }), 8);
  });

  it('round trips a host time past 2^53 as a decimal string', () => {
    const big = 9_007_199_254_740_993n * 3n;
    assert.equal(iface.formatHostNs(big), big.toString());
    assert.equal(iface.parseHostNs(big.toString()), big);
    assert.throws(() => iface.parseHostNs('12.5'));
  });
});

describe('final identity comes from the provider, never from text', () => {
  const base = { call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1' };

  // catches: identity keyed by a text hash
  it('gives two finals with the same words different keys when their segment indexes differ', () => {
    const first = iface.finalKey({ ...base, provider_segment_index: 0 });
    const second = iface.finalKey({ ...base, provider_segment_index: 1 });
    assert.notEqual(first, second);
    assert.equal(JSON.stringify(JSON.parse(first)), first);
    assert.deepEqual(JSON.parse(first), ['call-1', 'remote', 1, 'session-1', 'segment', 0]);
  });

  it('uses the persisted ordinal for a provider with no segment index', () => {
    assert.deepEqual(JSON.parse(iface.finalKey({ ...base, persisted_final_ordinal: 7 })), ['call-1', 'remote', 1, 'session-1', 'ordinal', 7]);
  });

  it('refuses an identity with both a segment index and an ordinal, or with neither', () => {
    const rejected = (id: object): boolean => { try { iface.finalKey(id); return false; } catch (error) { return reasonOf(error) === 'decode_error'; } };
    assert.equal(rejected({ ...base, provider_segment_index: 1, persisted_final_ordinal: 1 }), true);
    assert.equal(rejected({ ...base }), true);
  });

  it('parses a key back to the identity and names the durable event ids', () => {
    const key = iface.finalKey({ ...base, provider_segment_index: 3 });
    assert.deepEqual(iface.parseFinalKey(key), { ...base, provider_segment_index: 3 });
    assert.equal(iface.sourceEventIdOfFinal(key), `final:${key}`);
    assert.equal(iface.metadataEventId(key, 2), `meta:${key}:2`);
  });
});

describe('language identity keeps the full tag', () => {
  // catches: compare or store by base tag
  it('keeps script and region next to the vendor code', () => {
    assert.equal(languageOf('sr-Cyrl').bcp47, 'sr-Cyrl');
    assert.equal(languageOf('zh-Hant').bcp47, 'zh-Hant');
    assert.equal(languageOf('fil').bcp47, 'fil');
    assert.notEqual(languageOf('sr-Cyrl').bcp47, languageOf('sr-Latn').bcp47);
    for (const code of ['sr-Cyrl', 'zh-Hant', 'fil']) assert.ok(languageOf(code).vendorCode.length > 0);
  });
});

describe('configuration keeps defaults for out-of-range values', () => {
  it('lists a value outside its range in issues and falls back to the default', () => {
    const outside = iface.readTunables({ speech: { scribe: { end_of_turn_threshold: 0.99, vad_silence_threshold_secs: 1.2 } } }, false);
    assert.ok(outside.issues.some((issue) => issue.includes('end_of_turn_threshold')));
    assert.equal(outside.issues.some((issue) => issue.includes('vad_silence_threshold_secs')), false);
    assert.equal(lookupTunable(outside.result, 'speech.scribe.end_of_turn_threshold'), 0.9);
    assert.equal(lookupTunable(outside.result, 'speech.scribe.vad_silence_threshold_secs'), 1.2);
  });

  // catches: the capture section is not read, so the window and the worker keep the built-in control bound capture no longer uses
  it('reads the capture and worker bounds in the ranges capture reads them', () => {
    const read = iface.readTunables({ capture: { control_timeout_ms: 1500, receipts_max: 8, worker_restarts_per_call: 0 }, worker: { call_end_drain_ms: 300 } }, false);
    assert.equal(lookupTunable(read.result, 'capture.control_timeout_ms'), 1500);
    assert.equal(lookupTunable(read.result, 'capture.worker_restarts_per_call'), 0);
    assert.equal(lookupTunable(read.result, 'capture.receipts_max'), 256);
    assert.equal(lookupTunable(read.result, 'worker.call_end_drain_ms'), 5000);
    assert.deepEqual(read.issues.filter((issue) => /capture|worker/.test(issue)).sort(), ['capture.receipts_max', 'worker.call_end_drain_ms']);
  });

  it('honours a vendor URL override only in test mode', () => {
    const config = { speech: { urls: { elevenlabs: 'ws://127.0.0.1:1/x' } } };
    assert.equal(lookupTunable(iface.readTunables(config, true).result, 'speech.urls.elevenlabs'), 'ws://127.0.0.1:1/x');
    assert.notEqual(lookupTunable(iface.readTunables(config, false).result, 'speech.urls.elevenlabs'), 'ws://127.0.0.1:1/x');
  });

  it('plans the Scribe commit profile with the documented defaults', () => {
    const profile = iface.scribeProfile({});
    assert.equal(profile.strategy, 'turn_prediction');
    assert.equal(profile.end_of_turn_threshold, 0.9);
    assert.equal(profile.vad_silence_threshold_secs, 1);
    assert.equal(profile.safeguard_after_ms, 20000);
    assert.equal(profile.safeguard_reply_timeout_ms, 5000);
  });
});

describe('the voice worker socket opens for the installed app', () => {
  // a unix socket path longer than 104 bytes cannot be bound or connected: capture and main would never reach the worker
  it('keeps the worker socket of the installed data folder within the unix socket path limit', () => {
    // the installed data folder of an account with a 20-character name
    const mc = ['', 'Users', 'a'.repeat(20), 'Library', 'Application Support', 'MeetingCopilot'].join('/');
    const paths = (interfacesModule as unknown as { callPaths: { workerSocket(mc: string, callId: string): string } }).callPaths;
    const socket = paths.workerSocket(mc, '01a29aa1-66e6-7c2b-81e5-9100e992c958');
    assert.ok(Buffer.byteLength(socket) < 104, `${socket} is ${Buffer.byteLength(socket)} bytes`);
    assert.notEqual(paths.workerSocket(mc, '01a29aa1-66e6-7c2b-81e5-9100e992c958'), paths.workerSocket(mc, '01a29aa1-66e6-7c2b-81e5-9100e992c959'));
  });
});

describe('the queue of phrases waiting to be heard', () => {
  // catches: the worker gives capture more phrases than it has places for, and the newest is refused
  it('never holds more than capture has places for, with room for a retry', () => {
    const swift = fs.readFileSync(new URL('../../../swift/Sources/copilot-capture/VoicePlayback.swift', import.meta.url), 'utf8');
    const places = Number(/static let slotsPerLane: UInt32 = (\d+)/.exec(swift)?.[1]);
    const given = (interfacesModule as unknown as { DEFAULT_TUNABLES: { voice: { unplayed_parents_per_lane: number } } }).DEFAULT_TUNABLES.voice.unplayed_parents_per_lane;
    assert.ok(places > 0 && given < places, `${given} given, ${places} places`);
  });
});
