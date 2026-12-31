// The names list of a prepared meeting, split by what each line may do. Failures a person meets: the translation of every sentence
// that holds a word of the meeting's title comes late and is marked as doubtful; a person's name is translated or misspelt.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { meetingTerms } from '../../../engine/src/voice/meeting-terms.ts';

const split = (lines: string[], title: string, counterparts = '') => meetingTerms(lines, { title, counterparts });

describe('the names list of a prepared meeting', () => {
  // catches: every line is a name
  it('keeps people and organisations as names and gives the words of the title to recognition only', () => {
    assert.deepEqual(split(['Jonas Müller', 'Nordwind', 'Angebot', 'Review'], 'Angebot Review', '[{name: Jonas Müller, org: Nordwind, role: Director}]'),
      { names: ['Jonas Müller', 'Nordwind'], heard: ['Angebot', 'Review'] });
  });
  it('keeps a name that the title holds too', () => {
    assert.deepEqual(split(['Anna', 'Fund', 'Call'], 'Call with Anna from Fund', '[{name: Anna, org: Fund}]'), { names: ['Anna', 'Fund'], heard: ['Call'] });
  });
  it('knows a word of the title by its letters, whatever marks stand around it', () => {
    assert.deepEqual(split(['Budget:', '(Berlin)', 'Q3'], 'Budget  Berlin, Q3'), { names: [], heard: ['Budget:', '(Berlin)', 'Q3'] });
  });
  // catches: only the people of the brief count, and a term written into the list on purpose is lost
  it('keeps a term that somebody wrote into the list and that is not in the title', () => {
    assert.deepEqual(split(['Acme Falcon', 'Planning'], 'Planning'), { names: ['Acme Falcon'], heard: ['Planning'] });
  });
  it('takes a list without a brief as names', () => { assert.deepEqual(split(['Acme Falcon'], ''), { names: ['Acme Falcon'], heard: [] }); });
});
