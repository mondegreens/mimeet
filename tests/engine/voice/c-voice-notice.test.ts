// The transcript line of the notice to the other side. Failures the person would see: a notice nobody heard kept in the meeting as said,
// the same notice twice after Mimeet restarts, or its text without the language it was said in.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NoticeLines, noticeLine, type NoticeRow } from '../../../engine/src/voice/notice.ts';

const TEXT = 'This call is recorded and translated by an AI voice. Is that okay?';
const told = { type: 'notice', admission_id: 'notice:es:1', target: 'es', text: TEXT };
const unheard = (state: string) => ({ type: 'notice', admission_id: 'notice:es:1', state, reason: 'any' });
function lines(from: NoticeRow[] = []): { rows: NoticeRow[]; notices: NoticeLines } {
  const rows: NoticeRow[] = [], notices = new NoticeLines((row) => rows.push(row), () => 1000);
  for (const row of from) notices.restore(row);
  return { rows, notices };
}

describe('the line of a notice', () => {
  it('names the language and the words in English', () => {
    const { rows, notices } = lines();
    notices.tell(told);
    assert.deepEqual(rows.map((r) => [r.kind, r.who, r.t_ms, r.text]), [['notice', 'Mimeet', 1000, `In Spanish: \u201c${TEXT}\u201d`]]);
  });

  for (const [state, words] of [['unsaid', 'not heard'], ['faulted', 'not heard'], ['cancelled_by_person', 'not heard'], ['partial', 'cut short'], ['uncertain', 'may not have been heard']] as const) {
    it(`says "${words}" after ${state}, in the place of the line written before`, () => {
      const { rows, notices } = lines();
      notices.tell(told); notices.tell(unheard(state));
      assert.equal(rows.length, 2);
      assert.equal(rows[1]!.seg_id, rows[0]!.seg_id);
      assert.equal(rows[1]!.text, `In Spanish (${words}): \u201c${TEXT}\u201d`);
    });
  }

  it('adds nothing when the worker tells it again, also to a main that started anew', () => {
    const first = lines();
    for (let i = 0; i < 2; i++) { first.notices.tell(told); first.notices.tell(unheard('unsaid')); }
    assert.equal(first.rows.length, 2);
    const second = lines(first.rows);
    second.notices.tell(told); second.notices.tell(unheard('unsaid'));
    assert.equal(second.rows.length, 0);
  });

  it('shows the tag when the language has no name', () => assert.match(noticeLine('not a tag', TEXT), /^In not a tag: /));
});
