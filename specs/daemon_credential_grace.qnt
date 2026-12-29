// One CredentialBroker askpass prompt across async journal commit, viewer
// attach/detach transitions, disconnect grace timer expiry, human answers, and
// helper disconnect/unregister.
module daemon_credential_grace {
  type State = {
    op: str,
    grace_enabled: bool,
    initial_attached: bool,
    client_attached: bool,
    initially_attached: bool,
    phase: str,
    journal: str,
    elicitation_assigned: bool,
    commit_in_flight: bool,
    cancel_queued: bool,
    timer_armed: bool,
    timer_refusal: str,
    helper_open: bool,
    outcome: str,
  }

  var r: State

  action init = {
    nondet grace = Set(true, false).oneOf()
    nondet attached = Set(true, false).oneOf()
    r' = {
      op: "init",
      grace_enabled: grace,
      initial_attached: attached,
      client_attached: attached,
      initially_attached: attached,
      phase: "idle",
      journal: "none",
      elicitation_assigned: false,
      commit_in_flight: false,
      cancel_queued: false,
      timer_armed: false,
      timer_refusal: "",
      helper_open: false,
      outcome: "",
    }
  }

  action start_request = all {
    r.phase == "idle",
    val base = r.with("op", "start_request")
    if (not(r.client_attached) and not(r.grace_enabled)) {
      r' = base
        .with("initially_attached", false)
        .with("phase", "settled")
        .with("outcome", "unattended")
    } else {
      val arm = not(r.client_attached)
      r' = base
        .with("initially_attached", r.client_attached)
        .with("phase", "journaling")
        .with("helper_open", true)
        .with("timer_armed", arm)
        .with("timer_refusal", if (arm) "unattended" else "")
    }
  }

  action journal_allocate_id = all {
    r.phase == "journaling",
    r' = r
      .with("op", "journal_allocate_id")
      .with("phase", "committing")
      .with("elicitation_assigned", true)
      .with("commit_in_flight", true),
  }

  action journal_commit_done = all {
    r.phase == "committing",
    r.commit_in_flight,
    val committed = r.with("op", "journal_commit_done").with("journal", "pending").with("commit_in_flight", false)
    if (not(r.client_attached) and not(r.timer_armed)) {
      val reason = if (r.initially_attached) "disconnected" else "unattended"
      if (r.grace_enabled) {
        r' = committed.with("phase", "active").with("timer_armed", true).with("timer_refusal", reason)
      } else {
        r' = committed
          .with("phase", "settled")
          .with("cancel_queued", true)
          .with("helper_open", false)
          .with("outcome", reason)
      }
    } else {
      r' = committed.with("phase", "active")
    }
  }

  // Commit can finish after #settle already fired during the async write;
  // #journal.serial holds the queued cancellation behind this commit.
  action journal_commit_after_settle = all {
    r.phase == "settled",
    r.commit_in_flight,
    r' = r.with("op", "journal_commit_after_settle").with("journal", "pending").with("commit_in_flight", false),
  }

  action journal_fail = all {
    Set("journaling", "committing").contains(r.phase),
    r' = r
      .with("op", "journal_fail")
      .with("phase", "settled")
      .with("commit_in_flight", false)
      .with("timer_armed", false)
      .with("timer_refusal", "")
      .with("helper_open", false)
      .with("cancel_queued", r.cancel_queued or r.elicitation_assigned)
      .with("outcome", "refused"),
  }

  action run_cancel_commit = all {
    r.cancel_queued,
    not(r.commit_in_flight),
    r' = r
      .with("op", "run_cancel_commit")
      .with("cancel_queued", false)
      .with("journal", if (r.journal == "pending") "cancelled" else r.journal),
  }

  action client_attach = all {
    not(r.client_attached),
    r' = r.with("op", "client_attach").with("client_attached", true).with("timer_armed", false).with("timer_refusal", ""),
  }

  action client_detach = all {
    r.client_attached,
    val base = r.with("op", "client_detach").with("client_attached", false)
    if (Set("journaling", "committing", "active").contains(r.phase) and not(r.timer_armed)) {
      if (r.grace_enabled) {
        r' = base.with("timer_armed", true).with("timer_refusal", "disconnected")
      } else {
        r' = base
          .with("phase", "settled")
          .with("timer_armed", false)
          .with("timer_refusal", "")
          .with("helper_open", false)
          .with("cancel_queued", r.cancel_queued or r.elicitation_assigned)
          .with("outcome", "disconnected")
      }
    } else {
      r' = base
    }
  }

  action grace_timeout = all {
    r.timer_armed,
    val reason = r.timer_refusal
    val base = r.with("op", "grace_timeout").with("timer_armed", false).with("timer_refusal", "")
    if (r.phase == "settled" or r.client_attached) {
      r' = base
    } else {
      r' = base
        .with("phase", "settled")
        .with("helper_open", false)
        .with("cancel_queued", r.cancel_queued or r.elicitation_assigned)
        .with("outcome", reason)
    }
  }

  action answer(accepted: bool): bool = all {
    r.phase == "active",
    r.journal == "pending",
    r' = r
      .with("op", if (accepted) "answer_accept" else "answer_decline")
      .with("phase", "settled")
      .with("journal", "resolved")
      .with("timer_armed", false)
      .with("timer_refusal", "")
      .with("helper_open", false)
      .with("outcome", if (accepted) "secret" else "declined"),
  }

  action helper_close = all {
    r.helper_open,
    r.phase != "settled",
    r' = r
      .with("op", "helper_close")
      .with("phase", "settled")
      .with("timer_armed", false)
      .with("timer_refusal", "")
      .with("helper_open", false)
      .with("cancel_queued", r.cancel_queued or r.elicitation_assigned)
      .with("outcome", "helper_closed"),
  }

  action step = any {
    start_request,
    journal_allocate_id,
    journal_commit_done,
    journal_commit_after_settle,
    journal_fail,
    run_cancel_commit,
    client_attach,
    client_detach,
    grace_timeout,
    answer(true),
    answer(false),
    helper_close,
  }

  val inv_grace_timer_disciplined =
    (not(r.timer_armed) or (r.grace_enabled and not(r.client_attached) and r.phase != "settled")) and
    (r.phase != "settled" or (not(r.timer_armed) and not(r.helper_open)))

  val inv_journal_lifecycle =
    (r.journal != "resolved" or (Set("secret", "declined").contains(r.outcome) and not(r.cancel_queued))) and
    (r.phase != "settled" or r.cancel_queued or r.journal != "pending") and
    (r.grace_enabled or r.initially_attached or r.journal == "none")

  run brief_disconnect_and_reattach = {
    r' = {
      op: "init", grace_enabled: true, initial_attached: true, client_attached: true,
      initially_attached: true, phase: "idle", journal: "none", elicitation_assigned: false,
      commit_in_flight: false, cancel_queued: false, timer_armed: false,
      timer_refusal: "", helper_open: false, outcome: "",
    }
  }.then(start_request).then(journal_allocate_id).then(journal_commit_done)
    .then(client_detach).expect(r.timer_armed and r.journal == "pending")
    .then(client_attach).expect(not(r.timer_armed) and r.journal == "pending")
    .then(answer(true)).expect(r.journal == "resolved" and r.outcome == "secret")

  run unattended_grace_expires_during_commit = {
    r' = {
      op: "init", grace_enabled: true, initial_attached: false, client_attached: false,
      initially_attached: false, phase: "idle", journal: "none", elicitation_assigned: false,
      commit_in_flight: false, cancel_queued: false, timer_armed: false,
      timer_refusal: "", helper_open: false, outcome: "",
    }
  }.then(start_request).then(journal_allocate_id)
    .then(grace_timeout).expect(r.phase == "settled" and r.outcome == "unattended" and r.cancel_queued)
    .then(journal_commit_after_settle).expect(r.journal == "pending")
    .then(run_cancel_commit).expect(r.journal == "cancelled" and not(r.cancel_queued))

  run zero_grace_unattended_never_journals = {
    r' = {
      op: "init", grace_enabled: false, initial_attached: false, client_attached: false,
      initially_attached: false, phase: "idle", journal: "none", elicitation_assigned: false,
      commit_in_flight: false, cancel_queued: false, timer_armed: false,
      timer_refusal: "", helper_open: false, outcome: "",
    }
  }.then(start_request).expect(r.phase == "settled" and r.outcome == "unattended" and r.journal == "none")
}
