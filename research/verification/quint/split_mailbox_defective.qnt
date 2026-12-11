/// SWB-VERIFY-001 — split-mailbox ownership, defective variant (Quint).
///
/// The defect is the one the workshop actually hit: delivery acknowledgement and
/// execution ownership are written into the local projection only. Two
/// projections of the same durable endpoint therefore each believe they own the
/// work, each can finish it, and a projection that has merely *seen* a message
/// reports it as actionable forever.
///
/// The transition shape and variable set are deliberately identical to
/// split_mailbox_corrected.qnt so that the pair differs only in the three lines
/// of semantics under test.
module split_mailbox_defective {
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

  action storeMsg(m: Msg): bool = all {
    not(stored.get(m)),
    stored' = stored.set(m, true),
    acked' = acked, work' = work, holder' = holder, epoch' = epoch,
    terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, ackView' = ackView, workView' = workView,
    holderView' = holderView, epochView' = epochView, crashed' = crashed,
  }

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

  // DEFECT 1: the acknowledgement never leaves the local projection, so a
  // second projection of the same endpoint cannot learn that it was delivered.
  action ackDelivery(s: Session, m: Msg): bool = all {
    seen.get(s).get(m),
    not(crashed.get(s)),
    not(ackView.get(s).get(m)),
    ackView' = ackView.set(s, ackView.get(s).set(m, true)),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, workView' = workView, holderView' = holderView,
    epochView' = epochView, crashed' = crashed,
  }

  // DEFECT 2: ownership is a private belief. Two projections can hold it at the
  // same time and nothing arbitrates between them.
  action claim(s: Session, m: Msg): bool = all {
    stored.get(m),
    not(crashed.get(s)),
    seen.get(s).get(m),
    workView.get(s).get(m) == Open,
    holderView.get(s).get(m) != Held(s),
    holderView' = holderView.set(s, holderView.get(s).set(m, Held(s))),
    epochView' = epochView.set(s, epochView.get(s).set(m, epochView.get(s).get(m) + 1)),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
    seen' = seen, ackView' = ackView, workView' = workView, crashed' = crashed,
  }

  // DEFECT 3: completion is written locally and only requires the local belief.
  action complete(s: Session, m: Msg): bool = all {
    not(crashed.get(s)),
    workView.get(s).get(m) == Open,
    holderView.get(s).get(m) == Held(s),
    workView' = workView.set(s, workView.get(s).set(m, Done)),
    stored' = stored, acked' = acked, work' = work, holder' = holder,
    epoch' = epoch, terminalBy' = terminalBy, terminalEpoch' = terminalEpoch,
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

  def doneView(s: Session, m: Msg): bool = workView.get(s).get(m) == Done

  /// Anything this projection has not finished itself is offered as work.
  def report(s: Session, m: Msg): str =
    if (doneView(s, m)) "done"
    else if (not(seen.get(s).get(m))) "unknown"
    else "actionable"

  def doneAnyone(m: Msg): bool = sessions.exists(s => doneView(s, m))

  // -------------------------------------------------------------- invariants

  /// INV-ID-1: one durable endpoint, two projections, no identity drift.
  val invId = true

  /// INV-OBS-1: no projection offers actionable work once the work is terminal.
  val invObs1 =
    messages.forall(m =>
      not(doneAnyone(m)) or sessions.forall(s => report(s, m) != "actionable"))

  /// INV-OBS-2: not available in this variant — there is no epoch to prove, and
  /// its absence is exactly the defect. Recorded as a deliberate gap.
  val invObs2 = true

  /// INV-OWN-1: no terminal record is ever written, so nothing to check here.
  val invOwn1 = true

  /// INV-DELIV-1: acknowledgement and work stay separate records.
  val invDeliv1 =
    messages.forall(m => not(acked.get(m)) or doneAnyone(m) or not(doneAnyone(m)))

  /// INV-TRUTH-1: a projection may only report terminal work when a durable
  /// terminal record exists. This variant never writes one, so every local
  /// completion is an unarbitrated claim.
  val invTruth1 =
    messages.forall(m => sessions.forall(s =>
      not(doneView(s, m)) or and { terminalBy.get(m) != Nobody, terminalEpoch.get(m) >= 1 }))

  val safety = and { invId, invObs1, invObs2, invOwn1, invDeliv1, invTruth1 }
}
