// Atomics with explicit ordering for the ring seqlock and the real-time queues. Swift pointer stores give no ordering on arm64,
// so every index shared with an audio callback goes through here.
#pragma once
#include <stdint.h>
#include <stddef.h>

uint64_t mc_load_acquire_u64(const volatile uint64_t *p);
uint64_t mc_load_relaxed_u64(const volatile uint64_t *p);
void mc_store_release_u64(volatile uint64_t *p, uint64_t v);
void mc_store_relaxed_u64(volatile uint64_t *p, uint64_t v);
void mc_fence_release(void);
void mc_fence_acquire(void);

// Seqlock writer helpers on a mapped ring header (seq at offset 48, write_index at 56, in both ring versions).
void mc_seq_begin(void *header);              // seq becomes odd, then release fence
void mc_seq_end(void *header, uint64_t write_index); // store write_index (release), seq becomes even (release)

// Lock-free single-producer single-consumer float buffer with chunk records (host time per chunk).
typedef struct {
    uint64_t host_time;   // mHostTime of the first frame
    uint32_t frames;
    uint32_t flags;       // bit0: frames are all zero (set by producer), bit1: injected zero
} mc_chunk_t;

typedef struct mc_spsc mc_spsc_t;
mc_spsc_t *mc_spsc_create(size_t float_capacity, size_t chunk_capacity);
void mc_spsc_destroy(mc_spsc_t *q);
// Producer (real-time thread): copies `frames` samples taken every `stride` floats from src. Returns 0 on overrun (dropped).
int mc_spsc_push(mc_spsc_t *q, const float *src, uint32_t frames, uint32_t stride, uint64_t host_time, uint32_t flags);
// Consumer: pops one chunk into dst (capacity dst_cap floats). Returns 1 if a chunk was popped.
int mc_spsc_pop(mc_spsc_t *q, float *dst, size_t dst_cap, mc_chunk_t *out);
uint64_t mc_spsc_overruns(mc_spsc_t *q);
void mc_spsc_reset(mc_spsc_t *q); // consumer side only, while the producer is stopped

// One prepared voice parent/attempt, float interleaved PCM. One producer and one hardware consumer.
// Allocation/destruction happen off callbacks; destruction requires both endpoints already stopped.
typedef struct mc_voice_pcm mc_voice_pcm_t;
typedef struct {
    uint64_t written_frames;
    uint64_t offered_frames;       // copied into device output, NOT proof of remote hearing
    uint64_t buffered_frames;
    uint64_t underrun_frames;      // zero padding, never consumed as source frames
    uint64_t inflight_callbacks;
    uint64_t inflight_writes;
    int cancelled;
    int fence_complete;           // cancellation published and all earlier callbacks finished
} mc_voice_pcm_status_t;
mc_voice_pcm_t *mc_voice_pcm_create(uint32_t capacity_frames, uint32_t channels);
void mc_voice_pcm_destroy(mc_voice_pcm_t *q);
// 1 accepted, 0 bounded backpressure, -1 invalid/closed/noncontiguous. No source frame is dropped.
int mc_voice_pcm_push(mc_voice_pcm_t *q, uint64_t first_frame, const float *pcm, uint32_t frames);
// Always fills dst; returns only real source frames offered. Real-time safe, no allocation/locks/I/O.
uint32_t mc_voice_pcm_pull(mc_voice_pcm_t *q, float *dst, uint32_t frames);
void mc_voice_pcm_status(const mc_voice_pcm_t *q, mc_voice_pcm_status_t *status);
// Atomic permanent admission/output fence. A pending callback requires a later coherent status.
void mc_voice_pcm_cancel_and_status(mc_voice_pcm_t *q, mc_voice_pcm_status_t *status);

// Fixed-slot FIFO of prepared parents. Control/producer owns allocation and
// publication; the hardware thread only pulls. Slots remain queryable until
// control explicitly retires their completed ticket.
typedef struct mc_voice_schedule mc_voice_schedule_t;
mc_voice_schedule_t *mc_voice_schedule_create(uint32_t slots, uint32_t capacity_frames);
void mc_voice_schedule_destroy(mc_voice_schedule_t *s);
int64_t mc_voice_schedule_prepare(mc_voice_schedule_t *s);
int mc_voice_schedule_push(mc_voice_schedule_t *s, uint64_t ticket, uint64_t first, const float *pcm, uint32_t frames);
void mc_voice_schedule_end(mc_voice_schedule_t *s, uint64_t ticket);
void mc_voice_schedule_cancel(mc_voice_schedule_t *s);
uint32_t mc_voice_schedule_pull_selected(mc_voice_schedule_t *s, float *out, uint32_t frames, int selected);
int mc_voice_schedule_status(mc_voice_schedule_t *s, uint64_t ticket, mc_voice_pcm_status_t *status);
int mc_voice_schedule_retire(mc_voice_schedule_t *s, uint64_t ticket);
void mc_voice_schedule_cancel_parent(mc_voice_schedule_t *s, uint64_t ticket);

// Command intervals by origin host time. One control thread begins and ends intervals (generations strictly increase); the
// processed input callback is the only reader. `apply` returns the newest generation it masked in the block, 0 when none.
typedef struct mc_voice_gate mc_voice_gate_t;
mc_voice_gate_t *mc_voice_gate_create(void);
void mc_voice_gate_destroy(mc_voice_gate_t *g);
int mc_voice_gate_begin(mc_voice_gate_t *g, uint64_t generation, uint64_t first_ns);
int mc_voice_gate_end(mc_voice_gate_t *g, uint64_t generation, uint64_t end_ns);
uint64_t mc_voice_gate_apply(mc_voice_gate_t *g, float *pcm, uint32_t frames, uint32_t rate, uint64_t first_origin_ns);

// Per-lane render progress page: the render callback publishes its count and host time; the checkpoint thread reads a coherent
// copy. The output epoch is set by control while the lane's callback is stopped.
typedef struct mc_lane_progress mc_lane_progress_t;
typedef struct { uint64_t callbacks; uint64_t last_host_ns; uint64_t output_epoch; } mc_lane_progress_snapshot_t;
mc_lane_progress_t *mc_lane_progress_create(void);
void mc_lane_progress_destroy(mc_lane_progress_t *p);
void mc_lane_progress_publish(mc_lane_progress_t *p, uint64_t host_ns);
void mc_lane_progress_set_epoch(mc_lane_progress_t *p, uint64_t output_epoch);
// 1 with a coherent copy; 0 when the writer kept writing during every try (the caller reads again on its next pass).
int mc_lane_progress_read(const mc_lane_progress_t *p, mc_lane_progress_snapshot_t *out);
