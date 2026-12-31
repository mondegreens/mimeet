# Acknowledgements

Mimeet is MIT-licensed. It includes or uses the following software and models, each under its own license.
The full license texts of everything included in the app are inside it: `Mimeet.app/Contents/Resources/licenses/`.

## Included in the app

- FluidAudio 0.18.4 (on-device speech): FluidInference, Apache License 2.0
- WebRTC audio processing (the echo canceller AEC3), from webrtc-audio-processing 2.1: The WebRTC project authors, BSD-3-Clause, with Google's additional patent grant
- Abseil headers 20260817 (used by the echo canceller): The Abseil Authors, Apache License 2.0
- Node.js runtime: Node.js contributors, MIT and the licenses in Node's LICENSE file (OpenSSL, V8, ICU, libuv and others)
- better-sqlite3 13.1.1: Joshua Wise, MIT; SQLite: public domain
- onnxruntime-node and onnxruntime-common 1.31.1: Microsoft, MIT
- ws 8.23.4: Einar Otto Stangvik, Arnout Kazemier, Luigi Pinca, MIT
- node-addon-api 8.9.2, adm-zip 0.6.1, globalthis, define-properties, define-data-property, es-define-property, es-errors, gopd, has-property-descriptors, object-keys, matcher, escape-string-regexp, serialize-error: MIT
- global-agent 4.1.8: Gajus Kuizinas, BSD-3-Clause
- semver 7.8.6: GitHub Inc., ISC
- type-fest 0.20.2: Sindre Sorhus, MIT or CC0-1.0

## Downloaded by the app during setup, from Hugging Face

- Parakeet TDT 0.6B v3: NVIDIA, CC BY 4.0. Core ML conversion by FluidInference.
- Silero VAD: Silero Team, MIT. Core ML conversion by FluidInference.
- Nemotron Speech Streaming EN 0.6B: NVIDIA, licensed by NVIDIA Corporation under the NVIDIA Open Model License. Core ML conversion by FluidInference.
- LS-EEND speaker diarization: Liang and Li, MIT per the FluidInference model card. Core ML conversion by FluidInference.
- CAM++ speaker model: 3D-Speaker / ModelScope, Apache License 2.0. Core ML conversion by FluidInference.
- multilingual-e5-base: intfloat, MIT. ONNX conversion by Xenova.

## Installed separately, only if you turn on Speak as

- BlackHole 2ch: Existential Audio Inc., GPL-3.0. Mimeet does not include BlackHole: it downloads the official installer from its makers when you ask, and you install it.

## Services you may connect

Anthropic, ElevenLabs, Deepgram, Soniox and Pokee are independent services used under your own account and their terms. Their names are trademarks of their owners. Mimeet is not affiliated with or endorsed by them.
