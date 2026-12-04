// Two distinct registration proofs for the same mailbox, with the unique-mailbox
// insert and the final consume/cleanup in one transaction. Reads confer no claim.
module server_registration_proof {
  var live: Set[int]
  var observed: Set[int]
  var winner: int
  var created: int
  action init = all { live' = Set(), observed' = Set(), winner' = 0, created' = 0 }
  action issue(id: int): bool = all {
    winner == 0, not(live.contains(id)), not(observed.contains(id)),
    live' = live.union(Set(id)), observed' = observed, winner' = winner, created' = created,
  }
  action read_proof(id: int): bool = all {
    live.contains(id), observed' = observed.union(Set(id)), live' = live, winner' = winner, created' = created,
  }
  action expire(id: int): bool = all {
    live.contains(id), live' = live.exclude(Set(id)), observed' = observed, winner' = winner, created' = created,
  }
  action register(id: int): bool = all {
    observed.contains(id), winner == 0, live.contains(id),
    winner' = id, created' = created + 1, live' = Set(), observed' = observed,
  }
  action step = any { issue(1), issue(2), read_proof(1), read_proof(2),
    expire(1), expire(2), register(1), register(2),
    all { live' = live, observed' = observed, winner' = winner, created' = created } }
  val inv_single_account = created <= 1
  val inv_registration_spends_sibling_proofs = winner == 0 or live == Set()
  run expiry_between_read_and_commit = init.then(issue(1)).then(read_proof(1)).then(expire(1))
    .then(register(1).fail())
  run two_readers_one_registration = init.then(issue(1)).then(issue(2)).then(read_proof(1))
    .then(read_proof(2)).then(register(2)).expect(winner == 2).then(register(1).fail())
}
