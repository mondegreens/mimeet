#include "mc_aec.h"
#include <memory>
#include "api/audio/echo_canceller3_config.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"
#include "modules/audio_processing/audio_buffer.h"
#include "modules/audio_processing/high_pass_filter.h"

struct mc_aec {
  explicit mc_aec(int sample_rate) : rate(sample_rate), cfg(sample_rate, 1) {}
  int rate;
  std::unique_ptr<webrtc::EchoCanceller3> ec;
  std::unique_ptr<webrtc::HighPassFilter> hpf;
  std::unique_ptr<webrtc::AudioBuffer> render, capture;
  webrtc::StreamConfig cfg;
};

extern "C" mc_aec_t *mc_aec_create(void) {
  return mc_aec_create_rate(16000);
}
extern "C" mc_aec_t *mc_aec_create_rate(int rate) {
  if (rate != 16000 && rate != 32000 && rate != 48000) return nullptr;
  auto a = std::make_unique<mc_aec>(rate);
  webrtc::EchoCanceller3Config c;
  a->ec = std::make_unique<webrtc::EchoCanceller3>(c, std::nullopt, rate, 1, 1);
  a->hpf = std::make_unique<webrtc::HighPassFilter>(rate, 1);
  a->render = std::make_unique<webrtc::AudioBuffer>(rate, 1, rate, 1, rate, 1);
  a->capture = std::make_unique<webrtc::AudioBuffer>(rate, 1, rate, 1, rate, 1);
  return a.release();
}
extern "C" int mc_aec_frame_samples(const mc_aec_t *a) {
  return a ? a->rate / 100 : 0;
}
extern "C" void mc_aec_destroy(mc_aec_t *a) { delete a; }
extern "C" void mc_aec_render(mc_aec_t *a, const int16_t *f) {
  if (a && a->rate == 16000) mc_aec_render_frame(a, f, 160);
}
extern "C" int mc_aec_render_frame(mc_aec_t *a, const int16_t *f, int samples) {
  if (!a || !f || samples != mc_aec_frame_samples(a)) return 0;
  a->render->CopyFrom(f, a->cfg);
  if (a->rate > 16000) a->render->SplitIntoFrequencyBands();
  a->ec->AnalyzeRender(a->render.get());
  return 1;
}
extern "C" void mc_aec_capture(mc_aec_t *a, int16_t *f) {
  if (a && a->rate == 16000) mc_aec_capture_frame(a, f, 160);
}
extern "C" int mc_aec_capture_frame(mc_aec_t *a, int16_t *f, int samples) {
  if (!a || !f || samples != mc_aec_frame_samples(a)) return 0;
  a->capture->CopyFrom(f, a->cfg);
  a->hpf->Process(a->capture.get(), false);
  a->ec->AnalyzeCapture(a->capture.get());
  if (a->rate > 16000) a->capture->SplitIntoFrequencyBands();
  a->ec->ProcessCapture(a->capture.get(), false);
  if (a->rate > 16000) a->capture->MergeFrequencyBands();
  a->capture->CopyTo(a->cfg, f);
  return 1;
}
extern "C" void mc_aec_metrics(mc_aec_t *a, double *erl, double *erle, int *delay) {
  if (!a || !erl || !erle || !delay) return;
  auto m = a->ec->GetMetrics();
  *erl = m.echo_return_loss; *erle = m.echo_return_loss_enhancement; *delay = m.delay_ms;
}

struct mc_return_aec {
  mc_return_aec(int sample_rate) : rate(sample_rate), cfg(sample_rate, 1) {}
  int rate;
  std::unique_ptr<webrtc::EchoCanceller3> ec;
  std::unique_ptr<webrtc::HighPassFilter> hpf;
  std::unique_ptr<webrtc::AudioBuffer> render, capture;
  webrtc::StreamConfig cfg;
};

extern "C" mc_return_aec_t *mc_return_aec_create(int rate, int num_filters) {
  if ((rate != 16000 && rate != 32000 && rate != 48000) || num_filters < 1) return nullptr;
  webrtc::EchoCanceller3Config config;
  config.delay.num_filters = static_cast<size_t>(num_filters);
  if (!webrtc::EchoCanceller3Config::Validate(&config)) return nullptr;
  auto a = std::make_unique<mc_return_aec>(rate);
  a->ec = std::make_unique<webrtc::EchoCanceller3>(config, std::nullopt, rate, 1, 1);
  a->hpf = std::make_unique<webrtc::HighPassFilter>(rate, 1);
  a->render = std::make_unique<webrtc::AudioBuffer>(rate, 1, rate, 1, rate, 1);
  a->capture = std::make_unique<webrtc::AudioBuffer>(rate, 1, rate, 1, rate, 1);
  return a.release();
}
extern "C" void mc_return_aec_destroy(mc_return_aec_t *a) { delete a; }
extern "C" int mc_return_aec_frame_samples(const mc_return_aec_t *a) { return a ? a->rate / 100 : 0; }
extern "C" int mc_return_aec_render(mc_return_aec_t *a, const int16_t *f, int samples) {
  if (!a || !f || samples != mc_return_aec_frame_samples(a)) return 0;
  a->render->CopyFrom(f, a->cfg);
  if (a->rate > 16000) a->render->SplitIntoFrequencyBands();
  a->ec->AnalyzeRender(a->render.get());
  return 1;
}
extern "C" int mc_return_aec_capture(mc_return_aec_t *a, int16_t *f, int samples) {
  if (!a || !f || samples != mc_return_aec_frame_samples(a)) return 0;
  a->capture->CopyFrom(f, a->cfg);
  a->hpf->Process(a->capture.get(), false);
  a->ec->AnalyzeCapture(a->capture.get());
  if (a->rate > 16000) a->capture->SplitIntoFrequencyBands();
  a->ec->ProcessCapture(a->capture.get(), false);
  if (a->rate > 16000) a->capture->MergeFrequencyBands();
  a->capture->CopyTo(a->cfg, f);
  return 1;
}
extern "C" void mc_return_aec_metrics(mc_return_aec_t *a, double *erl, double *erle, int *delay) {
  if (!a || !erl || !erle || !delay) return;
  auto m = a->ec->GetMetrics();
  *erl = m.echo_return_loss; *erle = m.echo_return_loss_enhancement; *delay = m.delay_ms;
}
