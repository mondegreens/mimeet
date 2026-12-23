// Removing Mimeet (a person drags the app to the Trash, and the
// helpers must not keep starting from a missing program at every login). Two paths, both on a stand-in install in a temporary folder:
// - the app moved to the Trash: the window program's check (`--cleanup-if-gone`, which it runs every 10 s) stops the helpers and
//   removes their files, the `copilot` command and install.json; data, keys and meetings stay; with the app still there it does nothing;
// - Uninstall Mimeet… (`--uninstall` with the window's choices): helpers, command, permissions reset (attempted), settings, models and
//   logs, keys and the app go to the Trash; meetings only when chosen, and then only what Mimeet made (a file of the person's own in
//   that folder stays).
// Safety: every path, label, bundle id, keychain and the Trash are the stand's own (COPILOT_TEST); the installed Mimeet's agents,
// plists and login-keychain items are compared before and after. A test mode without them must refuse (U6).
// Not covered: the real Trash and Put Back, launchd's own bootout of a running agent, tccutil on Mimeet's real ids (a test on a second Mac).
// Usage: node --experimental-strip-types tests/setup/uninstall.ts <swift-bin-dir> <out.json>
import '../persona.mts';   // the test owner (tests/persona.mts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const [bin = 'swift/.build/release', out = 'uninstall.json'] = process.argv.slice(2);
const BAR = path.resolve(bin, 'copilot-bar');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-uninstall-'));
const R: { rules: Record<string, unknown>; all_pass?: boolean } = { rules: {} };
const rule = (n: string, pass: boolean, d: object = {}) => { R.rules[n] = { pass, ...d }; console.log(n, pass ? 'PASS' : 'FAIL', JSON.stringify(d).slice(0, 300)); };
const ex = (p: string) => fs.existsSync(p);

// what must not change: the installed Mimeet's agent files and keychain items (attributes only, no value read)
const realAgents = () => { const d = path.join(os.homedir(), 'Library/LaunchAgents'); return ex(d) ? fs.readdirSync(d).filter((f) => f.startsWith('io.meetingcopilot.')).map((f) => `${f}:${fs.statSync(path.join(d, f)).mtimeMs}`).join('|') : ''; };
const loginItems = () => ['anthropic', 'elevenlabs', 'deepgram', 'soniox', 'pokee'].map((k) => `${k}:${spawnSync('security', ['find-generic-password', '-s', 'meeting-copilot', '-a', k]).status}`).join('|');
const launchd = () => spawnSync('launchctl', ['list'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes('io.meetingcopilot.')).map((l) => l.split('\t').slice(1).join(' ')).sort().join('|');
const agents0 = realAgents(), login0 = loginItems(), launchd0 = launchd();

const PFX = `dev.mimeettest.${process.pid}`;
/** a link counts as there even when its target is gone (existsSync follows links and says false for a dangling one) */
const linkThere = (f: string) => { try { fs.lstatSync(f); return true; } catch { return false; } };
/** A stand-in install: the app, four agent files, the command, settings, models, logs, meetings (with one file of the person's own), keys. */
const stand = (name: string) => {
  const root = path.join(T, name), mc = path.join(root, 'mc'), logs = path.join(root, 'logs'), meet = path.join(root, 'meetings'), la = path.join(root, 'LaunchAgents');
  const app = path.join(root, 'Applications', 'Mimeet.app'), kc = path.join(root, 'test.keychain'), trash = path.join(root, 'Trash');
  for (const d of [path.join(mc, 'bin'), path.join(mc, 'models'), logs, path.join(meet, 'pending', 'weekly'), path.join(meet, '2026-12-17T10-00-00-zoom-default'), la, path.join(app, 'Contents', 'MacOS')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${PFX}.app</string></dict></plist>`);
  fs.writeFileSync(path.join(mc, 'config.json'), JSON.stringify({ paths: { meetings: meet }, capture: { autostart: false } }));
  fs.writeFileSync(path.join(mc, 'install.json'), JSON.stringify({ app, bundle_version: '1' }));
  // the command is a link into the app; its target exists, so "the link is gone" below cannot pass on a link that was never alive
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'copilot'), '#!/bin/sh\n'); fs.chmodSync(path.join(app, 'Contents', 'MacOS', 'copilot'), 0o755);
  fs.symlinkSync(path.join(app, 'Contents', 'MacOS', 'copilot'), path.join(mc, 'bin', 'copilot'));
  fs.writeFileSync(path.join(mc, 'models', 'manifest.json'), '{}'); fs.writeFileSync(path.join(logs, 'copilot-bar.jsonl'), '{}\n');
  fs.writeFileSync(path.join(meet, '2026-12-17T10-00-00-zoom-default', 'call.json'), '{}'); fs.writeFileSync(path.join(meet, 'pending', 'weekly', 'brief.md'), 'x');
  fs.writeFileSync(path.join(meet, 'people.sqlite'), ''); fs.writeFileSync(path.join(meet, 'my-own-notes.txt'), 'not Mimeet\'s');
  for (const n of ['capture', 'localspeech', 'engine', 'bar']) fs.writeFileSync(path.join(la, `${PFX}.${n}.plist`), '<plist/>');
  execFileSync('security', ['create-keychain', '-p', 'test', kc]); execFileSync('security', ['set-keychain-settings', kc]);
  for (const k of ['anthropic', 'soniox']) execFileSync('security', ['add-generic-password', '-s', 'meeting-copilot', '-a', k, '-w', `test-${k}`, kc]);
  const env = { ...process.env, COPILOT_TEST: '1', MC_HOME: mc, MC_LOGS: logs, MC_KEYCHAIN: kc, MC_LAUNCH_AGENTS: la, MC_AGENT_LABEL_PREFIX: PFX,
    MC_APP_BUNDLE_ID: `${PFX}.app`, MC_TCC_IDS: `${PFX}.none`, MC_TEST_TRASH: trash };
  const run = (args: string[], e: Record<string, string | undefined> = env) => { const r = spawnSync(BAR, args, { env: e as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000 }); return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }; };
  const keys = () => ['anthropic', 'soniox'].filter((k) => spawnSync('security', ['find-generic-password', '-s', 'meeting-copilot', '-a', k, kc]).status === 0);
  const plists = () => fs.readdirSync(la).length;
  const inTrash = () => ex(trash) ? fs.readdirSync(trash) : [];
  return { root, mc, logs, meet, la, app, trash, env, run, keys, plists, inTrash };
};

try {
  // the app moved to the Trash
  const a = stand('trashed');
  const still = a.run(['--cleanup-if-gone']);
  rule('U1_app_still_there_nothing_happens', still.code === 3 && a.plists() === 4 && ex(path.join(a.mc, 'install.json')), { code: still.code, plists: a.plists() });
  fs.mkdirSync(a.trash, { recursive: true }); fs.renameSync(a.app, path.join(a.trash, 'Mimeet.app'));
  const gone = a.run(['--cleanup-if-gone']);
  rule('U2_app_in_the_trash_helpers_go_data_stays', gone.code === 0 && a.plists() === 0 && !ex(path.join(a.mc, 'install.json')) && !linkThere(path.join(a.mc, 'bin', 'copilot'))
    && ex(path.join(a.mc, 'models', 'manifest.json')) && ex(path.join(a.logs, 'copilot-bar.jsonl')) && ex(path.join(a.meet, 'my-own-notes.txt')) && a.keys().length === 2,
    { code: gone.code, plists: a.plists(), install_json: ex(path.join(a.mc, 'install.json')), models_kept: ex(path.join(a.mc, 'models', 'manifest.json')), keys_kept: a.keys(), out: gone.out.slice(-300) });

  // Uninstall Mimeet… with the window's defaults (settings, models and logs; keys; not the meetings)
  const b = stand('uninstall');
  const u = b.run(['--uninstall', '--remove-app', '--permissions', '--data', '--keys']);
  const trashedB = b.inTrash();
  rule('U3_uninstall_removes_what_mimeet_put_on_the_mac', u.code === 0 && b.plists() === 0 && !ex(b.mc) && !ex(b.logs) && !ex(b.app) && b.keys().length === 0
    && trashedB.some((n) => n.startsWith('Mimeet.app-')) && trashedB.some((n) => n.startsWith('mc-')) && /permissions reset/.test(u.out),
    { code: u.code, plists: b.plists(), settings_left: ex(b.mc), logs_left: ex(b.logs), app_left: ex(b.app), keys_left: b.keys(), trash: trashedB, out: u.out.slice(-400) });
  rule('U4_meetings_stay_unless_chosen', ex(path.join(b.meet, '2026-12-17T10-00-00-zoom-default', 'call.json')) && ex(path.join(b.meet, 'people.sqlite')), { meetings: fs.readdirSync(b.meet) });

  // meetings chosen too: only Mimeet's own items go; a file of the person's own stays, so the folder stays
  const c = stand('meetings');
  const m = c.run(['--uninstall', '--remove-app', '--permissions', '--data', '--keys', '--meetings']);
  const left = fs.readdirSync(c.meet);
  rule('U5_meetings_chosen_only_mimeets_items_go', m.code === 0 && left.length === 1 && left[0] === 'my-own-notes.txt' && c.inTrash().some((n) => n.startsWith('2026-12-17T10-00-00-zoom-default-')),
    { left, trash: c.inTrash(), out: m.out.slice(-300) });
  // a meetings folder the person pointed at a folder of their own (no Mimeet database there): a meeting Mimeet wrote goes, the person's
  // own folder named like one of Mimeet's ("library") stays
  const f = stand('foreign');
  fs.rmSync(path.join(f.meet, 'people.sqlite')); fs.mkdirSync(path.join(f.meet, 'library')); fs.writeFileSync(path.join(f.meet, 'library', 'book.txt'), 'the person\'s own');
  const fm = f.run(['--uninstall', '--remove-app', '--permissions', '--data', '--keys', '--meetings']);
  rule('U5b_a_folder_of_the_persons_own_named_like_mimeets_stays', fm.code === 0 && ex(path.join(f.meet, 'library', 'book.txt')) && f.inTrash().some((n) => n.startsWith('2026-12-17T10-00-00-zoom-default-')),
    { left: fs.readdirSync(f.meet), trash: f.inTrash() });

  // a test mode that forgot its own helpers' folder must not touch anything (it would be the installed Mimeet's)
  const d = stand('guard'); const { MC_LAUNCH_AGENTS: _omit, ...noLa } = d.env;
  const g = d.run(['--uninstall', '--data', '--keys'], noLa);
  rule('U6_test_mode_without_its_own_paths_refuses', g.code === 1 && d.plists() === 4 && ex(d.mc) && d.keys().length === 2 && /nothing removed/.test(g.out), { code: g.code, out: g.out.slice(-200) });
} catch (e) { rule('U_error', false, { error: String((e as Error).stack ?? e).slice(0, 500) }); }

rule('U7_installed_mimeet_untouched', realAgents() === agents0 && loginItems() === login0 && launchd() === launchd0,
  { agents_same: realAgents() === agents0, keychain_same: loginItems() === login0, launchd_same: launchd() === launchd0 });
fs.rmSync(T, { recursive: true, force: true });
R.all_pass = Object.values(R.rules).every((r) => (r as { pass: boolean }).pass);
fs.writeFileSync(out, JSON.stringify(R, null, 1)); console.log('ALL', R.all_pass); process.exit(R.all_pass ? 0 : 1);
