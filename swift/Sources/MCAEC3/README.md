# MCAEC3: WebRTC AEC3 for capture's echo cancellation (spec B1-09, open problem P1)

What it is: the echo canceller of WebRTC (AEC3) and only what it needs, behind a C interface (`include/mc_aec.h`):
16/32/48 kHz mono, 10 ms frames via the checked `mc_aec_create_rate` / `mc_aec_*_frame` interface.
Legacy `mc_aec_create` / `mc_aec_render` / `mc_aec_capture` remain 16 kHz only. Full-rate capture high-pass/analysis
precedes split-band processing; higher-rate render is split before analysis and capture is merged before export.
The normal AEC3 output is retained; no internal linear-output patch. This interface change does not establish acoustic quality.

Where it comes from:
- `webrtc/`: a subset of webrtc-audio-processing 2.1 (freedesktop.org, the PulseAudio packaging of WebRTC's audio processing),
  `https://freedesktop.org/software/pulseaudio/webrtc-audio-processing/webrtc-audio-processing-2.1.tar.xz`, 604,192 bytes,
  SHA-256 `ae9302824b2038d394f10213cab05312c564a038434269f11dbf68f511f9f9fe`, downloaded 18 Dec 2026 with the owner's yes.
  Licence: BSD 3-clause (`LICENSE-webrtc`) with Google's patent grant (`PATENTS-webrtc`). Files unchanged but one comment line in
  `rtc_base/memory/aligned_malloc.cc` (an upstream reference link, removed by the export's privacy scan; no code changed).
- `abseil/`: the 35 abseil headers that subset includes, from abseil 20260817 (Apache 2.0, `LICENSE-abseil`). One change:
  `absl/base/nullability.h` ends with the `absl::Nullable` / `absl::Nonnull` aliases that WebRTC 2.1 still uses and newer
  abseil removed (marked in the file). No abseil library is linked: `absl_compat.cc` gives the two number formatters
  WebRTC's logging reaches through `absl::StrCat`, as plain `snprintf`, and the length-error delegate abseil's string
  helpers call (the debug build links it; release optimizes the call away).
- `mc_aec.cc`, `absl_compat.cc`, `include/mc_aec.h`: Mimeet's own.

Which files: the AEC3 sources (`modules/audio_processing/aec3`), the high-pass filter, the audio buffer and its band
splitting, the Ooura FFT and the sinc resampler (NEON variants: capture builds for arm64 only), and the `rtc_base` /
`system_wrappers` pieces they link to; every header is the exact set `clang -MM` reports for them (129 WebRTC, 35 abseil).

Measured before it went in (a 27 s synthetic call: the far end through a 60 ms room into the mic, the near end once over it
and once alone): echo alone 34.8 dB lower, the near end alone changed by −0.3 dB, the near end in double talk −1.6 dB, delay
found 56 ms; 0.10 s of CPU for the 27 s (0.4 % of one core), 9.5 MB.

To update: download the new release, check its hash, copy the same file list (sources from the build, headers from
`clang -MM`), keep the nullability aliases if the WebRTC code still needs them, and rerun the capture echo test.
