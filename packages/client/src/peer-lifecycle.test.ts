import { afterEach, expect, test, vi } from "vitest"
import {
  createIceCandidateQueue,
  createPeerDisconnectGuard,
  PEER_DISCONNECT_GRACE_MS,
} from "./peer-lifecycle.ts"

afterEach(() => { vi.useRealTimers() })

test("a recovered disconnected state never fails the peer", () => {
  vi.useFakeTimers()
  const failed = vi.fn()
  const guard = createPeerDisconnectGuard(failed)
  guard.update("disconnected")
  vi.advanceTimersByTime(20_000)
  expect(failed).not.toHaveBeenCalled()
  guard.update("connected")
  vi.advanceTimersByTime(PEER_DISCONNECT_GRACE_MS)
  expect(failed).not.toHaveBeenCalled()
  guard.update("disconnected")
  vi.advanceTimersByTime(PEER_DISCONNECT_GRACE_MS - 1)
  expect(failed).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(failed).toHaveBeenCalledOnce()
})

test("clearing or another state cancels the pending failure", () => {
  vi.useFakeTimers()
  const failed = vi.fn()
  const guard = createPeerDisconnectGuard(failed, 10_000)
  guard.update("disconnected")
  guard.clear()
  vi.advanceTimersByTime(10_000)
  expect(failed).not.toHaveBeenCalled()
  guard.update("disconnected")
  guard.update("new")
  vi.advanceTimersByTime(10_000)
  expect(failed).not.toHaveBeenCalled()
})

test("candidate queue prioritizes IPv4 UDP host candidates and uploads with bounded concurrency", async () => {
  const relay = { candidate: "candidate:1 1 udp 16777215 198.51.100.1 6000 typ relay raddr 192.168.1.2 rport 5000" }
  const srflx = { candidate: "candidate:2 1 udp 1694498815 203.0.113.2 5001 typ srflx raddr 192.168.1.2 rport 5000" }
  const ipv6Host = { candidate: "candidate:3 1 udp 2122260223 fd00::1 5002 typ host" }
  const mdnsHost = { candidate: "candidate:4 1 udp 2122260223 abc.local 5003 typ host" }
  const ipv4Host = { candidate: "candidate:5 1 udp 2122260223 192.168.1.2 5004 typ host" }

  const resolvers: (() => void)[] = []
  const sent: string[] = []
  const errors = vi.fn()
  const queue = createIceCandidateQueue({
    concurrency: 2,
    send: candidate => new Promise<void>(resolve => { sent.push(candidate.candidate); resolvers.push(resolve) }),
    onError: errors,
  })

  for (const candidate of [relay, srflx, ipv6Host, mdnsHost, ipv4Host]) queue.enqueue(candidate)
  expect(sent).toEqual([])

  queue.start()
  expect(sent).toEqual([ipv4Host.candidate, ipv6Host.candidate])

  // Finishing the second upload while the first stays stalled must admit the next candidate.
  resolvers[1]!()
  await Promise.resolve()
  expect(sent).toEqual([ipv4Host.candidate, ipv6Host.candidate, mdnsHost.candidate])
  resolvers[2]!()
  await Promise.resolve()
  resolvers[3]!()
  await Promise.resolve()
  expect(sent).toEqual([ipv4Host, ipv6Host, mdnsHost, srflx, relay].map(value => value.candidate))
  resolvers[0]!()
  resolvers[4]!()
  expect(errors).not.toHaveBeenCalled()
})

test("end-of-candidates waits for the preceding uploads and separates subsequent candidates", async () => {
  const sent: string[] = []
  const finish: Array<() => void> = []
  const queue = createIceCandidateQueue({
    send: value => new Promise<void>(resolve => { sent.push(value.candidate); finish.push(resolve) }),
    onError: error => { throw error },
  })
  const host = "candidate:1 1 udp 2122260223 192.168.1.2 5000 typ host"
  for (const candidate of ["first", "second", "", host]) queue.enqueue({ candidate })
  queue.start()
  expect(sent).toEqual(["first", "second"])
  finish[1]!()
  await Promise.resolve()
  expect(sent).toEqual(["first", "second"])
  finish[0]!()
  await Promise.resolve()
  expect(sent).toEqual(["first", "second", ""])
  finish[2]!()
  await Promise.resolve()
  expect(sent).toEqual(["first", "second", "", host])
  finish[3]!()
})
