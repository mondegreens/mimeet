import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import { carries } from './fixtures/ctl-shapes.ts';

const attach = (await import('../../../engine/src/attach/attach.ts')) as Record<string, unknown>;
type Mapped = Record<string, unknown> | null;
function windowCommand(command: Record<string, unknown>): Mapped {
  const mapper = attach.windowCommand;
  if (typeof mapper !== 'function') throw new Error('attach does not export windowCommand');
  return mapper(command) as Mapped;
}

/** A mapped command is `{request: {cmd, args}}` for capture, or `{refused, cmd}` naming the refused window command. */
const nameOf = (mapped: Mapped): unknown => field(mapped, 'request', 'cmd');
const argsOf = (mapped: Mapped): unknown => field(mapped, 'request', 'args');

function assertRequest(mapped: Mapped, name: string, args: Record<string, unknown>): void {
  assert.notEqual(mapped, null, `the window command must map to ${name}`);
  assert.equal(nameOf(mapped), name);
  assert.deepEqual(argsOf(mapped), args);
}

function assertRefusedAsDecodeError(command: Record<string, unknown>): void {
  const mapped = windowCommand(command);
  assert.notEqual(mapped, null, `${JSON.stringify(command)} is a voice command and must not be passed on to the engine`);
  assert.ok(carries(mapped, 'decode_error'), `${JSON.stringify(command)} must be refused as decode_error, got ${JSON.stringify(mapped)}`);
  assert.equal(field(mapped, 'request'), undefined, 'a refusal must not carry a request');
}

describe('window commands become capture requests', () => {
  // catches: Own is sent to the engine or mapped to a target change
  it('maps Own to the own request with no arguments', () => {
    assertRequest(windowCommand({ cmd: 'voice_out', value: 'own' }), 'voice_own', {});
  });

  // catches: the target language is shortened to its base, or left out
  it('maps a Speak target to a speak request that keeps the full tag', () => {
    assertRequest(windowCommand({ cmd: 'voice_out', value: 'english', target_lang: 'zh-Hant' }), 'voice_speak', { target: 'zh-Hant' });
    assertRequest(windowCommand({ cmd: 'voice_out', value: 'english', target_lang: 'sr-Cyrl' }), 'voice_speak', { target: 'sr-Cyrl' });
  });

  // catches: Listen on and Listen off are swapped, or off loses its lane
  it('maps Listen on to a listen request and Listen off to an off request for the listen lane', () => {
    assertRequest(windowCommand({ cmd: 'voice_out_listen', reverse: true, listen_lang: 'uk' }), 'voice_listen', { target: 'uk' });
    assertRequest(windowCommand({ cmd: 'voice_out_listen', reverse: false }), 'voice_off', { lane: 'listen' });
  });

  // catches: a held key and a released key are both mapped to press
  it('maps key down and key up to a press and a release', () => {
    assertRequest(windowCommand({ cmd: 'ptt_start' }), 'voice_ptt', { on: true });
    assertRequest(windowCommand({ cmd: 'ptt_release' }), 'voice_ptt', { on: false });
    assertRequest(windowCommand({ cmd: 'ptt', state: 'down' }), 'voice_ptt', { on: true });
    assertRequest(windowCommand({ cmd: 'ptt', state: 'up' }), 'voice_ptt', { on: false });
  });

  // catches: Recording Off goes to the engine
  it('maps Recording Off to the privacy stop', () => {
    assertRequest(windowCommand({ cmd: 'recording_stop' }), 'recording_stop', {});
  });

  // catches: the slider moves and nothing changes, silence is taken for a missing value, or one voice's volume goes to the other
  it('maps the volume of a live voice to a request for its lane, silence included', () => {
    for (const lane of ['speak', 'listen']) for (const volume of [0, 0.35, 1])
      assertRequest(windowCommand({ cmd: 'voice_live_volume', lane, volume }), 'voice_live_volume', { lane, volume });
  });

  // catches: replay loses its lane or its interval
  it('maps Replay to a replay request with its lane and interval', () => {
    assertRequest(windowCommand({ cmd: 'voice_replay', lane: 'listen', interval_id: 'unit-9' }), 'voice_replay', { lane: 'listen', interval_id: 'unit-9' });
  });

  // catches: only the cmd field is read
  it('reads the command from the name field as well as the cmd field', () => {
    assertRequest(windowCommand({ name: 'voice_out', value: 'own' }), 'voice_own', {});
    assertRequest(windowCommand({ name: 'ptt_release' }), 'voice_ptt', { on: false });
    assertRequest(windowCommand({ name: 'recording_stop' }), 'recording_stop', {});
  });
});

describe('a voice command with something missing is refused, never guessed', () => {
  // catches: a missing target becomes English or the base language
  it('refuses a Speak target with no language', () => {
    assertRefusedAsDecodeError({ cmd: 'voice_out', value: 'english' });
    assertRefusedAsDecodeError({ cmd: 'voice_out', value: 'english', target_lang: '' });
  });

  // catches: Listen on without a language starts Listen in a default language
  it('refuses Listen on with no language', () => {
    assertRefusedAsDecodeError({ cmd: 'voice_out_listen', reverse: true });
  });

  // catches: a volume that is no volume is sent on and heard as a blast, or one with no lane sends the person's own voice to the others
  it('refuses a volume that is missing, outside its range or for no lane', () => {
    for (const volume of [undefined, '0.5', -0.1, 1.1, Number.NaN]) assertRefusedAsDecodeError({ cmd: 'voice_live_volume', lane: 'listen', volume });
    for (const lane of [undefined, 'both']) assertRefusedAsDecodeError({ cmd: 'voice_live_volume', lane, volume: 0.5 });
  });

  // catches: Replay without its lane or interval is sent on
  it('refuses Replay with no lane, no interval or a lane that does not exist', () => {
    assertRefusedAsDecodeError({ cmd: 'voice_replay', interval_id: 'unit-9' });
    assertRefusedAsDecodeError({ cmd: 'voice_replay', lane: 'listen' });
    assertRefusedAsDecodeError({ cmd: 'voice_replay', lane: 'sideways', interval_id: 'unit-9' });
  });
});

describe('only voice commands are taken out of the engine path', () => {
  // catches: every command is claimed by the voice path, so the engine never sees Ask or Catch me up
  it('leaves engine commands alone', () => {
    for (const command of [{ cmd: 'ask', text: 'what did we agree?' }, { cmd: 'catch_up' }, { cmd: 'help_on' }, { name: 'ask', args: { text: 'x' } }, { cmd: 'unknown_thing' }]) {
      assert.equal(windowCommand(command), null, `${JSON.stringify(command)} belongs to the engine`);
    }
  });

  // catches: some voice command still falls through to the engine, which may be down
  it('claims every voice command, so none depends on the engine', () => {
    const voiceCommands = [
      { cmd: 'voice_out', value: 'own' }, { cmd: 'voice_out', value: 'english', target_lang: 'de' },
      { cmd: 'voice_out_listen', reverse: true, listen_lang: 'de' }, { cmd: 'voice_out_listen', reverse: false },
      { cmd: 'ptt_start' }, { cmd: 'ptt_release' }, { cmd: 'ptt', state: 'down' }, { cmd: 'recording_stop' },
      { cmd: 'voice_replay', lane: 'speak', interval_id: 'unit-1' }, { cmd: 'voice_live_volume', lane: 'speak', volume: 0 },
    ];
    for (const command of voiceCommands) assert.notEqual(windowCommand(command), null, `${JSON.stringify(command)} must not go to the engine`);
  });
});

describe('the child binds controls only to an identity capture really named', () => {
  const identityOf = (m: Record<string, unknown>): unknown => {
    const read = attach.envelopeIdentity;
    if (typeof read !== 'function') throw new Error('attach does not export envelopeIdentity');
    return read(m);
  };

  // catches: a missing capture instance is read as an empty one, so every queued control binds to it and later goes stale
  it('reads the call and capture instance of a well-formed envelope, a call of null included', () => {
    assert.deepEqual(identityOf({ type: 'voice_control', call_id: 'call-1', capture_instance: 'cap-1' }), { call_id: 'call-1', capture_instance: 'cap-1' });
    assert.deepEqual(identityOf({ type: 'voice_control', call_id: null, capture_instance: 'cap-1' }), { call_id: null, capture_instance: 'cap-1' });
  });

  it('names no identity for an envelope without a capture instance or with a malformed call', () => {
    for (const m of [{ call_id: 'call-1' }, { call_id: 'call-1', capture_instance: '' }, { call_id: 7, capture_instance: 'cap-1' }, { call_id: '', capture_instance: 'cap-1' }]) {
      assert.equal(identityOf(m), null, JSON.stringify(m));
    }
  });
});
