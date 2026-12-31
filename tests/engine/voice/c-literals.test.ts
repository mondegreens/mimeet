import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as literals from '../../../engine/src/voice/literals.ts';
import { constant, exported, refusalOf } from './fixtures/bind.ts';
import { field } from './fixtures/wait.ts';

type Span = Record<string, unknown>;

const CONTROLS = ['[', ']', '<', '>', '{', '}', '/'];
const LABELS: Record<string, string> = { '[': 'open bracket', ']': 'close bracket', '<': 'less than', '>': 'greater than', '{': 'open brace', '}': 'close brace', '/': 'slash' };
const FINAL_IDS = ['["call-1","mic","segment","s1",1]'];

function spans(text: string): Span[] {
  return exported(literals, 'tokenizeControls')(text) as Span[];
}

function spanText(span: Span, source: string): string {
  const direct = span.text ?? span.value;
  if (typeof direct === 'string') return direct;
  const range = (span.utf16 ?? span.range) as { first: number; end_exclusive: number };
  return source.slice(range.first, range.end_exclusive);
}

function labelsFor(text: string): Record<string, string> {
  return Object.fromEntries([...new Set([...text].filter((character) => CONTROLS.includes(character)))].map((character) => [character, LABELS[character]]));
}

function represent(text: string, labels: Record<string, string> = labelsFor(text)): Record<string, unknown> {
  return exported(literals, 'speechRepresentation')(text, FINAL_IDS, 3, labels) as Record<string, unknown>;
}

function parts(text: string, max: number, locale = 'en'): string[] {
  const result = exported(literals, 'splitAtBoundaries')(text, max, locale) as unknown[];
  return result.map((part) => (typeof part === 'string' ? part : String(field(part, 'text'))));
}

function scalarCount(text: string): number {
  return [...text].length;
}

describe('control characters are tokenized into immutable literal and delimiter spans', () => {
  it('names every control character the speech guard must neutralise', () => {
    const controls = constant<unknown>(literals, 'CONTROL_CHARACTERS');
    const listed = typeof controls === 'string' ? [...controls] : Array.isArray(controls) ? controls.map(String) : [...(controls as Set<string>)];
    for (const character of CONTROLS) assert.ok(listed.includes(character), `${character} is a control character`);
  });

  it('covers every character exactly once and puts each control character alone in a delimiter span', () => {
    const text = 'see [laughs] <b>ok</b> /ˈtest/ {x} done';
    const result = spans(text);
    assert.equal(result.map((span) => spanText(span, text)).join(''), text);
    for (const span of result) {
      const content = spanText(span, text);
      if (span.kind === 'delimiter') assert.ok(content.length === 1 && CONTROLS.includes(content), `delimiter span ${content}`);
      else assert.ok(![...content].some((character) => CONTROLS.includes(character)), `verbatim span ${content}`);
    }
  });

  // catches: the representation map keeps only UTF-16 offsets, so a grapheme can be split
  it('keeps a grapheme range beside each utf16 range for text with emoji and combining marks', () => {
    const text = 'a👨‍👩‍👧‍👦 [é] é';
    assert.equal(spans(text).map((span) => spanText(span, text)).join(''), text);
    const map = represent(text).representation_map as { target: Span; speech: Span; kind: string }[];
    assert.ok(map.every((entry) => entry.target.grapheme !== undefined && entry.speech.grapheme !== undefined), 'every range carries a grapheme range');
    // "a", the joined family and a space are three graphemes, so the bracket is grapheme 3 although it is UTF-16 offset 13
    const bracket = map.find((entry) => entry.kind === 'delimiter')!;
    assert.deepEqual(bracket.target.grapheme, { first: 3, end_exclusive: 4 });
  });

  it('needs labels only for text that holds a control character', () => {
    assert.equal(exported(literals, 'needsLabels')('Meet at 14:30, okay?'), false);
    assert.equal(exported(literals, 'needsLabels')('Meet [here]'), true);
    for (const character of CONTROLS) assert.equal(exported(literals, 'needsLabels')(`a ${character} b`), true, `${character} needs a spoken label`);
  });
});

describe('speech text is the verbatim text with each delimiter replaced by its spoken label', () => {
  it('leaves ordinary text unchanged as one verbatim span', () => {
    const result = represent('We meet at 14:30, okay?');
    assert.equal(result.target_text, 'We meet at 14:30, okay?');
    assert.equal(result.speech_text, 'We meet at 14:30, okay?');
    const map = result.representation_map as Span[];
    assert.equal(map.length, 1);
    assert.equal(map[0].kind, 'verbatim');
  });

  for (const [label, text] of [
    ['a bracket tag', 'We meet at 14:30, okay? [laughs]'],
    ['a slash-quoted phonetic spelling', 'Say /ˈtest/ slowly'],
    ['a markup tag', 'Use <speak>hello</speak> here'],
    ['braces', 'The set {a, b} is small'],
  ] as [string, string][]) {
    it(`speaks ${label} as words and keeps the target text unchanged`, () => {
      const result = represent(text);
      assert.equal(result.target_text, text);
      const speech = String(result.speech_text);
      assert.ok(![...speech].some((character) => CONTROLS.includes(character)), `no control character survives in "${speech}"`);
      for (const character of new Set([...text].filter((c) => CONTROLS.includes(c)))) assert.ok(speech.includes(LABELS[character]), `${character} is spoken as ${LABELS[character]}`);
      assert.deepEqual(result.source_final_ids, FINAL_IDS);
      assert.equal(result.representation_version, 3);
    });
  }

  it('keeps the words inside a quoted tag as spoken literal content', () => {
    const speech = String(represent('Please [whispers] listen').speech_text);
    assert.match(speech, /whispers/);
    assert.match(speech, /listen/);
  });

  it('speaks an unmatched opening delimiter literally and keeps the rest of the sentence', () => {
    const speech = String(represent('Wait [maybe later and more words').speech_text);
    assert.match(speech, /open bracket/);
    assert.match(speech, /maybe later and more words/);
  });

  it('maps every character of both texts exactly once with adjacent ranges', () => {
    const text = 'a [b] c';
    const result = represent(text);
    const map = result.representation_map as { target: { utf16: { first: number; end_exclusive: number } }; speech: { utf16: { first: number; end_exclusive: number } } }[];
    let target = 0;
    let speech = 0;
    for (const entry of map) {
      assert.equal(entry.target.utf16.first, target);
      assert.equal(entry.speech.utf16.first, speech);
      target = entry.target.utf16.end_exclusive;
      speech = entry.speech.utf16.end_exclusive;
    }
    assert.equal(target, text.length);
    assert.equal(speech, String(result.speech_text).length);
  });

  for (const [label, text, labels] of [
    ['a delimiter with no label', 'a [b] c', { '[': 'open bracket' }],
    ['a label for a delimiter the text does not hold', 'a b c', { '[': 'open bracket' }],
    ['a label that holds markup', 'a [b', { '[': '<open>' }],
    ['a label that holds a bracket', 'a [b', { '[': 'open [bracket' }],
    ['a label that holds a slash', 'a [b', { '[': 'open/bracket' }],
  ] as [string, string, Record<string, string>][]) {
    it(`refuses ${label}`, () => {
      const outcome = refusalOf(() => represent(text, labels));
      assert.ok(outcome !== null, 'refused');
      assert.match(outcome, /literal_check_failed|refused/);
    });
  }
});

describe('one word said several times in a row is spoken in one breath', () => {
  for (const [label, target, speech] of [
    ['a row of short answers', 'Да. Да. Да. Ну, у тебя много всего происходило.', 'Да, Да, Да. Ну, у тебя много всего происходило.'],
    ['a row whose words differ in their first letter only', 'Yes, yes. Yes. Yes.', 'Yes, yes, Yes, Yes.'],
    ['a word of one letter', 'И. И. И.', 'И, И, И.'],
    ['a script with its own full stop', '是。是。是。', '是，是，是。'],
  ] as [string, string, string][]) it(`keeps every word of ${label}, without a sentence's pause between them`, () => {
    const result = represent(target);
    assert.equal(result.speech_text, speech);
    assert.equal(result.target_text, target, 'the text a person reads stays as it was translated');
    assert.deepEqual((result.representation_map as { kind: string }[]).map((entry) => entry.kind), ['spoken_form']);
  });
  for (const text of ['Да. Нет. Да.', 'Да? Да! Да...', 'J. J. Abrams called.', 'He read A. A. Milne.', 'И. И. Иванов', 'It costs 5. 5. 5 again', 'That is it. It is late.', 'I know. Nowhere. Now.'])
    it(`leaves "${text}" alone`, () => { assert.equal(represent(text).speech_text, text); });
});

describe('a translation is doubted when it changed a number or a glossary term, never for writing it another way', () => {
  const doubt = (source: string, target: string, glossary: string[] = []): string | null =>
    (exported(literals, 'literalDoubt') as (s: string, t: string, g: string[]) => string | null)(source, target, glossary);

  for (const [label, source, target] of [
    ['the same digits', 'Встречаемся в 14:30, 03/04 и 2026-12-21', 'We meet at 14:30, 03/04 and 2026-12-21'],
    ['a thousands separator of another language', 'Это стоит 1 000 рублей', 'It costs 1,000 roubles'],
    ['a dropped thousands separator', 'Цена 1,234.50', 'The price is 1234.50'],
    ['a decimal comma written as a point', 'Рост 1,5 процента', 'A growth of 1.5 percent'],
    ['German grouping and decimals', 'Das kostet 1.234,50 Euro', 'It costs 1,234.50 euros'],
    ['a Swiss apostrophe', "Es sind 12'000 Leute", 'There are 12,000 people'],
    ['a 24-hour time written with pm', 'Встреча в 15:00', 'The meeting is at 3 pm'],
    ['midnight written with am', 'Вылет в 00:15', 'The flight is at 12:15 a.m.'],
    ['Arabic digits', 'عندي ٢٥٠ موظفا', 'I have 250 employees'],
    ['Devanagari digits', 'मेरे पास १२ लोग हैं', 'I have 12 people'],
    ['numbers in another order', '3 из 10', 'Out of 10, 3'],
    ['a trailing zero', 'Версия 2,50', 'Version 2.5'],
    ['an ambiguous date kept as written', 'Дата 03/04', 'The date is 03/04'],
    ['no numbers at all', 'Привет', 'Hello'],
    ['a number written in words', 'Half past 6 is fine', 'Halb sieben passt'],
    ['one number in digits and one in words', 'He starts at 6, so half past 6', 'Er fängt um 6 an, also halb sieben'],
  ] as [string, string, string][]) it(`accepts ${label}`, () => { assert.equal(doubt(source, target), null); });

  for (const [label, source, target] of [
    ['a changed time', 'Встречаемся в 14:30', 'We meet at 4:30'],
    ['an added number', 'Мы заплатим', 'We will pay 250'],
    ['another value', 'Это стоит 1 000', 'It costs 10,000'],
    ['a lost decimal point', 'Рост 1,5 процента', 'A growth of 15 percent'],
    ['one of two equal numbers changed', '5 и 5', '5 and 6'],
    ['a date rewritten in another form', 'Дата 03/04', 'The date is April 3'],
  ] as [string, string, string][]) it(`doubts ${label}`, () => { assert.equal(doubt(source, target), 'numbers'); });

  // catches: a number written in words counts as another number, or another number as one written in words
  it('tells another number from one that may be there in words', () => {
    const another = exported(literals, 'holdsAnotherNumber') as (s: string, t: string) => boolean;
    for (const [source, target] of [['Half past 6', 'Halb sieben'], ['10 past 3', 'las tres y diez'], ['at 6, so half past 6', 'um 6, also halb sieben'], ['1 000', '1,000'], ['Hello', 'Hallo']]) assert.equal(another(source!, target!), false, target);
    for (const [source, target] of [['Half past 6', 'Halb 7'], ['15 euros', '50 Euro'], ['We will pay', 'Wir zahlen 250'], ['5 and 6', '5 und 5']]) assert.equal(another(source!, target!), true, target);
  });

  it('doubts a target without a glossary term the source holds, and asks for no other term', () => {
    assert.equal(doubt('Мы встретимся в Acme Labs', 'We will meet at the lab', ['Acme Labs']), 'names');
    assert.equal(doubt('Мы встретимся в Acme Labs', 'We will meet at Acme Labs', ['Acme Labs']), null);
    assert.equal(doubt('Привет', 'Hello', ['Acme Labs']), null);
  });

  // catches: a name is looked for inside other words ("Mark" in "Markt")
  it('finds a name only as a whole word of the source', () => {
    assert.equal(doubt('Der Markt ist offen', 'The market is open', ['Mark']), null);
    assert.equal(doubt('das Maximum', 'the maximum', ['Max']), null);
    assert.equal(doubt('Mark, bist du da?', 'Are you there?', ['Mark']), 'names');
    assert.equal(doubt('(Mark) ist da', 'He is here', ['Mark']), 'names');
  });
  it('finds a name in a script that has no spaces between words', () => {
    assert.equal(doubt('昨日田中さんに会いました', 'I met them yesterday', ['田中']), 'names');
    assert.equal(doubt('昨日Annaさんに会いました', 'I met them yesterday', ['Anna']), 'names');
  });

  it('stays fast on a long text full of numbers', () => {
    const text = Array.from({ length: 400 }, (_, i) => `${i} 000`).join(', ');
    const started = Date.now();
    assert.equal(doubt(text, text), null);
    assert.ok(Date.now() - started < 200, `${Date.now() - started} ms`);
  });
});

describe('where a translation may be cut to be said in parts', () => {
  const end = exported(literals, 'clauseEnd') as (text: string, from: number, bcp47: string) => { at: number; sentence: boolean } | null;
  it('cuts after a clause that is long enough and has more text after it', () => {
    const text = 'Мы посмотрели на этот план вместе, и он хороший';
    assert.deepEqual(end(text, 0, 'ru'), { at: text.indexOf('и он'), sentence: false });
    assert.equal(end('Мы посмотрели на этот план вместе,', 0, 'ru'), null, 'nothing after the comma yet');
    assert.equal(end('Да, и он хороший', 0, 'ru'), null, 'too short to be said alone');
  });
  it('tells a sentence from a clause, and cuts scripts written without spaces', () => {
    assert.equal(end('We looked at the whole plan. It is good', 0, 'en')?.sentence, true);
    assert.deepEqual(end('我们一起看了这个计划，它很好', 0, 'zh'), { at: 11, sentence: false });
  });
});
