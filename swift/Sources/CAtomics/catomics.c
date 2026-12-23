#include "catomics.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#define A(p) ((_Atomic uint64_t *)(p))
uint64_t mc_load_acquire_u64(const volatile uint64_t *p) { return atomic_load_explicit(A(p), memory_order_acquire); }
uint64_t mc_load_relaxed_u64(const volatile uint64_t *p) { return atomic_load_explicit(A(p), memory_order_relaxed); }
void mc_store_release_u64(volatile uint64_t *p, uint64_t v) { atomic_store_explicit(A(p), v, memory_order_release); }
void mc_store_relaxed_u64(volatile uint64_t *p, uint64_t v) { atomic_store_explicit(A(p), v, memory_order_relaxed); }
void mc_fence_release(void) { atomic_thread_fence(memory_order_release); }
void mc_fence_acquire(void) { atomic_thread_fence(memory_order_acquire); }

void mc_seq_begin(void *h) {
    volatile uint64_t *seq = (volatile uint64_t *)((char *)h + 48);
    uint64_t s = atomic_load_explicit(A(seq), memory_order_relaxed);
    atomic_store_explicit(A(seq), s | 1u, memory_order_relaxed);   // odd
    atomic_thread_fence(memory_order_release);
}
void mc_seq_end(void *h, uint64_t wi) {
    volatile uint64_t *seq = (volatile uint64_t *)((char *)h + 48);
    volatile uint64_t *w = (volatile uint64_t *)((char *)h + 56);
    atomic_store_explicit(A(w), wi, memory_order_release);
    uint64_t s = atomic_load_explicit(A(seq), memory_order_relaxed);
    atomic_store_explicit(A(seq), (s | 1u) + 1u, memory_order_release); // even
}

struct mc_spsc {
    float *data; size_t cap;
    mc_chunk_t *chunks; size_t ccap;
    _Atomic uint64_t head;   // floats written (producer)
    _Atomic uint64_t tail;   // floats read (consumer)
    _Atomic uint64_t chead;  // chunks written
    _Atomic uint64_t ctail;  // chunks read
    _Atomic uint64_t overruns;
};

mc_spsc_t *mc_spsc_create(size_t cap, size_t ccap) {
    mc_spsc_t *q = calloc(1, sizeof(*q));
    q->data = calloc(cap, sizeof(float)); q->cap = cap;
    q->chunks = calloc(ccap, sizeof(mc_chunk_t)); q->ccap = ccap;
    return q;
}
void mc_spsc_destroy(mc_spsc_t *q) { if (!q) return; free(q->data); free(q->chunks); free(q); }

int mc_spsc_push(mc_spsc_t *q, const float *src, uint32_t frames, uint32_t stride, uint64_t ht, uint32_t flags) {
    uint64_t h = atomic_load_explicit(&q->head, memory_order_relaxed);
    uint64_t t = atomic_load_explicit(&q->tail, memory_order_acquire);
    uint64_t ch = atomic_load_explicit(&q->chead, memory_order_relaxed);
    uint64_t ct = atomic_load_explicit(&q->ctail, memory_order_acquire);
    if (h - t + frames > q->cap || ch - ct + 1 > q->ccap) {
        atomic_fetch_add_explicit(&q->overruns, 1, memory_order_relaxed);
        return 0;
    }
    int allzero = 1;
    for (uint32_t i = 0; i < frames; i++) {
        float v = src ? src[(size_t)i * stride] : 0.0f;
        if (v != 0.0f) allzero = 0;
        q->data[(h + i) % q->cap] = v;
    }
    mc_chunk_t *c = &q->chunks[ch % q->ccap];
    c->host_time = ht; c->frames = frames; c->flags = flags | (allzero ? 1u : 0u);
    atomic_store_explicit(&q->head, h + frames, memory_order_release);
    atomic_store_explicit(&q->chead, ch + 1, memory_order_release);
    return 1;
}

int mc_spsc_pop(mc_spsc_t *q, float *dst, size_t dst_cap, mc_chunk_t *out) {
    uint64_t ct = atomic_load_explicit(&q->ctail, memory_order_relaxed);
    uint64_t ch = atomic_load_explicit(&q->chead, memory_order_acquire);
    if (ct == ch) return 0;
    mc_chunk_t c = q->chunks[ct % q->ccap];
    uint64_t t = atomic_load_explicit(&q->tail, memory_order_relaxed);
    size_t n = c.frames < dst_cap ? c.frames : dst_cap;
    for (size_t i = 0; i < n; i++) dst[i] = q->data[(t + i) % q->cap];
    *out = c; out->frames = (uint32_t)n;
    atomic_store_explicit(&q->tail, t + c.frames, memory_order_release);
    atomic_store_explicit(&q->ctail, ct + 1, memory_order_release);
    return 1;
}
uint64_t mc_spsc_overruns(mc_spsc_t *q) { return atomic_load_explicit(&q->overruns, memory_order_relaxed); }
void mc_spsc_reset(mc_spsc_t *q) {
    atomic_store(&q->tail, atomic_load(&q->head));
    atomic_store(&q->ctail, atomic_load(&q->chead));
}
