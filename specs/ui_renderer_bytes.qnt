// File reads may outlive a change of draft, even A -> B -> A. One old
// callback can land during the replacement draft's own pending read.
module ui_renderer_bytes {
  type State = {
    draft: int, read: int, late: int, attached: int, failed: int, sent: int,
    connection: int, reply: int, bytes: int, published: int,
  }
  var r: State
  action init = r' = {
    draft: 0, read: -1, late: -1, attached: -1, failed: -1, sent: -1,
    connection: 0, reply: -1, bytes: 0, published: -1,
  }
  action pick = all {
    r.read == -1,
    r' = r.with("read", r.draft).with("failed", -1).with("sent", -1),
  }
  action switchDraft = r' = r.with("draft", r.draft + 1)
    .with("late", if (r.read == -1) r.late else r.read)
    .with("read", -1).with("failed", -1).with("attached", -1).with("sent", -1)
  action complete(old: bool, ok: bool): bool = {
    val owner = if (old) r.late else r.read
    val done = if (old) r.with("late", -1) else r
    all {
      owner != -1,
      r' = if (owner != r.draft) done
        else if (ok) done.with("attached", owner).with("read", -1)
        else done.with("failed", owner).with("read", -1),
    }
  }
  action submit = all {
    r.read == -1, r.failed == -1, r.attached != -1,
    r' = r.with("sent", r.attached),
  }

  // A compressed reply has a two-chunk inflated budget. Chunk three
  // rejects the whole reply, never a truncated prefix.
  action receive = all {
    r.reply == -1,
    r' = r.with("reply", r.connection).with("bytes", 0).with("published", -1),
  }
  action reconnect = r' = r.with("connection", r.connection + 1).with("published", -1)
  action chunk = all {
    r.reply != -1,
    r' = r.with("bytes", r.bytes + 1)
      .with("reply", if (r.reply != r.connection or r.bytes == 2) -1 else r.reply),
  }
  action parse = all {
    r.reply != -1, r.bytes > 0,
    r' = r.with("reply", -1).with("published", if (r.reply == r.connection) r.reply else -1),
  }
  action step = any {
    pick, switchDraft, complete(true, true), complete(false, true),
    complete(true, false), complete(false, false), submit, receive, reconnect, chunk, parse,
  }
  val inv_attachments = (r.attached == -1 or r.attached == r.draft) and (r.failed == -1 or r.failed == r.draft)
  val inv_send = r.sent == -1 or (r.sent == r.draft and r.read == -1 and r.failed == -1)
  val inv_reply = r.published == -1 or (r.published == r.connection and r.bytes <= 2)

  run back_to_same_draft = init.then(pick).then(switchDraft).then(switchDraft).then(pick).then(complete(true, true))
    .expect(r.attached == -1 and r.read == 2)
  run stale_failure = init.then(pick).then(switchDraft).then(pick).then(complete(true, false))
    .expect(r.failed == -1 and r.read == 1).then(complete(false, true)).then(submit).expect(r.sent == 1)
  run old_connection = init.then(receive).then(chunk).then(reconnect).then(parse).expect(r.published == -1)
  run inflated_limit = init.then(receive).then(chunk).then(chunk).then(chunk).expect(r.reply == -1 and r.published == -1)
  run exact_limit = init.then(receive).then(chunk).then(chunk).then(parse).expect(r.published == 0)
}
