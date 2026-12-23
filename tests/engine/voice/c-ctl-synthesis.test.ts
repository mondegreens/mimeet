import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { field } from './fixtures/wait.ts';
import { ROUTE_MANIFEST, synthesisRoute as routeIn } from '../../../engine/src/voice/route-resolver.ts';
import { OUTPUT_FORMAT, isSelectable, manifestDate, synthesisRoute, targetOptionsFrom as targetOptions, type Option } from './fixtures/ctl-shapes.ts';

const V4_TAGS = ['en', 'de', 'fr', 'ru', 'uk', 'el', 'cs', 'ja', 'zh', 'ha', 'yo', 'ga', 'am', 'yue', 'jv', 'km', 'lo'];
const V3_ONLY_TAGS = ['ny', 'ln'];
const NO_VOICE_TAGS = ['ig', 'kea', 'luo', 'nso', 'umb', 'xh'];

function assertV4(tag: string): void {
  const route = synthesisRoute(tag);
  assert.equal(isSelectable(String(route.status)), true, `${tag} must be selectable, got ${String(route.status)}`);
  assert.equal(route.model, 'eleven_v4_turbo', tag);
  assert.equal(route.endpoint, 'dialogue_ws', tag);
  assert.equal(route.vendor, tag, `${tag} is spoken under its own code`);
  assert.match(String(route.output_format), OUTPUT_FORMAT, tag);
}

describe('the synthesis route follows the language lists', () => {
  // catches: a language only the wider list names is sent to the narrower Flash model, or refused
  it('routes the shared and the wider languages to the v4 Turbo socket', () => {
    for (const tag of V4_TAGS) assertV4(tag);
  });

  // catches: Chichewa and Lingala are dropped, or sent to a socket model that does not list them
  it('routes Chichewa and Lingala to the v3 HTTP route', () => {
    for (const tag of V3_ONLY_TAGS) {
      const route = synthesisRoute(tag);
      assert.equal(isSelectable(String(route.status)), true, tag);
      assert.equal(route.model, 'eleven_v3', tag);
      assert.equal(route.endpoint, 'dialogue_http_stream', tag);
      assert.equal(route.vendor, tag, tag);
      assert.match(String(route.output_format), OUTPUT_FORMAT, tag);
    }
  });

  // catches: a script or region variant is refused or relabelled because only its base language is listed
  it('gives a script or region variant its base language route and keeps it a different tag', () => {
    const base = synthesisRoute('zh');
    for (const tag of ['zh-Hant', 'zh-Hans', 'zh-TW', 'pt-BR', 'sr-Cyrl', 'sr-Latn']) {
      const route = synthesisRoute(tag);
      assert.equal(isSelectable(String(route.status)), true, `${tag} must not be refused because only its base is listed`);
      assert.equal(route.model, synthesisRoute(tag.slice(0, 2)).model, tag);
    }
    assert.deepEqual(synthesisRoute('zh-Hant'), base);
    assert.deepEqual(synthesisRoute('sr-Cyrl'), synthesisRoute('sr-Latn'));
    assert.deepEqual(synthesisRoute('sr-Cyrl'), synthesisRoute('sr'));
  });

  // catches: the Tagalog code is not read as Filipino
  it('routes Tagalog like Filipino', () => {
    assertV4('fil');
    assert.deepEqual(synthesisRoute('tl'), synthesisRoute('fil'));
  });

  // catches: a language only recognition lists is offered a voice, or refused for the wrong reason
  it('says target unsupported for a language that has recognition but no voice', () => {
    for (const tag of NO_VOICE_TAGS) {
      const route = synthesisRoute(tag);
      assert.equal(route.status, 'unavailable', tag);
      assert.equal(route.reason, 'target_unsupported', tag);
      assert.equal(isSelectable(String(route.status)), false, tag);
      assert.equal(field(route, 'model') == null, true, `${tag} must name no model`);
    }
  });

  // catches: a code no list holds is declared impossible
  it('calls a code that no list holds not established, not impossible', () => {
    const route = synthesisRoute('zzz');
    assert.equal(route.status, 'not_established');
    assert.equal(route.reason, 'target_unsupported');
    assert.equal(field(route, 'model') == null, true);
  });
});

describe('both language menus come from one dated option list', () => {
  const allPriced = (): Option[] => targetOptions({ priced: () => true, saved: [] });
  const byTag = (options: Option[], tag: string): Option[] => options.filter((option) => option.bcp47 === tag);

  // catches: a hardcoded list, or a language missing from one menu
  it('lists every voice language for both Speak and Listen', () => {
    const options = allPriced();
    for (const tag of [...V4_TAGS, ...V3_ONLY_TAGS]) {
      const found = byTag(options, tag);
      assert.equal(found.length, 1, `${tag} must be listed once`);
      assert.deepEqual([...found[0]!.lanes].sort(), ['listen', 'speak'], tag);
      assert.equal(isSelectable(found[0]!.status), true, tag);
    }
  });

  // catches: the languages with no voice are hidden, or shown as choosable
  it('shows the languages with no voice as unavailable with their reason', () => {
    const options = allPriced();
    for (const tag of NO_VOICE_TAGS) {
      const found = byTag(options, tag);
      assert.equal(found.length, 1, `${tag} must be listed once`);
      assert.equal(found[0]!.status, 'unavailable', tag);
      assert.equal(found[0]!.reason, 'target_unsupported', tag);
    }
  });

  // catches: a missing price makes a route unavailable, or hides that the price is unknown
  it('marks a route whose model has no price as price unknown and still selectable', () => {
    const options = targetOptions({ priced: (model) => model !== 'eleven_v3', saved: [] });
    for (const tag of V3_ONLY_TAGS) {
      const found = byTag(options, tag)[0]!;
      assert.equal(found.status, 'price_unknown', tag);
      assert.equal(isSelectable(found.status), true, tag);
    }
    for (const tag of V4_TAGS) assert.notEqual(byTag(options, tag)[0]!.status, 'price_unknown', tag);
    for (const option of allPriced()) assert.notEqual(option.status, 'price_unknown', option.bcp47);
  });

  // catches: the label is the tag, or the date is missing
  it('gives every option a readable label and the manifest date', () => {
    const options = allPriced();
    const names = new Intl.DisplayNames(['en'], { type: 'language' });
    for (const tag of ['ja', 'de', 'ha']) assert.equal(byTag(options, tag)[0]!.label, names.of(tag), tag);
    for (const option of options) assert.equal(option.manifest_date, manifestDate(), option.bcp47);
  });

  // catches: unsorted, or a tag listed twice
  it('sorts by label and lists each tag once', () => {
    const options = allPriced();
    for (let index = 1; index < options.length; index += 1) {
      assert.ok(options[index - 1]!.label.localeCompare(options[index]!.label) <= 0, `${options[index - 1]!.label} must come before ${options[index]!.label}`);
    }
    const tags = options.map((option) => option.bcp47);
    assert.equal(new Set(tags).size, tags.length);
  });

  // catches: a saved code that is no longer in the catalog vanishes from the menu
  it('keeps a saved unknown code visible by its own tag and label', () => {
    const options = targetOptions({ priced: () => true, saved: ['zzz'] });
    const found = byTag(options, 'zzz');
    assert.equal(found.length, 1);
    assert.equal(found[0]!.label, 'zzz');
    assert.equal(found[0]!.status, 'not_established');
    assert.equal(found[0]!.reason, 'target_unsupported');
    assert.equal(isSelectable(found[0]!.status), false);
    assert.equal(found[0]!.manifest_date, manifestDate());
  });

  // catches: a saved script target is marked unavailable because the catalog holds the base tag
  it('keeps a saved script target selectable', () => {
    const options = targetOptions({ priced: () => true, saved: ['zh-Hant', 'sr-Cyrl'] });
    for (const tag of ['zh-Hant', 'sr-Cyrl']) {
      const found = byTag(options, tag);
      assert.equal(found.length, 1, tag);
      assert.equal(isSelectable(found[0]!.status), true, `${tag} must stay selectable`);
    }
  });

  // catches: a saved tag that is already listed is added a second time
  it('does not list a saved tag twice', () => {
    const options = targetOptions({ priced: () => true, saved: ['de', 'ig'] });
    assert.equal(byTag(options, 'de').length, 1);
    assert.equal(byTag(options, 'ig').length, 1);
  });
});

describe('the first model that lists a language speaks it', () => {
  // catches: the models are tried last first, so a language both list goes to the slower HTTP model instead of the socket
  it('routes a language listed by both models to the one listed first', () => {
    const [first, second] = ROUTE_MANIFEST.synthesis;
    const german = first!.languages.find((entry) => entry.tag === 'de')!;
    const both = { ...ROUTE_MANIFEST, synthesis: [first!, { ...second!, languages: [...second!.languages, german] }] } as typeof ROUTE_MANIFEST;
    const route = routeIn('de', both);
    assert.equal(route.status === 'documented' ? route.model : null, first!.model);
    assert.notEqual(first!.model, second!.model);
  });
});
