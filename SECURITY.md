# Security

## Supported versions

Security fixes go into the latest release. Please update to it before you report a problem.

| Version | Supported |
|---|---|
| 0.1.x (latest) | Yes |
| Older | No |

## Reporting a vulnerability

Please report a security problem privately, not in a public issue: open
[Report a vulnerability](https://github.com/mondegreens/mimeet/security/advisories/new) on this repository. Say what you found,
how to reproduce it and which version of Mimeet you used. Never include API keys, transcripts or notes in a report.

Mimeet is maintained by one person. You can expect a first reply within a week, and a fix in a release as soon as it is ready.

## How Mimeet is built to be safe

- The app is signed with an Apple Developer ID, uses the hardened runtime with the fewest entitlements that work, and is notarized
  by Apple.
- Your API keys live in your Mac's Keychain. Mimeet sends each key only to its own service, over HTTPS.
- Recordings are never kept. Transcripts and notes are plain files in your meetings folder.
- Mimeet has no server, no account and no analytics.
- The optional virtual microphone (BlackHole 2ch) is downloaded from its maker, checked against a published checksum and Apple's
  signature, and checked again just before it is installed.

## What is out of scope

Attacks that need a program already running under your account on the Mac: such a program can read your files without Mimeet.
