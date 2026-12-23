// WebRTC AEC3 behind a plain C interface for Swift. Mono, 10 ms frames of rate/100 samples. Construction and destruction are not
// audio-callback work; render and capture of one instance run on one thread.
#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct mc_aec mc_aec_t;
mc_aec_t *mc_aec_create(void);
// Unsupported rates return NULL. Construction/destruction are not audio-callback work.
mc_aec_t *mc_aec_create_rate(int sample_rate);
int mc_aec_frame_samples(const mc_aec_t *a);
void mc_aec_destroy(mc_aec_t *a);
// the far end: what the speakers play, one 10 ms frame
void mc_aec_render(mc_aec_t *a, const int16_t *frame160);
// the mic, one 10 ms frame, echo removed in place
void mc_aec_capture(mc_aec_t *a, int16_t *frame160);
// Return 1 only for the exact prepared frame size; invalid/null input is not touched.
int mc_aec_render_frame(mc_aec_t *a, const int16_t *frame, int samples);
int mc_aec_capture_frame(mc_aec_t *a, int16_t *frame, int samples);
// echo return loss (dB), its enhancement by the canceller (dB) and the delay it found (ms)
void mc_aec_metrics(mc_aec_t *a, double *erl_db, double *erle_db, int *delay_ms);

// The return-echo stage: its own lifecycle around a fresh, unmodified AEC3 instance whose normal ProcessCapture output is the result.
// Rates 16, 32 and 48 kHz; `num_filters` is the delay estimator's filter count (search window grows with it). NULL when the rate is
// unsupported or the configuration does not validate.
typedef struct mc_return_aec mc_return_aec_t;
mc_return_aec_t *mc_return_aec_create(int sample_rate, int num_filters);
void mc_return_aec_destroy(mc_return_aec_t *a);
int mc_return_aec_frame_samples(const mc_return_aec_t *a);
// The reference: one 10 ms frame of what was emitted. Returns 1 when the frame had the prepared size.
int mc_return_aec_render(mc_return_aec_t *a, const int16_t *frame, int samples);
// One 10 ms frame of the remote capture, processed in place: full-band high-pass, band split, echo removal, band merge.
int mc_return_aec_capture(mc_return_aec_t *a, int16_t *frame, int samples);
void mc_return_aec_metrics(mc_return_aec_t *a, double *erl_db, double *erle_db, int *delay_ms);
#ifdef __cplusplus
}
#endif
