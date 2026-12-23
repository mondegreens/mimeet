// A meeting's name as the window shows it (copilot-bar MWMeetings.swift `Meetings.title`, MWSupport.swift `appName`): the
// window's form, the brief, prep's title, else the slug in words; a call with no meeting is "Call in <app>". Ask's sources and
// the passages a model reads use it, so an answer names the meeting the person sees in the sidebar.
import fs from 'node:fs';
import path from 'node:path';

const rd = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const briefTitle = (dir: string): string => {
  try { const m = fs.readFileSync(path.join(dir, 'brief.md'), 'utf8').match(/^---\n([\s\S]*?)\n---/); const l = m?.[1]?.split('\n').find((x) => /^title:/.test(x));
    return l ? l.slice(6).trim().replace(/^["']|["']$/g, '') : ''; } catch { return ''; }
};

/** The call app's name from capture's bundle id, as the window names it. */
export function appName(bundle: string | undefined | null): string {
  const b = (bundle ?? '').toLowerCase(); if (!b) return '';
  if (b === 'manual') return 'This Mac';
  const named: [(s: string) => boolean, string][] = [[(s) => s.includes('zoom'), 'Zoom'], [(s) => s.includes('teams'), 'Teams'], [(s) => s.includes('slack'), 'Slack'],
    [(s) => s.includes('chrome'), 'Chrome'], [(s) => s.includes('safari'), 'Safari'], [(s) => s.includes('edge'), 'Edge'], [(s) => s.includes('firefox'), 'Firefox'],
    [(s) => s.startsWith('app.zen-browser'), 'Zen'], [(s) => s.includes('brave'), 'Brave'], [(s) => s.includes('vivaldi'), 'Vivaldi'], [(s) => s.includes('opera'), 'Opera'],
    [(s) => s.startsWith('company.thebrowser.dia'), 'Dia'], [(s) => s.startsWith('company.thebrowser.browser'), 'Arc'], [(s) => s.includes('facetime'), 'FaceTime'],
    [(s) => s.includes('webex') || s.includes('spark'), 'Webex'], [(s) => s.includes('telegram'), 'Telegram'], [(s) => s.includes('whatsapp'), 'WhatsApp'], [(s) => s.includes('discord'), 'Discord'], [(s) => s.includes('signal'), 'Signal']];
  const hit = named.find(([t]) => t(b)); if (hit) return hit[1];
  const last = b.split('.').pop() ?? b; return last.charAt(0).toUpperCase() + last.slice(1);
}

/** The meeting's name for a call folder or a prepared one. */
export function meetingTitle(dir: string): string {
  const setup = rd(path.join(dir, 'setup.json')); if (setup?.title) return String(setup.title);
  const brief = briefTitle(dir); if (brief) return brief;
  const prep = rd(path.join(dir, 'prep.json')); if (prep?.title) return String(prep.title);
  const call = rd(path.join(dir, 'call.json'));
  const slug = String(call?.slug ?? path.basename(dir).replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-[a-z0-9]+-/, ''));
  if (!slug || slug === 'default') { const app = appName(call?.app); return app ? `Call in ${app}` : 'Call'; }
  const words = slug.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}
