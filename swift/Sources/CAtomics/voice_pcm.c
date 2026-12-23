#include "catomics.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>

struct mc_voice_pcm {
    float *samples;
    uint32_t capacity, channels;
    _Atomic uint64_t written, read, offered, underrun, callbacks, writers;
    _Atomic int cancelled;
};

mc_voice_pcm_t *mc_voice_pcm_create(uint32_t capacity, uint32_t channels) {
    if (!capacity || !channels || channels > 32 || capacity > SIZE_MAX / channels / sizeof(float)) return NULL;
    mc_voice_pcm_t *q = calloc(1, sizeof(*q));
    if (!q) return NULL;
    q->samples = calloc((size_t)capacity * channels, sizeof(float));
    if (!q->samples) { free(q); return NULL; }
    q->capacity = capacity; q->channels = channels;
    atomic_init(&q->written, 0); atomic_init(&q->read, 0); atomic_init(&q->offered, 0);
    atomic_init(&q->underrun, 0); atomic_init(&q->callbacks, 0); atomic_init(&q->writers, 0); atomic_init(&q->cancelled, 0);
    return q;
}
void mc_voice_pcm_destroy(mc_voice_pcm_t *q) {
    if (!q) return;
    free(q->samples); free(q);
}
int mc_voice_pcm_push(mc_voice_pcm_t *q, uint64_t first, const float *pcm, uint32_t frames) {
    if (!q || !pcm || !frames || frames > q->capacity || first > UINT64_MAX - frames) return -1;
    atomic_fetch_add_explicit(&q->writers, 1, memory_order_seq_cst);
    int result = -1;
    uint64_t written = atomic_load_explicit(&q->written, memory_order_relaxed);
    if (atomic_load_explicit(&q->cancelled, memory_order_seq_cst) || written != first) goto finish;
    uint64_t read = atomic_load_explicit(&q->read, memory_order_acquire);
    if (written - read + frames > q->capacity) { result = 0; goto finish; }
    size_t at = (size_t)(written % q->capacity), count = frames;
    size_t first_count = count < q->capacity - at ? count : q->capacity - at;
    memcpy(q->samples + at * q->channels, pcm, first_count * q->channels * sizeof(float));
    if (count > first_count) memcpy(q->samples, pcm + first_count * q->channels, (count - first_count) * q->channels * sizeof(float));
    if (atomic_load_explicit(&q->cancelled, memory_order_seq_cst)) goto finish;
    atomic_store_explicit(&q->written, written + frames, memory_order_release); result = 1;
finish:
    atomic_fetch_sub_explicit(&q->writers, 1, memory_order_seq_cst);
    return result;
}
uint32_t mc_voice_pcm_pull(mc_voice_pcm_t *q, float *dst, uint32_t frames) {
    if (!q || !dst || !frames || (size_t)frames > SIZE_MAX / q->channels / sizeof(float)) return 0;
    atomic_fetch_add_explicit(&q->callbacks, 1, memory_order_seq_cst);
    memset(dst, 0, (size_t)frames * q->channels * sizeof(float));
    uint32_t count = 0;
    if (atomic_load_explicit(&q->cancelled, memory_order_seq_cst)) goto finish;
    uint64_t read = atomic_load_explicit(&q->read, memory_order_relaxed);
    uint64_t written = atomic_load_explicit(&q->written, memory_order_acquire), available = written - read;
    count = (uint32_t)(available < frames ? available : frames);
    size_t at = (size_t)(read % q->capacity);
    size_t first_count = count < q->capacity - at ? count : q->capacity - at;
    memcpy(dst, q->samples + at * q->channels, first_count * q->channels * sizeof(float));
    if (count > first_count) memcpy(dst + first_count * q->channels, q->samples, (count - first_count) * q->channels * sizeof(float));
    atomic_store_explicit(&q->read, read + count, memory_order_release);
    atomic_fetch_add_explicit(&q->offered, count, memory_order_seq_cst);
    atomic_fetch_add_explicit(&q->underrun, frames - count, memory_order_relaxed);
finish:
    atomic_fetch_sub_explicit(&q->callbacks, 1, memory_order_seq_cst);
    return count;
}
void mc_voice_pcm_status(const mc_voice_pcm_t *q, mc_voice_pcm_status_t *s) {
    if (!q || !s) return;
    s->cancelled = atomic_load_explicit(&q->cancelled, memory_order_seq_cst);
    s->inflight_callbacks = atomic_load_explicit(&q->callbacks, memory_order_seq_cst);
    s->inflight_writes = atomic_load_explicit(&q->writers, memory_order_seq_cst);
    s->offered_frames = atomic_load_explicit(&q->offered, memory_order_seq_cst);
    uint64_t read = atomic_load_explicit(&q->read, memory_order_acquire);
    s->written_frames = atomic_load_explicit(&q->written, memory_order_acquire);
    s->buffered_frames = s->written_frames - read;
    s->underrun_frames = atomic_load_explicit(&q->underrun, memory_order_relaxed);
    s->fence_complete = s->cancelled && s->inflight_callbacks == 0;
}
void mc_voice_pcm_cancel_and_status(mc_voice_pcm_t *q, mc_voice_pcm_status_t *s) {
    if (!q || !s) return;
    atomic_store_explicit(&q->cancelled, 1, memory_order_seq_cst);
    mc_voice_pcm_status(q, s);
}
