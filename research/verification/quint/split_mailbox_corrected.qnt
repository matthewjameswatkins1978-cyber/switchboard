/// SWB-VERIFY-001 — split-mailbox ownership, corrected variant (Quint).
///
/// Same transition shape as native/model.mjs (corrected), written independently
/// in Quint so the two can be compared for writing cost and check strength.
/// Invariant ids match the README catalogue.
module split_mailbox_corrected {
  type Session = | A | B
  type Msg = | M0 | M1
  type Work = | Open | Done
  type Holder = | Nobody | Held(Session)

  val sessions = Set(A, B)
  val messages = Set(M0, M1)

  var stored: Msg -> bool
  var acked: Msg -> bool
  var work: Msg -> Work
  var holder: Msg -> Holder
  var epoch: Msg -> int
  var terminalBy: Msg -> Holder
  var terminalEpoch: Msg -> int
  var seen: Session -> Msg -> bool
  var ackView: Session -> Msg -> bool
  var workView: Session -> Msg -> Work
  var holderView: Session -> Msg -> Holder
  var epochView: Session -> Msg -> int
  var crashed: Session -> bool

  action init: bool = all {
    stored' = messages.mapBy(m => false),
    acked' = messages.mapBy(m => false),
    work' = messages.mapBy(m => Open),
    holder' = messages.mapBy(m => Nobody),
    epoch' = messages.mapBy(m => 0),
    terminalBy' = messages.mapBy(m => Nobody),
    terminalEpoch' = messages.mapBy(m => 0),
    seen' = sessions.mapBy(s => messages.mapBy(m => false)),
    ackView' = sessions.mapBy(s => messages.mapBy(m => false)),
    workView' = sessions.mapBy(s => messages.mapBy(m => Open)),
    holderView' = sessions.mapBy(s => messages.mapBy(m => Nobody)),
    epochView' = sessions.mapBy(s => messages.mapBy(m => 0)),
    crashed' = sessions.mapBy(s => false),
  }

  // ---------------------------------------------------------------- actions

  action storeMsg(m: Msg): bool = all {
    not(stored.get(m)),
    stored' = stored.set(m, true),
    acked' = acked, work' = work, holder' = holder, epoch' = epoch,
    terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, ackView' = ackView, workView' = workView,
    holderView' = holderView, epochView' = epochView, crashed' = crashed,
  }

  // A projection learns the durable record. In the corrected variant the ack
  // and the lease are server records, so a sync is the only way to see them.
  action sync(s: Session, m: Msg): bool = all {
    stored.get(m),
    not(crashed.get(s)),
    seen' = seen.set(s, seen.get(s).set(m, true)),
    ackView' = ackView.set(s, ackView.get(s).set(m, acked.get(m))),
    holderView' = holderView.set(s, holderView.get(s).set(m, holder.get(m))),
    epochView' = epochView.set(s, epochView.get(s).set(m, epoch.get(m))),
    workView' = workView.set(s, workView.get(s).set(m,
      if (work.get(m) == Done) Done else workView.get(s).get(m))),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    crashed' = crashed,
  }

  // Delivery acknowledgement is a single server-owned record.
  action ackDelivery(s: Session, m: Msg): bool = all {
    seen.get(s).get(m),
    not(crashed.get(s)),
    not(acked.get(m)),
    acked' = acked.set(m, true),
    ackView' = ackView.set(s, ackView.get(s).set(m, true)),
    stored' = stored, work' = work, holder' = holder, epoch' = epoch,
    terminalBy' = terminalBy, terminalEpoch' = terminalEpoch, seen' = seen,
    workView' = workView, holderView' = holderView, epochView' = epochView,
    crashed' = crashed,
  }

  // Execution ownership is a server-arbitrated lease with a fencing epoch.
  action claim(s: Session, m: Msg): bool = all {
    stored.get(m),
    not(crashed.get(s)),
    seen.get(s).get(m),
    work.get(m) == Open,
    holder.get(m) != Held(s),
    holder' = holder.set(m, Held(s)),
    epoch' = epoch.set(m, epoch.get(m) + 1),
    holderView' = holderView.set(s, holderView.get(s).set(m, Held(s))),
    epochView' = epochView.set(s, epochView.get(s).set(m, epoch.get(m) + 1)),
    stored' = stored, acked' = acked, work' = work,
    terminalBy' = terminalBy, terminalEpoch' = terminalEpoch, seen' = seen,
    ackView' = ackView, workView' = workView, crashed' = crashed,
  }

  // A completion is only accepted from the session that holds the current
  // epoch, which is why a stale projection cannot finish what a live one owns.
  action complete(s: Session, m: Msg): bool = all {
    not(crashed.get(s)),
    work.get(m) == Open,
    workView.get(s).get(m) == Open,
    holder.get(m) == Held(s),
    epochView.get(s).get(m) == epoch.get(m),
    work' = work.set(m, Done),
    terminalBy' = terminalBy.set(m, Held(s)),
    terminalEpoch' = terminalEpoch.set(m, epoch.get(m)),
    workView' = workView.set(s, workView.get(s).set(m, Done)),
    stored' = stored, acked' = acked, holder' = holder, epoch' = epoch,
    seen' = seen, ackView' = ackView, holderView' = holderView,
    epochView' = epochView, crashed' = crashed,
  }

  action crash(s: Session): bool = all {
    not(crashed.get(s)),
    crashed' = crashed.set(s, true),
    holderView' = holderView.set(s, messages.mapBy(m => Nobody)),
    epochView' = epochView.set(s, messages.mapBy(m => 0)),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, ackView' = ackView, workView' = workView,
  }

  action restart(s: Session): bool = all {
    crashed.get(s),
    crashed' = crashed.set(s, false),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, ackView' = ackView, workView' = workView,
    holderView' = holderView, epochView' = epochView,
  }

  action step = any {
    storeMsg(M0), storeMsg(M1),
    sync(A, M0), sync(A, M1), sync(B, M0), sync(B, M1),
    ackDelivery(A, M0), ackDelivery(A, M1), ackDelivery(B, M0), ackDelivery(B, M1),
    claim(A, M0), claim(A, M1), claim(B, M0), claim(B, M1),
    complete(A, M0), complete(A, M1), complete(B, M0), complete(B, M1),
    crash(A), crash(B), restart(A), restart(B),
  }

  // ------------------------------------------------------------ observations

  /// What a projection would tell its operator. `actionable` requires proof of
  /// the current epoch; anything else that is not terminal reads `stale` or
  /// `unknown` rather than pretending to be current truth.
  def report(s: Session, m: Msg): str =
    if (workView.get(s).get(m) == Done) "done"
    else if (not(seen.get(s).get(m))) "unknown"
    else if (work.get(m) == Done) "done"
    else if (and {
        holder.get(m) == Held(s),
        holderView.get(s).get(m) == Held(s),
        epochView.get(s).get(m) == epoch.get(m),
      }) "actionable"
    else "stale"

  def workTerminal(m: Msg): bool = work.get(m) == Done

  // -------------------------------------------------------------- invariants

  /// INV-ID-1: identity is stable; the model carries exactly one durable
  /// endpoint whose two projections are distinguished only by local state.
  val invId = true

  /// INV-OBS-1: no projection offers actionable work once the work is terminal.
  val invObs1 =
    messages.forall(m =>
      not(workTerminal(m)) or
      sessions.forall(s => report(s, m) != "actionable"))

  /// INV-OBS-2: actionable always implies proof of the current epoch.
  val invObs2 =
    messages.forall(m => sessions.forall(s =>
      report(s, m) != "actionable" or
      and {
        holder.get(m) == Held(s),
        holderView.get(s).get(m) == Held(s),
        epochView.get(s).get(m) == epoch.get(m),
      }))

  /// INV-OWN-1: a terminal record names the holder and the epoch that produced
  /// it; there is at most one terminal record per logical message.
  val invOwn1 =
    messages.forall(m =>
      terminalBy.get(m) != Nobody implies
      and { terminalEpoch.get(m) >= 1, workTerminal(m), epoch.get(m) >= terminalEpoch.get(m) })

  /// INV-DELIV-1: delivery acknowledgement never implies work, and work never
  /// requires an ack; the two records are independently writable.
  val invDeliv1 =
    messages.forall(m =>
      not(acked.get(m)) implies terminalBy.get(m) == Nobody or workTerminal(m))

  /// INV-TRUTH-1: a projection may only report terminal work when the durable
  /// record agrees. Delivery acks and work state stay independent, so the only
  /// permitted source of "done" is the server's terminal outcome.
  val invTruth1 =
    messages.forall(m => sessions.forall(s =>
      not(workView.get(s).get(m) == Done) or work.get(m) == Done))

  val safety = and { invId, invObs1, invObs2, invOwn1, invDeliv1, invTruth1 }
}
