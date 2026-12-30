#pragma once

#include <stdbool.h>
#include <stdint.h>
#include <dispatch/dispatch.h>

// One heartbeat counter serves all sessions/apps. Demand and capture are
// distinct: a failed start must not require every client to go idle to retry.
typedef struct {
    uint32_t previous;
    uint64_t expiresAt;
    uint64_t retryAt;
    bool requested;
    bool idleFramePending;
} SimCamDemand;

typedef enum {
    SimCamDemandWait,
    SimCamDemandStart,
    SimCamDemandStop,
    SimCamDemandPublishIdle,
} SimCamDemandAction;

static inline SimCamDemandAction SimCamPollDemand(SimCamDemand *state, uint32_t sequence,
                                                 uint64_t now, bool running) {
    if (sequence != state->previous) {
        state->previous = sequence;
        state->expiresAt = now + 600 * NSEC_PER_MSEC;
    }
    if (now < state->expiresAt) {
        state->requested = true;
        if (running || now < state->retryAt) return SimCamDemandWait;
        // Bound discovery and permission failures to one attempt per second.
        state->retryAt = now + NSEC_PER_SEC;
        return SimCamDemandStart;
    }
    if (state->requested) {
        state->requested = false;
        state->retryAt = 0;
        return SimCamDemandStop;
    }
    return state->idleFramePending ? SimCamDemandPublishIdle : SimCamDemandWait;
}
