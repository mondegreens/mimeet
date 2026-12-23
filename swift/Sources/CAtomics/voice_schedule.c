#include "catomics.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    mc_voice_pcm_t *pcm;
    _Atomic uint64_t ticket;
    _Atomic int state; // 0 free, 1 open, 2 ended, 3 consumed
} slot;
struct mc_voice_schedule {
    uint32_t capacity, frames;
    slot *slots;
    _Atomic uint64_t head, tail;
};
mc_voice_schedule_t *mc_voice_schedule_create(uint32_t count, uint32_t frames) {
    if (!count || count > 128 || !frames) return NULL;
    mc_voice_schedule_t *s = calloc(1, sizeof(*s)); if (!s) return NULL;
    s->slots = calloc(count, sizeof(slot)); if (!s->slots) { free(s); return NULL; }
    s->capacity = count; s->frames = frames;
    atomic_init(&s->head, 0); atomic_init(&s->tail, 0);
    for (uint32_t i = 0; i < count; i++) { atomic_init(&s->slots[i].state, 0); atomic_init(&s->slots[i].ticket, UINT64_MAX); }
    return s;
}
void mc_voice_schedule_destroy(mc_voice_schedule_t *s) {
    if (!s) return;
    for (uint32_t i = 0; i < s->capacity; i++) mc_voice_pcm_destroy(s->slots[i].pcm);
    free(s->slots); free(s);
}
int64_t mc_voice_schedule_prepare(mc_voice_schedule_t *s) {
    if (!s) return -1;
    uint64_t t = atomic_load_explicit(&s->tail, memory_order_relaxed);
    if (t >= INT64_MAX) return -1;
    slot *p = &s->slots[t % s->capacity];
    if (atomic_load_explicit(&p->state, memory_order_acquire) != 0) return -1;
    mc_voice_pcm_t *q = mc_voice_pcm_create(s->frames, 1); if (!q) return -1;
    mc_voice_pcm_destroy(p->pcm); p->pcm = q;
    atomic_store_explicit(&p->ticket, t, memory_order_relaxed);
    atomic_store_explicit(&p->state, 1, memory_order_release);
    atomic_store_explicit(&s->tail, t + 1, memory_order_release);
    return (int64_t)t;
}
static slot *find(mc_voice_schedule_t *s, uint64_t ticket) {
    if (!s) return NULL;
    slot *p = &s->slots[ticket % s->capacity];
    if (!atomic_load_explicit(&p->state, memory_order_acquire) || atomic_load_explicit(&p->ticket, memory_order_relaxed) != ticket) return NULL;
    return p;
}
int mc_voice_schedule_push(mc_voice_schedule_t *s, uint64_t t, uint64_t first, const float *pcm, uint32_t frames) {
    slot *p = find(s, t); if (!p || atomic_load_explicit(&p->state, memory_order_acquire) != 1) return -1;
    return mc_voice_pcm_push(p->pcm, first, pcm, frames);
}
void mc_voice_schedule_end(mc_voice_schedule_t *s, uint64_t t) {
    slot *p = find(s, t); if (!p) return;
    int expected = 1; atomic_compare_exchange_strong_explicit(&p->state, &expected, 2, memory_order_release, memory_order_relaxed);
}
void mc_voice_schedule_cancel(mc_voice_schedule_t *s) {
    if (!s) return;
    uint64_t h = atomic_load_explicit(&s->head, memory_order_acquire), t = atomic_load_explicit(&s->tail, memory_order_acquire);
    for (; h < t; h++) {
        slot *p = find(s, h); if (!p) continue;
        mc_voice_pcm_status_t status; mc_voice_pcm_cancel_and_status(p->pcm, &status);
        int expected = 1;
        atomic_compare_exchange_strong_explicit(&p->state, &expected, 2, memory_order_release, memory_order_relaxed);
    }
}
uint32_t mc_voice_schedule_pull_selected(mc_voice_schedule_t *s, float *out, uint32_t frames, int selected) {
    if (!s || !out || !frames) return 0;
    memset(out, 0, frames * sizeof(float)); uint32_t offset = 0;
    while (offset < frames) {
        uint64_t h = atomic_load_explicit(&s->head, memory_order_relaxed);
        if (h == atomic_load_explicit(&s->tail, memory_order_acquire)) break;
        slot *p = find(s, h); if (!p) break;
        mc_voice_pcm_status_t before; mc_voice_pcm_status(p->pcm, &before);
        if (!selected && !before.cancelled) break;
        uint32_t n = mc_voice_pcm_pull(p->pcm, out + offset, frames - offset); offset += n;
        mc_voice_pcm_status_t status; mc_voice_pcm_status(p->pcm, &status);
        if (atomic_load_explicit(&p->state, memory_order_acquire) == 2 && (!status.buffered_frames || status.cancelled)) {
            atomic_store_explicit(&p->state, 3, memory_order_release);
            atomic_store_explicit(&s->head, h + 1, memory_order_release);
        } else break;
    }
    return offset;
}
int mc_voice_schedule_status(mc_voice_schedule_t *s, uint64_t t, mc_voice_pcm_status_t *status) {
    slot *p = find(s, t); if (!p) return 0;
    mc_voice_pcm_status(p->pcm, status);
    return atomic_load_explicit(&p->state, memory_order_acquire) == 3 ? 2 : 1;
}
int mc_voice_schedule_retire(mc_voice_schedule_t *s, uint64_t t) {
    slot *p = find(s, t); if (!p || atomic_load_explicit(&p->state, memory_order_acquire) != 3) return 0;
    mc_voice_pcm_status_t status; mc_voice_pcm_status(p->pcm, &status);
    if (status.inflight_callbacks || status.inflight_writes) return 0;
    atomic_store_explicit(&p->state, 0, memory_order_release); return 1;
}
void mc_voice_schedule_cancel_parent(mc_voice_schedule_t *s, uint64_t ticket) {
    slot *p = find(s, ticket); if (!p) return;
    mc_voice_pcm_status_t status; mc_voice_pcm_cancel_and_status(p->pcm, &status);
    int expected = 1;
    atomic_compare_exchange_strong_explicit(&p->state, &expected, 2, memory_order_release, memory_order_relaxed);
}
