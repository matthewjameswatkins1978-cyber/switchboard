/**
 * SWB-VERIFY-001 — executable state-machine model of split-mailbox ownership.
 *
 * This is the *native baseline*: a hand-written transition relation plus a
 * deterministic breadth-first explorer. Nothing here is derived from
 * production code; it models the minimal behaviour the switchboard already has
 * (durable server store, delivery acknowledgement, one logical endpoint with
 * possibly two local projections, execution ownership as an application-level
 * convention) so that a defect can be exhibited and a repair checked.
 *
 * Two variants share one transition relation shape:
 *
 *   defective — delivery acknowledgement is written only into the local
 *               projection, execution ownership is local belief, and
 *               "actionable" is derived from "I have seen it and I have not
 *               locally finished it". This reproduces the recorded incident:
 *               the owner finishes, the second projection for the same durable
 *               endpoint still offers the work.
 *
 *   corrected — delivery acknowledgement is a single server-owned record,
 *               execution ownership is a server-arbitrated lease with a
 *               monotonically increasing fencing epoch, and a completion is
 *               only accepted while the completing session holds the current
 *               epoch. A projection that cannot prove freshness reports
 *               `stale`/`unknown` and never `actionable`.
 *
 * The model deliberately keeps the two concepts apart that production keeps
 * apart: ack (delivery) is not work state, and identity is not authorization.
 *
 * Invariant ids are stable and are referenced from research/verification/README.md.
 */

export const MESSAGES = ['m0', 'm1'];
export const SESSIONS = ['A', 'B'];
export const IDENTITY = 'e1';          // one durable endpoint projected twice
export const SCOPE_PRESENT = { A: true, B: true };

const clone = (s) => structuredClone(s);

/** Initial state: empty server, empty local projections, nothing crashed. */
export function init() {
  const server = {
    stored: Object.fromEntries(MESSAGES.map((m) => [m, false])),
    ack: Object.fromEntries(MESSAGES.map((m) => [m, false])),
    work: Object.fromEntries(MESSAGES.map((m) => [m, 'open'])), // open | done
    lease: Object.fromEntries(MESSAGES.map((m) => [m, { holder: null, epoch: 0 }])),
    terminal: Object.fromEntries(MESSAGES.map((m) => [m, null])), // { session, epoch } | null
  };
  // The external world is not behind the lease: an effect is a real write to
  // some other system that cannot check our fencing epoch.
  const world = {
    effects: Object.fromEntries(MESSAGES.map((m) => [m, 0])),
  };
  const local = {};
  for (const s of SESSIONS) {
    local[s] = {
      identity: IDENTITY,
      seen: Object.fromEntries(MESSAGES.map((m) => [m, false])),
      ackView: Object.fromEntries(MESSAGES.map((m) => [m, false])),
      workView: Object.fromEntries(MESSAGES.map((m) => [m, 'open'])), // open | done
      leaseView: Object.fromEntries(MESSAGES.map((m) => [m, { holder: null, epoch: 0 }])),
      crashed: false,
      completed: Object.fromEntries(MESSAGES.map((m) => [m, false])),
      executed: Object.fromEntries(MESSAGES.map((m) => [m, false])),
    };
  }
  return { server, world, local };
}

/**
 * Abstraction function: what this projection would tell its operator.
 * `current` is reserved for a view provably equal to the authoritative record.
 */
export function report(state, variant, s, m) {
  const l = state.local[s];
  if (l.workView[m] === 'done') return 'done';
  if (!l.seen[m]) return 'unknown';
  if (variant === 'defective') return 'actionable';
  const lease = state.server.lease[m];
  const view = l.leaseView[m];
  const holdsCurrent = view.holder === s && view.epoch === lease.epoch && lease.holder === s;
  if (state.server.work[m] === 'done') return 'done';       // learned by sync
  return holdsCurrent ? 'actionable' : 'stale';
}

/** Objective work truth: a terminal record exists on the single authoritative side. */
function workDone(state, variant, m) {
  if (variant === 'defective') {
    return SESSIONS.some((s) => state.local[s].workView[m] === 'done');
  }
  return state.server.work[m] === 'done';
}

/**
 * Transition relation. Each action returns a new state or null when not
 * enabled; the explorer enumerates every enabled action at every state.
 */
export function actions(state, variant) {
  const out = [];
  const push = (name, next) => out.push(next ? { name, state: next } : { name, disabled: true });

  for (const m of MESSAGES) {
    // --- server receives and stores the message -------------------------
    if (!state.server.stored[m]) {
      const n = clone(state);
      n.server.stored[m] = true;
      push(`store(${m})`, n);
    }

    for (const s of SESSIONS) {
      const l = state.local[s];

      // --- projection learns the durable record -------------------------
      if (state.server.stored[m] && !l.crashed) {
        const n = clone(state);
        n.local[s].seen[m] = true;
        n.local[s].ackView[m] = n.server.ack[m];
        n.local[s].leaseView[m] = clone(n.server.lease[m]);
        if (n.server.work[m] === 'done') n.local[s].workView[m] = 'done';
        push(`sync(${s},${m})`, n);
      }

      // --- delivery acknowledgement -------------------------------------
      if (l.seen[m] && !l.crashed && !l.ackView[m] && SCOPE_PRESENT[s]) {
        if (variant === 'defective') {
          const n = clone(state);
          n.local[s].ackView[m] = true;      // local-only: never reaches the server
          push(`ack(${s},${m})`, n);
        } else if (!state.server.ack[m]) {
          const n = clone(state);
          n.server.ack[m] = true;            // single authoritative record
          n.local[s].ackView[m] = true;
          push(`ack(${s},${m})`, n);
        }
      }

      // --- execution ownership ------------------------------------------
      if (l.seen[m] && !l.crashed && state.server.work[m] === 'open') {
        if (variant === 'defective') {
          if (l.workView[m] === 'open') {
            const n = clone(state);
            n.local[s].leaseView[m] = { holder: s, epoch: l.leaseView[m].epoch + 1 };
            push(`claim(${s},${m})`, n);     // local belief only
          }
        } else if (state.server.lease[m].holder !== s) {
          const n = clone(state);
          n.server.lease[m] = { holder: s, epoch: state.server.lease[m].epoch + 1 };
          n.local[s].leaseView[m] = clone(n.server.lease[m]);
          push(`claim(${s},${m})`, n);
        }
      }

      // --- terminal work outcome ----------------------------------------
      if (!l.crashed && l.workView[m] === 'open') {
        if (variant === 'defective') {
          // A local claim is the only thing an execution needs: it is never
          // arbitrated, so two projections can both believe they own the work.
          if (l.leaseView[m].holder === s) {
            const n = clone(state);
            n.local[s].workView[m] = 'done';   // local-only terminal outcome
            n.local[s].completed[m] = true;    // this projection judged it finished
            push(`complete(${s},${m})`, n);
          }
        } else {
          const lease = state.server.lease[m];
          const view = l.leaseView[m];
          const holdsCurrent = view.holder === s && view.epoch === lease.epoch && lease.holder === s;
          if (holdsCurrent) {
            const n = clone(state);
            n.server.work[m] = 'done';
            n.server.terminal[m] = { session: s, epoch: lease.epoch };
            n.local[s].workView[m] = 'done';
            n.local[s].completed[m] = true;
            push(`complete(${s},${m})`, n);
          }
        }
      }

      // --- external side effect -----------------------------------------
      // The effect is what actually changes the world. It is gated only by the
      // projection's own belief, because the external system cannot verify a
      // fencing epoch. A lease therefore orders *commits*, not effects; the
      // only defence against a duplicated effect is an idempotency key at the
      // effect boundary, modelled by the corrected-idempotent variant.
      if (!l.crashed && !l.executed[m] && l.workView[m] === 'open' && l.leaseView[m].holder === s) {
        const alreadyTouched = state.world.effects[m] > 0;
        if (variant !== 'corrected-idempotent' || !alreadyTouched) {
          const n = clone(state);
          n.world.effects[m] += 1;
          n.local[s].executed[m] = true;
          push(`execute(${s},${m})`, n);
        }
      }

      // --- crash / restart ----------------------------------------------
      if (!l.crashed) {
        const n = clone(state);
        n.local[s].crashed = true;
        for (const mm of MESSAGES) n.local[s].leaseView[mm] = { holder: null, epoch: 0 };
        push(`crash(${s})`, n);
      } else {
        const n = clone(state);
        n.local[s].crashed = false;          // identity survives: I-ID
        push(`restart(${s})`, n);
      }
    }
  }
  return out.filter((a) => a.state);
}

/**
 * Invariants, each returning null when it holds and a witness string when it
 * does not. Every invariant is total over a state, so an explorer can check it
 * after every transition.
 */
export const INVARIANTS = [
  {
    id: 'INV-ID-1',
    title: 'identity is stable across projections and restarts',
    check(state) {
      for (const s of SESSIONS) {
        if (state.local[s].identity !== IDENTITY) return `${s} identity drifted to ${state.local[s].identity}`;
      }
      return null;
    },
  },
  {
    id: 'INV-OBS-1',
    title: 'no projection reports actionable once a terminal work outcome exists',
    check(state, variant) {
      for (const m of MESSAGES) {
        if (!workDone(state, variant, m)) continue;
        for (const s of SESSIONS) {
          if (report(state, variant, s, m) === 'actionable') {
            return `${s} reports ${m} actionable while the work is terminal`;
          }
        }
      }
      return null;
    },
  },
  {
    id: 'INV-OBS-2',
    title: 'a projection never reports actionable without proving it holds the current ownership epoch',
    check(state, variant) {
      if (variant === 'defective') return null; // the variant has no epoch to prove
      for (const m of MESSAGES) {
        for (const s of SESSIONS) {
          if (report(state, variant, s, m) !== 'actionable') continue;
          const lease = state.server.lease[m];
          const view = state.local[s].leaseView[m];
          if (!(lease.holder === s && view.epoch === lease.epoch && view.holder === s)) {
            return `${s} reports ${m} actionable on a stale lease (view epoch ${view.epoch}, server epoch ${lease.epoch})`;
          }
        }
      }
      return null;
    },
  },
  {
    id: 'INV-OWN-1',
    title: 'at most one terminal completion per logical message, carrying the epoch that produced it',
    check(state) {
      for (const m of MESSAGES) {
        const t = state.server.terminal[m];
        if (t === null) continue;
        if (!Number.isInteger(t.epoch) || t.epoch < 1) return `${m} terminal record has no fencing epoch`;
      }
      return null;
    },
  },
  {
    id: 'INV-DELIV-1',
    title: 'delivery acknowledgement is monotonic and independent of work state',
    check(state, variant) {
      if (variant === 'defective') return null; // local ack is not a durable record
      for (const m of MESSAGES) {
        // An ack can never smear into a work claim, and work done cannot
        // retroactively unset an ack: reachable states may pair them any way.
        if (state.server.ack[m] && state.server.work[m] === 'done' && state.server.terminal[m] === null) {
          return `${m} shows terminal work with no terminal record`;
        }
      }
      return null;
    },
  },
  {
    id: 'INV-EFF-1',
    title: 'an external side effect happens at most once per logical message',
    check(state) {
      for (const m of MESSAGES) {
        if (state.world.effects[m] > 1) return `${m} was executed ${state.world.effects[m]} times in the world`;
      }
      return null;
    },
  },
  {
    id: 'INV-DUP-1',
    title: 'at most one projection may record a terminal outcome for the same logical work',
    check(state) {
      for (const m of MESSAGES) {
        const completed = SESSIONS.filter((s) => state.local[s].completed[m]);
        if (completed.length > 1) return completed.join(' and ') + ' both completed ' + m;
      }
      return null;
    },
  },
];

export function checkAll(state, variant) {
  const failed = [];
  for (const inv of INVARIANTS) {
    const witness = inv.check(state, variant);
    if (witness) failed.push({ id: inv.id, witness });
  }
  return failed;
}

/** Reachability witnesses: the model must be able to exhibit both decouplings. */
export const WITNESSES = [
  {
    id: 'W-ACK-WITHOUT-WORK',
    title: 'acknowledged delivery, work still open',
    found(state, variant) {
      return MESSAGES.some((m) => (variant === 'defective'
        ? SESSIONS.some((s) => state.local[s].ackView[m]) && !workDone(state, variant, m)
        : state.server.ack[m] && state.server.work[m] === 'open'));
    },
  },
  {
    id: 'W-WORK-WITHOUT-ACK',
    title: 'terminal work outcome for a never-acknowledged delivery',
    found(state, variant) {
      return MESSAGES.some((m) => workDone(state, variant, m) && !(variant === 'defective'
        ? SESSIONS.some((s) => state.local[s].ackView[m])
        : state.server.ack[m]));
    },
  },
];

/** Canonical encoding used for de-duplication and reproducibility. */
export function encode(state) {
  return JSON.stringify([
    MESSAGES.map((m) => [state.server.stored[m], state.server.ack[m], state.server.work[m],
      state.server.lease[m].holder, state.server.lease[m].epoch,
      state.server.terminal[m] && `${state.server.terminal[m].session}:${state.server.terminal[m].epoch}`]),
    MESSAGES.map((m) => state.world.effects[m]),
    SESSIONS.map((s) => {
      const l = state.local[s];
      return [l.crashed, MESSAGES.map((m) => [l.seen[m], l.ackView[m], l.workView[m], l.completed[m], l.executed[m],
        l.leaseView[m].holder, l.leaseView[m].epoch])];
    }),
  ]);
}
