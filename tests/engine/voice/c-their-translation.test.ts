// The other side's own app may translate them too, and nothing announces it. Failures a person meets: they hear every phrase twice, from that
// app and from the voice here; or a word that only a voice sounded over is heard by nobody.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TheirTranslation } from '../../../engine/src/voice/their-translation.ts';

const OURS = ['we will all go home now', 'tomorrow we will talk about the rest of it'];
/** Their words come one by one, some of them under a voice. */
function comes(t: TheirTranslation, text: string, under: (word: number) => boolean = () => false): void {
  const words = text.split(' ');
  for (const i of words.keys()) { const open = words.slice(0, i + 1).join(' '); t.tells(open, OURS); t.speaks(open, !under(i)); }
}

describe('what their own app says', () => {
  // catches: only a whole phrase of four words tells of their app
  it('is known from a short phrase that is all of a translation', () => {
    const t = new TheirTranslation();
    assert.equal(t.said('yes gladly', false, ['yes gladly'], 1), '');
    assert.equal(t.comes, true);
  });
  // catches: one word that somebody says in the listener's language is an app
  it('is not known from one word, nor from other words', () => {
    const t = new TheirTranslation();
    assert.equal(t.said('yes', false, ['yes'], 1), 'yes');
    comes(t, 'perhaps nobody here has ever been in Paris');
    assert.equal(t.said('perhaps nobody here has ever been in Paris', false, OURS, 2), 'perhaps nobody here has ever been in Paris');
    assert.equal(t.comes, false);
  });
  // catches: a phrase of theirs is compared only when it ends, and their app that translates sooner is not known by it
  it('is known by a phrase whose translation is ready here only after theirs', () => {
    const t = new TheirTranslation();
    t.said('we will all go home now', false, ['good morning'], 1);
    t.tells('wir', ['good morning']);
    assert.equal(t.comes, false);
    t.tells('wir reden', ['good morning', 'we will all go home now']);
    assert.equal(t.comes, true);
  });
  // catches: letters of a language without spaces are counted as words, and a few common ones make an app
  it('needs as much of a language that writes without spaces', () => {
    const t = new TheirTranslation(), ours = ['我们明天再谈剩下的事情'];
    t.tells('我们明天再谈', ours);
    assert.equal(t.comes, false);
    assert.equal(t.said('我们明天再谈剩下的事情', false, ours, 1), '');
    assert.equal(t.comes, true);
  });
  // catches: the whole open phrase is compared, and words before it that nobody translated here hide the app until the end
  it('is known before its phrase has ended, although the beginning is of words that were not heard here', () => {
    const t = new TheirTranslation();
    comes(t, 'something nobody translated came first and tomorrow we will talk about the rest');
    assert.equal(t.comes, true);
  });
  // catches: a phrase with one missed word is said again from that word to its end
  it('is said again only where a voice sounded over it and nothing here said it', () => {
    const t = new TheirTranslation();
    t.said('yes gladly', false, ['yes gladly'], 1);
    const text = 'then bring your brother along because my sister wants to see him again soon';
    comes(t, text, (word) => word === 2 || word === 3);
    assert.equal(t.said(text, false, OURS, 2), 'your brother');
  });
  // catches: a phrase with a word under a voice is taken for heard
  it('leaves no word out that was heard by nobody', () => {
    const t = new TheirTranslation();
    t.said('yes gladly', false, ['yes gladly'], 1);
    const text = 'the doctor comes on Thursday';
    comes(t, text, () => true);
    assert.equal(t.said(text, false, OURS, 2), text);
  });
  // catches: words that stand anywhere in the last translations count as said, and a phrase of common words is heard by nobody
  it('does not take the same words in another phrase for what was said here', () => {
    const t = new TheirTranslation(), spread = ['we will all go home now', 'the talk about it was good', 'tomorrow the rest of us comes', 'and what about your home'];
    t.said('yes gladly', false, ['yes gladly'], 1);
    const text = 'the rest will talk about home now';
    comes(t, text, () => true);
    assert.equal(t.said(text, false, spread, 2), text);
  });
  // catches: the last word is let go with the words before it that were said here
  it('says the end that nobody heard after words that were said here', () => {
    const t = new TheirTranslation();
    t.said('yes gladly', false, ['yes gladly'], 1);
    const text = 'we will all go home now and never return to Paris';
    comes(t, text, () => true);
    assert.equal(t.said(text, false, OURS, 2), 'and never return to Paris');
  });
  // catches: words of their app between the person's own are looked for once more, and the phrase is said again seconds later
  it('counts what it said between two words of the person', () => {
    const t = new TheirTranslation();
    comes(t, 'home now and never return');
    assert.equal(t.holds('we will all go home now and never return', 'wir we will gehen all go nach Hause jetzt', 0), true);
    assert.equal(t.holds('we will all go home now', 'wir gehen jetzt alle nach Hause', 0), false);
  });
  // catches: only a long rest counts without the words of the source, so a short phrase that began with a word of their app is said twice
  it('leaves a short phrase to their app that began with a word of its translation', () => {
    const t = new TheirTranslation();
    comes(t, 'your brother');
    assert.equal(t.holds('bring your brother', 'bring deinen Bruder', 0), true);
  });
  // catches: of a phrase of names and numbers one small word is left to compare, any phrase holds it, and nobody hears the names
  it('does not take a phrase of names and numbers for said by one small word of it', () => {
    const t = new TheirTranslation();
    comes(t, 'she lives in the old town');
    assert.equal(t.holds('Anna Berg in Berlin 2026', 'Anna Berg u Berlin 2026', 0), false);
  });
});
