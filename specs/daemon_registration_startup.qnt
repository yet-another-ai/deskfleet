// The daemon restores two saved catalogs before accepting serialized prepares.
// A and B already own directories. C first needs a durable index append.
// Each prepare can fail before publication, including after a sibling failed.
module daemon_registration_startup {
  type State = {
    op: str, phase: str, a: str, b: str, target: str, candidate: str,
    saved: str -> str, active: str -> str,
  }
  var r: State
  pure val teams = Set("a", "b", "c")
  pure val empty = Map("a" -> "", "b" -> "", "c" -> "")
  action init = r' = {
    op: "init", phase: "starting", a: "", b: "", target: "", candidate: "",
    saved: Map("a" -> "dir-a", "b" -> "dir-b", "c" -> ""), active: empty,
  }

  // A failed catalog releases its resources. A broken identity or failed
  // cleanup aborts host startup even when A opened successfully.
  action restore(a: str, b: str): bool = all {
    r.phase == "starting",
    val ready = b == "ok" or (a == "ok" and b == "failed")
    val live = empty.set("a", if (a == "ok") r.saved.get("a") else "")
      .set("b", if (b == "ok") r.saved.get("b") else "")
    r' = r.with("op", "restore").with("a", a).with("b", b)
      .with("phase", if (ready) "ready" else "blocked").with("active", live),
  }

  action prepare(team: str): bool = all {
    r.phase == "ready", r.candidate == "",
    val directory = r.saved.get(team)
    val preparing = r.with("target", team)
    if (r.active.get(team) != "") r' = preparing.with("op", "reuse")
    else r' = preparing.with("op", "prepare").with("candidate", if (directory == "") "dir-c" else directory),
  }
  action finish(ok: bool): bool = all {
    r.candidate != "",
    val settled = r.with("candidate", "")
    if (ok) r' = settled.with("op", "publish")
      .with("saved", r.saved.set(r.target, r.candidate))
      .with("active", r.active.set(r.target, r.candidate))
    else r' = settled.with("op", "fail"),
  }

  action step = any {
    {
      nondet a = Set("ok", "failed").oneOf()
      nondet b = Set("ok", "failed", "identity", "cleanup").oneOf()
      restore(a, b)
    },
    { nondet team = teams.oneOf() prepare(team) },
    finish(true), finish(false),
    all { r.phase == "blocked", r' = r.with("op", "blocked") },
  }

  val inv_safe_host = r.phase == "starting" or
    ((r.phase == "ready") == (Set("ok", "failed").contains(r.b) and (r.a == "ok" or r.b == "ok")))
  val inv_preserve_siblings = and {
    r.a != "ok" or r.active.get("a") == "dir-a",
    r.b != "ok" or r.active.get("b") == "dir-b",
  }
  val inv_directory_owners = and {
    r.saved.get("a") == "dir-a", r.saved.get("b") == "dir-b",
    r.candidate == "" or (r.phase == "ready" and r.active.get(r.target) == "" and
      (if (r.target == "c") r.candidate == "dir-c" else r.candidate == r.saved.get(r.target))),
    r.saved.get("c") == r.active.get("c"),
    teams.forall(team => r.active.get(team) == "" or r.active.get(team) == r.saved.get(team)),
  }

  run first_failed_then_append_and_retry = init.then(restore("failed", "ok"))
    .then(prepare("c")).then(finish(true)).then(prepare("a")).then(finish(true))
    .expect(r.active == r.saved and r.active.get("c") == "dir-c")
  run survivor_stays_available = init.then(restore("failed", "ok"))
    .then(prepare("a")).then(finish(false)).then(prepare("b"))
    .expect(r.op == "reuse" and r.active.get("b") == "dir-b")
    .then(prepare("a")).then(finish(true)).expect(r.active == r.saved)
  run second_failed_then_retry_twice = init.then(restore("ok", "failed"))
    .then(prepare("b")).then(finish(false)).then(prepare("b")).then(finish(true))
    .expect(r.active == r.saved)
  run append_rollback = init.then(restore("ok", "failed"))
    .then(prepare("c")).then(finish(false)).then(prepare("a"))
    .expect(r.saved.get("c") == "" and r.op == "reuse")
  run both_failed = init.then(restore("failed", "failed")).expect(r.phase == "blocked")
  run identity_conflict = init.then(restore("ok", "identity")).expect(r.phase == "blocked")
  run cleanup_failed = init.then(restore("ok", "cleanup")).expect(r.phase == "blocked")
}
