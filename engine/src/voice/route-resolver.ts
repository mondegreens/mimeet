// The core route resolver: the dated route manifest (which recognizer can hear a language, which synthesis model can speak it) and
// the voice plan a lane runs. Capability is directional (a synthesis list says nothing about recognition), every language is a full
// BCP-47 tag with the vendor's own code beside it, and an alias is used only where it is written here. The worker builds each lane's
// VoicePlan with resolveVoicePlan and answers capture's hello with targetOptions; main publishes the same options outside a call, so
// both menus and every activation and recovery read one source and apply one consent rule.
import fs from 'node:fs';
const modelTransport = (): string => 'api';
import { OBSERVE, readCostPolicy } from '../models/cost-governor.ts';
import { pricesFile } from '../models/spend.ts';
import { langTitle } from '../speech/lang.ts';
import type { SourceCapabilities, Capability, CloudProvider } from './source-resolver.ts';
import { parseTarget } from './language-tag.ts';
import {
  fluxProfile, scribeProfile, sonioxProfile, SOURCE_OF_LANE,
  type CommitProfile, type RecognizerProvider, type RouteStatus, type SourceKind, type SynthesisEndpoint, type TargetOption,
  type VoiceLane, type VoicePlan, type VoiceTunables,
} from './interfaces.ts';

type CostPolicy = VoicePlan['cost_policy'];
type Reason = string;

export const MANIFEST_DATE = '2026-12-21';

type Listed = { tag: string; vendor: string };
type Recognizer = { provider: RecognizerProvider; model: string; languages: readonly Listed[]; scope: string; source: string; checked: string };
type Synthesis = { model: string; endpoint: SynthesisEndpoint; output_format: string; languages: readonly Listed[]; source: string; checked: string };
type Translator = { model: string; provider: 'anthropic'; scope: string; source: string; checked: string };

/** Languages a catalog prints with the same code BCP-47 uses. */
const same = (codes: string): Listed[] => codes.split(' ').map((code) => ({ tag: code, vendor: code }));
/** Languages a catalog prints as ISO 639-3: each pair is written out, never derived. */
const pairs = (list: string): Listed[] => list.split(' ').map((pair) => {
  const [vendor, tag] = pair.split('=');
  return { tag: tag!, vendor: vendor! };
});

const SCRIBE_LANGUAGES = pairs(
  'afr=af amh=am ara=ar hye=hy asm=as ast=ast aze=az bel=be ben=bn bos=bs bul=bg mya=my yue=yue cat=ca ceb=ceb nya=ny hrv=hr ' +
  'ces=cs dan=da nld=nl eng=en est=et fil=fil fin=fi fra=fr ful=ff glg=gl lug=lg kat=ka deu=de ell=el guj=gu hau=ha heb=he hin=hi ' +
  'hun=hu isl=is ibo=ig ind=id gle=ga ita=it jpn=ja jav=jv kea=kea kan=kn kaz=kk khm=km kor=ko kur=ku kir=ky lao=lo lav=lv lin=ln ' +
  'lit=lt luo=luo ltz=lb mkd=mk msa=ms mal=ml mlt=mt zho=zh mri=mi mar=mr mon=mn nep=ne nso=nso nor=no oci=oc ori=or pus=ps fas=fa ' +
  'pol=pl por=pt pan=pa ron=ro rus=ru srp=sr sna=sn snd=sd sin=si slk=sk slv=sl som=so spa=es swa=sw swe=sv tam=ta tgk=tg tel=te ' +
  'tha=th tur=tr ukr=uk umb=umb urd=ur uzb=uz vie=vi cym=cy wol=wo xho=xh zul=zu yor=yo');
const SONIOX_LANGUAGES = same(
  'af sq ar az eu be bn bs bg ca zh hr cs da nl en et fi fr gl de el gu he hi hu is id it ja kn kk ko lv lt mk ms ml mr no fa pl ' +
  'pt pa ro ru sr sk sl es su sw sv tl ta te th tr uk ur uz vi cy');
const LOCAL_LANGUAGES = same('bg hr cs da nl en et fi fr de el hu it lv lt mt pl pt ro sk sl es sv ru uk');
const V4_TURBO_LANGUAGES = same(
  'ace af am gcf ar hy as ast az ban bci ba eu be bn bew bhb bik bs bg my yue ca ceb hr cs da doi nl en et ee fan fil fi fr ff gl ' +
  'ka de el gu ha he hi hu is ilo id ga it jam ja jv kab kam kn ks kk km rw kok ko ky lo lv lt lg luy lb mk mak mg ms ml mt zh mi ' +
  'mr mn mfe ne no oc or ryu pap ps fa pl pt pa ro ru sas sr sn sd si sk sl so ckb es suk su sw sv tg ta tt te th bo ti tn tr uk ' +
  'ur ug uz vi cy wo yo zza zu');
const V3_ONLY_LANGUAGES = same('ny ln');

type UnshippedSetting = { key: string; shipped?: readonly string[]; unshipped?: readonly string[] };

export type RouteManifest = {
  date: string;
  recognizers: readonly Recognizer[];
  translators: readonly Translator[];
  synthesis: readonly Synthesis[];
  stock_voices: Readonly<Record<'lower' | 'higher', string>>;
  /** requested base language → the code a vendor publishes for it, each with the evidence that they are the same language */
  aliases: readonly { from: string; to: string; evidence: string }[];
  /** settings that would name a route this build does not ship: a set value outside `shipped`, or a value listed in `unshipped` */
  unshipped_settings: readonly UnshippedSetting[];
};

export const ROUTE_MANIFEST: RouteManifest = {
  date: MANIFEST_DATE,
  recognizers: [
    { provider: 'elevenlabs', model: 'scribe_v3_live', languages: SCRIBE_LANGUAGES, checked: '2026-12-21',
      scope: 'Scribe v3 and v2 catalog, introduced as non-exhaustive, plus Yoruba from the same page\'s accuracy table; the realtime models inherit it without a per-code realtime table',
      source: 'https://elevenlabs.io/docs/overview/capabilities/speech-to-text' },
    { provider: 'soniox', model: 'stt-rt-v6', languages: SONIOX_LANGUAGES, checked: '2026-12-20',
      scope: 'published real-time language list', source: 'https://docs.soniox.com/stt/concepts/supported-languages' },
    { provider: 'deepgram', model: 'flux-general-en', languages: same('en'), checked: '2026-12-20',
      scope: 'English model; used only when the microphone preference names Deepgram', source: 'https://developers.deepgram.com/docs/flux' },
    { provider: 'local', model: 'parakeet-tdt-0.6b-v3', languages: LOCAL_LANGUAGES, checked: '2026-12-20',
      scope: 'upstream model card; the on-device conversion has no separate language evidence',
      source: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3' },
  ],
  translators: [
    { model: 'claude-sonnet-5-5', provider: 'anthropic', checked: '2026-12-20', scope: 'multilingual; no per-language table',
      source: 'https://platform.claude.com/docs/en/build-with-claude/multilingual-support' },
    { model: 'claude-opus-5-5', provider: 'anthropic', checked: '2026-12-20', scope: 'multilingual; no per-language table',
      source: 'https://platform.claude.com/docs/en/build-with-claude/multilingual-support' },
  ],
  synthesis: [
    { model: 'eleven_v4_turbo', endpoint: 'dialogue_ws', output_format: 'pcm_48000', languages: V4_TURBO_LANGUAGES, checked: '2026-12-19',
      source: 'https://elevenlabs.io/docs/overview/models' },
    { model: 'eleven_v3', endpoint: 'dialogue_http_stream', output_format: 'pcm_48000', languages: V3_ONLY_LANGUAGES, checked: '2026-12-19',
      source: 'https://elevenlabs.io/docs/overview/models' },
  ],
  // ElevenLabs' own library voices that it does not withdraw ("Infinity" voices): Adam - Dominant, Firm and Talia - Warm Soft Guide.
  // Its Default voices end on 31 December 2026. The first phrase in a library voice adds it to the person's own voices by itself.
  // https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices
  stock_voices: { lower: 'eGSd0uV8dNQnZuEEX9lu', higher: 'OZ0L6eISlOejga3XjDFt' },
  aliases: [
    { from: 'tl', to: 'fil', evidence: 'ElevenLabs publishes Filipino as fil; Filipino is the standard form of Tagalog' },
    { from: 'fil', to: 'tl', evidence: 'Soniox publishes Tagalog as tl; Filipino is the standard form of Tagalog' },
  ],
  unshipped_settings: [
    { key: 'speech.remote_primary', unshipped: ['deepgram'] },
    { key: 'voice_out.voice_model', shipped: ['eleven_v4_turbo', 'eleven_v3'] },
    { key: 'voice_out.translation_mode', shipped: ['translate'] },
  ],
};

export const SELECTABLE_STATUSES: readonly RouteStatus[] = ['documented', 'metadata_eligible', 'access_confirmed', 'quality_observed', 'price_unknown'];
export const isSelectable = (status: RouteStatus): boolean => SELECTABLE_STATUSES.includes(status);

export { parseTarget, type ParsedTarget } from './language-tag.ts';

function namesUnshipped(setting: UnshippedSetting, value: unknown): boolean {
  if (value === undefined) return false;
  if (setting.unshipped?.includes(value as string)) return true;
  return setting.shipped !== undefined && !setting.shipped.includes(value as string);
}

/** The base languages a request may match: its own, then any written alias. Never a prefix match. */
function candidates(base: string, manifest: RouteManifest): string[] {
  return [base, ...manifest.aliases.filter((a) => a.from === base).map((a) => a.to)];
}
function listed(languages: readonly Listed[], base: string, manifest: RouteManifest): Listed | null {
  for (const candidate of candidates(base, manifest)) {
    const hit = languages.find((l) => l.tag === candidate);
    if (hit) return hit;
  }
  return null;
}

export type RecognitionCapability = { status: RouteStatus; vendor: string | null; evidence: string };

export function recognitionCapability(provider: RecognizerProvider, tag: string, manifest: RouteManifest = ROUTE_MANIFEST): RecognitionCapability {
  const recognizer = manifest.recognizers.find((r) => r.provider === provider);
  const parsed = parseTarget(tag);
  if (!recognizer || !parsed) return { status: 'not_established', vendor: null, evidence: `no catalog for ${provider}` };
  const hit = listed(recognizer.languages, parsed.base, manifest);
  const evidence = `${recognizer.model}: ${recognizer.scope} (${recognizer.source}, checked ${recognizer.checked})`;
  return hit ? { status: 'documented', vendor: hit.vendor, evidence } : { status: 'not_established', vendor: null, evidence };
}

const CLOUD_PROVIDERS: readonly CloudProvider[] = ['elevenlabs', 'soniox', 'deepgram'];

/** Route evidence for the source resolver. A provider whose catalog lacks a language that another cloud provider documents ranks as
 *  incapable, so the documented one serves it; when no catalog documents it, nothing is disqualified. */
export class ManifestCapabilities implements SourceCapabilities {
  private readonly local: () => readonly string[] | null;
  private readonly manifest: RouteManifest;
  constructor(local: () => readonly string[] | null, manifest: RouteManifest = ROUTE_MANIFEST) { this.local = local; this.manifest = manifest; }
  cloud(provider: CloudProvider, _kind: SourceKind, bcp47: string): Capability {
    if (recognitionCapability(provider, bcp47, this.manifest).status === 'documented') return 'capable';
    const elsewhere = CLOUD_PROVIDERS.some((p) => p !== provider && recognitionCapability(p, bcp47, this.manifest).status === 'documented');
    return elsewhere ? 'incapable' : 'unknown';
  }
  localLanguages(): readonly string[] | null { return this.local(); }
}

export type SynthesisRoute =
  | { status: RouteStatus; model: string; endpoint: SynthesisEndpoint; vendor: string; output_format: string; evidence: string }
  | { status: 'unavailable' | 'not_established'; reason: Reason };

/** The synthesis model that can speak a target. A script or region variant uses its base language's route and keeps its full tag. */
export function synthesisRoute(tag: string, manifest: RouteManifest = ROUTE_MANIFEST): SynthesisRoute {
  const parsed = parseTarget(tag);
  if (!parsed) return { status: 'not_established', reason: 'target_unsupported' };
  for (const model of manifest.synthesis) {
    const hit = listed(model.languages, parsed.base, manifest);
    if (hit) return { status: 'documented', model: model.model, endpoint: model.endpoint, vendor: hit.vendor, output_format: model.output_format,
      evidence: `${model.model} language list (${model.source}, checked ${model.checked})` };
  }
  const recognized = manifest.recognizers.some((r) => listed(r.languages, parsed.base, manifest));
  return { status: recognized ? 'unavailable' : 'not_established', reason: 'target_unsupported' };
}

export type TargetOptionsInput = { priced: (model: string) => boolean; saved: readonly string[]; manifest?: RouteManifest };

/** Both menus' options: every language a synthesis model speaks, every language only a recognizer knows (unavailable as a target),
 *  and every saved target, kept by its own tag and label even when no catalog knows it. */
export function targetOptionsFrom(input: TargetOptionsInput): TargetOption[] {
  const manifest = input.manifest ?? ROUTE_MANIFEST;
  const options = new Map<string, TargetOption>();
  const add = (tag: string) => {
    const parsed = parseTarget(tag);
    const bcp47 = parsed?.bcp47 ?? tag;
    if (options.has(bcp47)) return;
    const route = synthesisRoute(bcp47, manifest);
    const routable = 'model' in route;
    const status: RouteStatus = routable && !input.priced(route.model) ? 'price_unknown' : route.status;
    options.set(bcp47, { bcp47, label: langTitle(bcp47), lanes: routable ? ['speak', 'listen'] : [], status,
      reason: routable ? null : route.reason, manifest_date: manifest.date });
  };
  for (const model of manifest.synthesis) for (const language of model.languages) add(language.tag);
  for (const recognizer of manifest.recognizers) for (const language of recognizer.languages) {
    if (!('model' in synthesisRoute(language.tag, manifest))) add(language.tag);
  }
  for (const tag of input.saved) add(tag);
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label, 'en'));
}

export type PlanSettings = { translator_model: string; translator_effort: 'low' | 'medium' | 'high'; cost_policy: CostPolicy };
export type SettingIssue = { key: string; reason: Reason };

type Tree = Record<string, unknown>;
const branch = (tree: unknown, key: string): Tree | undefined =>
  tree && typeof tree === 'object' && key in tree ? (tree as Tree)[key] as Tree : undefined;
function valueAt(config: Tree, dotted: string): unknown {
  let node: unknown = config;
  for (const part of dotted.split('.')) node = branch(node, part);
  return node;
}
const EFFORTS: readonly PlanSettings['translator_effort'][] = ['low', 'medium', 'high'];
export const DEFAULT_PLAN_SETTINGS: PlanSettings = { translator_model: 'claude-sonnet-5-5', translator_effort: 'high', cost_policy: OBSERVE };
/** A setting with a value outside its range: shown to the person, never sent to a service and never silently replaced. */
const INVALID = 'config_value_invalid';

/** One reader of `cost.policy` for the governor and the voice plan, so both see the same policy. */
function costPolicy(raw: unknown, issues: SettingIssue[]): CostPolicy {
  const read = readCostPolicy(raw);
  if (read.error) issues.push({ key: 'cost.policy', reason: INVALID });
  return read.policy;
}

/** The voice plan's configured choices. A value outside its range is an issue (the lane refuses with it, so the window shows it and
 *  original audio stays); a saved setting naming a route this build does not ship is an issue `route_unavailable` on its key. */
export function readPlanSettings(config: Tree, manifest: RouteManifest = ROUTE_MANIFEST): { settings: PlanSettings; issues: SettingIssue[] } {
  const issues: SettingIssue[] = [];
  const model = valueAt(config, 'voice_out.translator_model');
  const translator = model === undefined ? DEFAULT_PLAN_SETTINGS.translator_model
    : manifest.translators.some((t) => t.model === model) ? model as string : null;
  if (translator === null) issues.push({ key: 'voice_out.translator_model', reason: typeof model === 'string' ? 'route_unavailable' : INVALID });
  const effort = valueAt(config, 'voice_out.translator_effort');
  const translatorEffort = effort === undefined ? DEFAULT_PLAN_SETTINGS.translator_effort
    : EFFORTS.includes(effort as PlanSettings['translator_effort']) ? effort as PlanSettings['translator_effort'] : null;
  if (translatorEffort === null) issues.push({ key: 'voice_out.translator_effort', reason: INVALID });
  const cost = costPolicy(valueAt(config, 'cost.policy'), issues);
  for (const setting of manifest.unshipped_settings) {
    if (namesUnshipped(setting, valueAt(config, setting.key))) issues.push({ key: setting.key, reason: 'route_unavailable' });
  }
  return {
    settings: { translator_model: translator ?? DEFAULT_PLAN_SETTINGS.translator_model,
      translator_effort: translatorEffort ?? DEFAULT_PLAN_SETTINGS.translator_effort, cost_policy: cost },
    issues,
  };
}

/** API consent: the person selected the API for translation, directly (`voice_out.transport: api`) or by following a models
 *  transport that is the API. Never inferred from a key being present. */
export function apiConsent(config: Tree, buildDefault: () => string = modelTransport): boolean {
  if (valueAt(config, 'voice_out.transport') === 'api') return true;
  const chosen = valueAt(config, 'models.transport');
  const models = chosen === 'api' ? chosen : buildDefault();
  return models === 'api';
}

/** The voice for a lane: Speak uses the person's own voice when one is set, otherwise the stock voice of the preset; Listen always
 *  the stock voice of the preset (one stable Listen voice). Automatic starts on the lower voice until pitch evidence says otherwise. */
export function laneVoice(lane: VoiceLane, config: Tree, manifest: RouteManifest = ROUTE_MANIFEST): { voice_id: string; preset: VoicePlan['synthesis']['preset'] } {
  const own = valueAt(config, 'voice_out.voice_id');
  if (lane === 'speak' && typeof own === 'string' && own.trim()) return { voice_id: own.trim(), preset: 'own_clone' };
  const listenVoice = valueAt(config, 'voice_out.listen_voice_id');
  const raw = valueAt(config, 'voice_out.stock_voice');
  const preset = raw === 'lower' || raw === 'higher' ? raw : 'auto';
  const stock = preset === 'higher' ? manifest.stock_voices.higher : manifest.stock_voices.lower;
  if (lane === 'listen' && typeof listenVoice === 'string' && listenVoice.trim()) return { voice_id: listenVoice.trim(), preset };
  return { voice_id: stock, preset };
}

/** The configured recognizer of a lane's source, as the plan records it; the source path may still fall back at run time. */
function sourcePlan(lane: VoiceLane, tunables: VoiceTunables, viewId: string, manifest: RouteManifest): VoicePlan['source_plan'] {
  const kind: SourceKind = SOURCE_OF_LANE[lane];
  const provider = kind === 'mic' ? tunables.speech.mic_primary : tunables.speech.remote_primary;
  const commit: CommitProfile = provider === 'elevenlabs' ? scribeProfile(tunables) : provider === 'soniox' ? sonioxProfile(tunables) : fluxProfile(tunables);
  const model = manifest.recognizers.find((r) => r.provider === provider)?.model ?? provider;
  return { provider, model, view_id: viewId, commit };
}

let priceTable: { models: Set<string> } | null = null;
/** Whether the shipped price file lists a synthesis rate for a model. A missing or unreadable file prices nothing: the option shows
 *  `price_unknown` and stays selectable (observe mode never blocks on price). */
export function synthesisPriced(model: string): boolean {
  if (!priceTable) {
    const models = new Set<string>();
    try {
      const rates: unknown = JSON.parse(fs.readFileSync(pricesFile(), 'utf8'))?.voice_usage?.rates;
      if (Array.isArray(rates)) for (const r of rates) {
        if (r && typeof r.model === 'string' && Array.isArray(r.kinds) && r.kinds.includes('synthesis')) models.add(r.model);
      }
    } catch {
      models.clear();
    }
    priceTable = { models };
  }
  return priceTable.models.has(model);
}

export type BuildInput = {
  lane: VoiceLane; target: string; voice_plan_id: string;
  source_plan: VoicePlan['source_plan'];
  voice: { voice_id: string; preset: VoicePlan['synthesis']['preset'] };
  settings: PlanSettings;
  /** the plan capture persisted for this lane, handed back after a restart */
  persisted: VoicePlan | null;
  priced: (model: string) => boolean;
  /** the person selected the API route; never inferred */
  api_consent: boolean;
  manifest?: RouteManifest;
};
export type PlanResult = { ok: true; plan: VoicePlan; reused: boolean } | { ok: false; reason: Reason; detail?: string };

/** Whether a persisted plan can still run as it is: its target still has the route it records and its translator is still shipped. */
function persistedRefusal(plan: VoicePlan, manifest: RouteManifest): Reason | null {
  if (!manifest.translators.some((t) => t.model === plan.translator_model)) return 'route_unavailable';
  const route = synthesisRoute(plan.target.bcp47, manifest);
  if (!('model' in route)) return route.reason;
  return route.model === plan.synthesis.model && route.endpoint === plan.synthesis.endpoint ? null : 'route_unavailable';
}

/** A lane's VoicePlan from explicit inputs. Consent is checked first on every activation and recovery; a persisted plan for the same
 *  lane and target is reused unchanged while valid and refused with its reason otherwise; else the configured translator, the
 *  target's synthesis route and the given voice. Never another vendor or a cheaper model by price or catalog. */
export function buildVoicePlan(input: BuildInput): PlanResult {
  const manifest = input.manifest ?? ROUTE_MANIFEST;
  if (!input.api_consent) return { ok: false, reason: 'api_route_not_selected' };
  const target = parseTarget(input.target);
  if (!target) return { ok: false, reason: 'target_unsupported' };
  const persisted = input.persisted;
  if (persisted && persisted.lane === input.lane && persisted.target.bcp47 === target.bcp47) {
    const refusal = persistedRefusal(persisted, manifest);
    return refusal ? { ok: false, reason: refusal, detail: 'persisted plan' } : { ok: true, plan: persisted, reused: true };
  }
  const route = synthesisRoute(target.bcp47, manifest);
  if (!('model' in route)) return { ok: false, reason: route.reason };
  const { translator_model, translator_effort, cost_policy } = input.settings;
  return {
    ok: true, reused: false,
    plan: {
      voice_plan_id: input.voice_plan_id, lane: input.lane, source_plan: input.source_plan, translation_mode: 'translate',
      translator_model, translator_profile_id: `${translator_model}:${translator_effort}`,
      synthesis: { endpoint: route.endpoint, model: route.model, voice_id: input.voice.voice_id, preset: input.voice.preset, output_format: route.output_format },
      target: { bcp47: target.bcp47, script: target.script, region: target.region },
      cost_policy,
      evidence: { route_status: input.priced(route.model) ? route.status : 'price_unknown', manifest_date: manifest.date },
    },
  };
}

export type ResolveInput = {
  lane: VoiceLane; target: string; target_generation: number;
  config: Tree; tunables: VoiceTunables; persisted: VoicePlan | null;
  /** the processed master view the lane's source path reads (its rate is known only from the ring) */
  source_view_id: string;
};

/** The worker's entry at `lane_prepare` (and main's outside a call): the plan for a lane's target from the person's settings, or the
 *  reason it cannot run, before any request is made. A configuration error refuses visibly and leaves original audio playing. */
export function resolveVoicePlan(input: ResolveInput): { ok: true; plan: VoicePlan } | { ok: false; reason: Reason; detail?: string } {
  const { settings, issues } = readPlanSettings(input.config);
  if (!apiConsent(input.config)) return { ok: false, reason: 'api_route_not_selected' };
  const issue = issues[0];
  if (issue) return { ok: false, reason: issue.reason, detail: issue.key };
  const result = buildVoicePlan({
    lane: input.lane, target: input.target, voice_plan_id: `${input.lane}:${input.target_generation}`,
    source_plan: sourcePlan(input.lane, input.tunables, input.source_view_id, ROUTE_MANIFEST),
    voice: laneVoice(input.lane, input.config), settings, persisted: input.persisted, priced: synthesisPriced, api_consent: true,
  });
  return result.ok ? { ok: true, plan: result.plan } : { ok: false, reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) };
}

/** Both menus' options for the capture hello and for main outside a call. The call's expected languages (`speech.languages`) are
 *  kept even when no catalog knows them, so a configured code never disappears. */
export function targetOptions(config: Tree): TargetOption[] {
  const languages = valueAt(config, 'speech.languages');
  const saved = Array.isArray(languages) ? languages.filter((l): l is string => typeof l === 'string') : [];
  return targetOptionsFrom({ priced: synthesisPriced, saved });
}

/** The vendor code synthesis is asked to speak for a plan's target (the full tag stays in the plan and the transcript). */
export function synthesisLanguageCode(plan: VoicePlan, manifest: RouteManifest = ROUTE_MANIFEST): string | null {
  const route = synthesisRoute(plan.target.bcp47, manifest);
  return 'model' in route && route.model === plan.synthesis.model ? route.vendor : null;
}
