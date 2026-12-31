import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { makeSpeechView, receiveInView, type SpeechViewHandle } from './fixtures/engine-shapes.ts';
import { mainWritesLocalFinals, SpeechView } from '../../../engine/src/voice/source-view.ts';
import { HeardScripts } from '../../../engine/src/voice/non-speech.ts';
import { iface } from './fixtures/engine-shapes.ts';
import { makeSourceRef } from './fixtures/pcm.ts';
import { field, makeTempDir, removeDir } from './fixtures/wait.ts';

let dir = '';
let handle: SpeechViewHandle;

beforeEach(() => {
  dir = makeTempDir('voiceview');
  handle = makeSpeechView(dir);
});

afterEach(() => {
  handle.ring.close();
  removeDir(dir);
});

function finalEvent(index: number, text: string, provider = 'elevenlabs'): Record<string, unknown> {
  const id = { call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: index };
  const key = iface.finalKey(id);
  return {
    kind: 'final',
    final: {
      id, source_event_id: `final:${key}`, immutable_text: text, source_ref: makeSourceRef({ kind: 'remote', rate: 16000 }), timing: { state: 'pending' },
      language: { state: 'unknown' }, provider, owner_id: 'owner-1', commit_cause: 'turn_prediction',
    },
  };
}

function metadataEvent(index: number, revision: number): Record<string, unknown> {
  const key = iface.finalKey({ call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: index });
  return { kind: 'metadata', revision: { final: key, revision, kind: 'timestamps', words: [{ text: 'yes', start_frame: 0, end_frame: 4800, type: 'word', speaker_id: null, logprob: null }], received_host_ns: '1000000000', source_event_id: `meta:${key}:${revision}` } };
}

describe('main keeps every final and updates a line instead of repeating it', () => {
  // catches: twins heuristic merges a repeated reply
  it('persists two identical replies as two lines with different identities', () => {
    receiveInView(handle, finalEvent(0, 'yes'), 1);
    receiveInView(handle, finalEvent(1, 'yes'), 2);
    const lines = handle.tape.named('persist_final');
    assert.equal(lines.length, 2);
    assert.notEqual(field(lines[0], 'source_event_id'), field(lines[1], 'source_event_id'));
  });

  // catches: a hum the recognizer wrote in a writing system nobody here uses is shown as a line, or comes back with its revision
  it('leaves out a stray sound and its revision, and keeps the next real line', () => {
    for (let i = 0; i < 20; i++) receiveInView(handle, finalEvent(i, `line ${i} about the plan`), i + 1);
    receiveInView(handle, finalEvent(20, 'बाद।'), 21);
    receiveInView(handle, metadataEvent(20, 1), 22);
    receiveInView(handle, finalEvent(21, 'yes'), 23);
    assert.equal(handle.tape.count('persist_final'), 21);
    assert.equal(handle.tape.count('persist_metadata'), 0);
  });

  // catches: a new id per revision
  it('updates the same line when a metadata revision arrives', () => {
    receiveInView(handle, finalEvent(0, 'yes'), 1);
    receiveInView(handle, metadataEvent(0, 1), 2);
    assert.equal(handle.tape.count('persist_final'), 1);
    assert.equal(handle.tape.count('persist_metadata'), 1);
    // the revision lands on the line itself (its projection cursor moves to the revision's), not on an orphan record
    const line = (handle.store as { list(channel: string): { projection_cursor?: number; text: string }[] }).list('remote')[0]!;
    assert.equal(line.projection_cursor, 2);
    assert.equal(line.text, 'yes');
  });

  // catches: a cloud fragment erases the rest of a local record
  it('keeps a local record when a small cloud final overlaps it', () => {
    receiveInView(handle, finalEvent(0, 'we agree on the plan and the date', 'local'), 1);
    receiveInView(handle, finalEvent(1, 'the plan'), 2);
    assert.equal(handle.tape.count('persist_final'), 2);
    assert.equal(handle.tape.named('persist_final').some((line) => String(field(line, 'text') ?? field(line, 'immutable_text')).includes('we agree on the plan and the date')), true);
    // what the window and the notes read later is the store, not the persist event: the local line keeps its words there too
    const kept = (handle.store as { list(channel: string): { source: string; text: string }[] }).list('remote').filter((line) => line.source === 'local');
    assert.deepEqual(kept.map((line) => line.text), ['we agree on the plan and the date']);
  });

  it('does not admit a final that an earlier correction interval lists', () => {
    const first = finalEvent(0, 'maybe');
    const key = iface.finalKey({ call_id: 'call-1', source_kind: 'remote', source_generation: 1, provider_session: 'session-1', provider_segment_index: 0 });
    receiveInView(handle, { kind: 'correction_interval', source_kind: 'remote', interval: { first: 0, end_exclusive: 4800 }, reason: 'unalignable', final_ids: [key], source_event_id: 'correction:remote:1:0:4800' }, 1);
    receiveInView(handle, first, 2);
    const line = handle.tape.named('final')[0] ?? handle.tape.named('persist_final')[0];
    assert.equal(field(line, 'admitted'), false);
  });
});

describe('local speech finals have one writer', () => {
  // catches: main writes the local speech service's finals even when the worker's views carry every channel, doubling each line
  it('leaves local finals to the worker once every channel is a worker view', () => {
    const view = handle.view as object;
    assert.equal(mainWritesLocalFinals([view, view]), false);
    assert.equal(mainWritesLocalFinals([view, {}]), true);
  });
});

describe('the recognizer a translation asked for', () => {
  // Failure a person meets: every line of a translated side is marked as written by the backup, as if something had failed.
  // catches: only the saved recognizer counts as the side's own
  it('carries the side as its own, and as the backup when nothing asked for it', () => {
    const view = new SpeechView({ channel: 'remote', callId: 'call-1', preferred: 'elevenlabs', scripts: new HeardScripts() }, { sourceMap: null, position: 0 } as never, handle.store as never);
    view.chose('soniox', true); view.recovered('soniox');
    assert.equal(view.router.active, 'primary');
    view.chose('soniox', false); view.recovered('soniox');
    assert.equal(view.router.active, 'standby');
  });
});
