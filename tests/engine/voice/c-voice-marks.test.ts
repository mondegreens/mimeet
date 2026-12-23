import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { VoiceMarks } from '../../../engine/src/voice/marks.ts';
import { voiceReasonText, VOICE_REASON_FALLBACK } from '../../../engine/src/keys/capabilities.ts';

const FINAL = '["call-1","remote",1,"s","segment",1]';
const unsaid = (id: string, state: 'unsaid' | 'faulted' | 'partial' | 'uncertain') => ({ lane: 'listen' as const, admission_id: id, final_ids: [FINAL], reason: 'translation_timeout', state });

describe('the mark a line carries when its translation was not heard, or may be wrong', () => {
  it('names the transcript line, what happened to it, and what can be played again', () => {
    const marks = new VoiceMarks(() => 5);
    assert.deepEqual(marks.unsaid(unsaid('a', 'faulted')), { lane: 'listen', admission_id: 'a', seg_ids: [`final:${FINAL}`], mark: 'not_heard', reason: 'translation_timeout', at: 5 });
    assert.equal(marks.unsaid(unsaid('b', 'partial')).mark, 'cut_short');
    assert.equal(marks.unsaid(unsaid('c', 'uncertain')).mark, 'maybe_heard');
  });

  it('a doubtful number has nothing to play again, and says why in words', () => {
    const mark = new VoiceMarks().doubt({ lane: 'speak', final_ids: [FINAL], doubt: 'numbers' })!;
    assert.equal(mark.mark, 'numbers');
    assert.equal(mark.admission_id, null);
    for (const reason of [mark.reason, 'translation_doubt_names', 'worker_restarted', 'call_end']) assert.notEqual(voiceReasonText(reason), VOICE_REASON_FALLBACK);
  });

  it('goes when the phrase is played again, and a window opened later sees only what still stands', () => {
    const marks = new VoiceMarks();
    marks.unsaid(unsaid('a', 'unsaid')); marks.unsaid(unsaid('b', 'unsaid'));
    assert.deepEqual(marks.replayed({ lane: 'listen', admission_id: 'a' }).map((m) => m.mark), [null]);
    assert.deepEqual(marks.replayed({ lane: 'listen', admission_id: 'a' }), []);
    assert.deepEqual(marks.all().map((m) => m.admission_id), ['b']);
    marks.clear();
    assert.deepEqual(marks.all(), []);
  });

  it('a doubtful number that was not heard is still marked doubtful once it is played again', () => {
    const marks = new VoiceMarks();
    const doubt = { lane: 'listen' as const, final_ids: [FINAL], doubt: 'numbers' as const };
    assert.equal(marks.doubt(doubt)?.mark, 'numbers');
    marks.unsaid(unsaid('a', 'faulted'));
    assert.deepEqual(marks.all().map((m) => m.mark), ['numbers', 'not_heard'], 'a window opened now shows the last one named for the line');
    assert.equal(marks.doubt(doubt), null, 'a doubt never hides that the line was not heard');
    assert.deepEqual(marks.replayed({ lane: 'listen', admission_id: 'a' }).map((m) => m.mark), [null, 'numbers']);
    assert.deepEqual(marks.all().map((m) => m.mark), ['numbers']);
    assert.equal(marks.doubt(doubt), null, 'told again after main reconnects, it changes nothing');
  });

  it('keeps a bounded number of marks in a long call', () => {
    const marks = new VoiceMarks();
    for (let i = 0; i < 5000; i++) marks.unsaid(unsaid(`a${i}`, 'unsaid'));
    assert.equal(marks.all().length, 200);
  });
});
