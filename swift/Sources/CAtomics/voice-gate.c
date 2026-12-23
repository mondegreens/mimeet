#include "catomics.h"
#include <stdatomic.h>
#include <stdlib.h>

#define GATE_SLOTS 256
#define OPEN_END UINT64_MAX

typedef struct {
    _Atomic uint64_t seq;        // odd while the control thread writes the slot
    _Atomic uint64_t generation;
    _Atomic uint64_t first;      // origin host time of the first masked sample
    _Atomic uint64_t end;        // origin host time after the last masked sample; OPEN_END while held
} gate_slot;

struct mc_voice_gate {
    _Atomic uint64_t count;
    gate_slot slots[GATE_SLOTS];
};

mc_voice_gate_t *mc_voice_gate_create(void) {
    mc_voice_gate_t *g = calloc(1, sizeof(mc_voice_gate_t));
    if (!g) return NULL;
    atomic_init(&g->count, 0);
    for (unsigned i = 0; i < GATE_SLOTS; i++) {
        atomic_init(&g->slots[i].seq, 0); atomic_init(&g->slots[i].generation, 0);
        atomic_init(&g->slots[i].first, 0); atomic_init(&g->slots[i].end, 0);
    }
    return g;
}
void mc_voice_gate_destroy(mc_voice_gate_t *g) { free(g); }

// The slot is marked in progress and published before its interval is written, so a callback that reads the gate during a press
// always sees the press, as an in-progress slot that masks its whole block: command audio is never let through by the race.
int mc_voice_gate_begin(mc_voice_gate_t *g, uint64_t generation, uint64_t first_ns) {
    if (!g || generation == 0) return 0;
    uint64_t n = atomic_load_explicit(&g->count, memory_order_relaxed);
    if (n > 0) {
        gate_slot *last = &g->slots[(n - 1) % GATE_SLOTS];
        if (atomic_load_explicit(&last->generation, memory_order_relaxed) >= generation) return 0;
    }
    gate_slot *s = &g->slots[n % GATE_SLOTS];
    atomic_fetch_add_explicit(&s->seq, 1, memory_order_acq_rel);
    atomic_store_explicit(&g->count, n + 1, memory_order_release);
    atomic_store_explicit(&s->generation, generation, memory_order_relaxed);
    atomic_store_explicit(&s->first, first_ns, memory_order_relaxed);
    atomic_store_explicit(&s->end, OPEN_END, memory_order_relaxed);
    atomic_fetch_add_explicit(&s->seq, 1, memory_order_release);
    return 1;
}

// Ends the open interval of `generation` exactly once; a second end (a timeout racing the release) changes nothing.
int mc_voice_gate_end(mc_voice_gate_t *g, uint64_t generation, uint64_t end_ns) {
    if (!g) return 0;
    uint64_t n = atomic_load_explicit(&g->count, memory_order_acquire);
    uint64_t oldest = n > GATE_SLOTS ? n - GATE_SLOTS : 0;
    for (uint64_t i = n; i > oldest; i--) {
        gate_slot *s = &g->slots[(i - 1) % GATE_SLOTS];
        if (atomic_load_explicit(&s->generation, memory_order_relaxed) != generation) continue;
        uint64_t open = OPEN_END;
        return atomic_compare_exchange_strong_explicit(&s->end, &open, end_ns, memory_order_release, memory_order_relaxed) ? 1 : 0;
    }
    return 0;
}

// Zeroes every sample whose origin time (`first_origin_ns` + index / rate) lies inside an interval, splitting a straddling block
// sample by sample. No allocation, lock or system call; a slot being written masks the whole block (fail closed, never skipped).
uint64_t mc_voice_gate_apply(mc_voice_gate_t *g, float *pcm, uint32_t frames, uint32_t rate, uint64_t first_origin_ns) {
    if (!g || !pcm || !frames || !rate) return 0;
    uint64_t applied = 0;
    uint64_t n = atomic_load_explicit(&g->count, memory_order_acquire), oldest = n > GATE_SLOTS ? n - GATE_SLOTS : 0;
    uint64_t block_end_ns = first_origin_ns + (uint64_t)frames * 1000000000ULL / rate;
    for (uint64_t slot = oldest; slot < n; slot++) {
        gate_slot *s = &g->slots[slot % GATE_SLOTS];
        uint64_t s1 = atomic_load_explicit(&s->seq, memory_order_acquire);
        uint64_t generation = atomic_load_explicit(&s->generation, memory_order_relaxed);
        uint64_t a = atomic_load_explicit(&s->first, memory_order_relaxed);
        uint64_t b = atomic_load_explicit(&s->end, memory_order_acquire);
        uint64_t s2 = atomic_load_explicit(&s->seq, memory_order_acquire);
        if ((s1 & 1) || s1 != s2) {
            for (uint32_t j = 0; j < frames; j++) pcm[j] = 0;
            return generation > applied ? generation : applied;
        }
        if (b <= first_origin_ns || a >= block_end_ns) continue;
        for (uint32_t j = 0; j < frames; j++) {
            uint64_t ns = first_origin_ns + (uint64_t)j * 1000000000ULL / rate;
            if (ns >= a && ns < b) pcm[j] = 0;
        }
        if (generation > applied) applied = generation;
    }
    return applied;
}

struct mc_lane_progress {
    _Atomic uint64_t seq;
    _Atomic uint64_t callbacks;
    _Atomic uint64_t last_host_ns;
    _Atomic uint64_t output_epoch;
};

mc_lane_progress_t *mc_lane_progress_create(void) {
    mc_lane_progress_t *p = calloc(1, sizeof(mc_lane_progress_t));
    if (!p) return NULL;
    atomic_init(&p->seq, 0); atomic_init(&p->callbacks, 0); atomic_init(&p->last_host_ns, 0); atomic_init(&p->output_epoch, 0);
    return p;
}
void mc_lane_progress_destroy(mc_lane_progress_t *p) { free(p); }

void mc_lane_progress_publish(mc_lane_progress_t *p, uint64_t host_ns) {
    uint64_t s = atomic_load_explicit(&p->seq, memory_order_relaxed);
    atomic_store_explicit(&p->seq, s + 1, memory_order_relaxed);
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&p->callbacks, atomic_load_explicit(&p->callbacks, memory_order_relaxed) + 1, memory_order_relaxed);
    atomic_store_explicit(&p->last_host_ns, host_ns, memory_order_relaxed);
    atomic_store_explicit(&p->seq, s + 2, memory_order_release);
}

void mc_lane_progress_set_epoch(mc_lane_progress_t *p, uint64_t output_epoch) {
    atomic_store_explicit(&p->output_epoch, output_epoch, memory_order_release);
}

int mc_lane_progress_read(const mc_lane_progress_t *p, mc_lane_progress_snapshot_t *out) {
    mc_lane_progress_t *q = (mc_lane_progress_t *)p;
    for (int attempt = 0; attempt < 64; attempt++) {
        uint64_t s1 = atomic_load_explicit(&q->seq, memory_order_acquire);
        if (s1 & 1) continue;
        out->callbacks = atomic_load_explicit(&q->callbacks, memory_order_relaxed);
        out->last_host_ns = atomic_load_explicit(&q->last_host_ns, memory_order_relaxed);
        out->output_epoch = atomic_load_explicit(&q->output_epoch, memory_order_acquire);
        atomic_thread_fence(memory_order_acquire);
        if (atomic_load_explicit(&q->seq, memory_order_relaxed) == s1) return 1;
    }
    return 0;
}
