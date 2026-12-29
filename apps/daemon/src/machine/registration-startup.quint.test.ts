import assert from "node:assert/strict"
import test from "node:test"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { registrationKey, RegistrationIdentityError, type MachineRegistration } from "./directory.ts"
import { MachineRegistrations, RegistrationCleanupError } from "./registration-startup.ts"

interface Step {
  op: string
  phase: string
  a: string
  b: string
  target: string
  candidate: string
  saved: Record<string, string>
  active: Record<string, string>
}

const teams = ["a", "b", "c"]
const target = (teamId: string) => ({ serverUrl: "https://fleet.example", teamId })
const row = (team: string) => ({ ...target(team), directory: `dir-${team}` })

for (const { file, steps } of quintTraces<Step>("daemon_registration_startup")) test(`Quint registration startup ${file}`, async () => {
  let disk = [row("a"), row("b")]
  const outcomes = [steps[0]!.a, steps[0]!.b]
  const opened: string[] = []
  let phase = "starting"
  let candidate = ""
  let finish!: (ok: boolean) => void
  let pending: Promise<string> | undefined

  // Settle the catalog open or index write separately from starting prepare.
  const hold = (registration: MachineRegistration) => {
    assert.equal(candidate, "")
    candidate = registration.directory
    return new Promise<string>((resolve, reject) => {
      finish = ok => {
        candidate = ""
        if (ok) resolve(registration.directory)
        else reject(new Error("Prepare failed"))
      }
    })
  }
  const registrations = new MachineRegistrations(async (registration, first) => {
    if (phase !== "starting") {
      assert.equal(first, false)
      assert.deepEqual(registration, disk.find(entry => entry.teamId === registration.teamId))
      return hold(registration)
    }
    assert.equal(first, !opened.length)
    opened.push(registration.teamId)
    switch (outcomes.shift()) {
      case "ok": return registration.directory
      case "failed": throw new Error("Open failed")
      case "identity": throw new RegistrationIdentityError()
      case "cleanup": throw new RegistrationCleanupError([])
      default: assert.fail("Unexpected catalog open")
    }
  })
  for (const step of steps) {
    switch (step.op) {
      case "restore":
        try {
          await registrations.restore(disk)
          phase = "ready"
        } catch (error) {
          if (step.b === "identity") assert.ok(error instanceof RegistrationIdentityError)
          else if (step.b === "cleanup") assert.ok(error instanceof RegistrationCleanupError)
          else assert.ok(error instanceof AggregateError && error.errors.length === 2)
          phase = "blocked"
        }
        assert.deepEqual(opened, ["a", "b"])
        break
      case "prepare":
      case "reuse": {
        const preparing = registrations.prepare(target(step.target), async saved => {
          assert.equal(step.target, "c")
          assert.deepEqual(saved, disk)
          const registration = row(step.target)
          const machine = await hold(registration)
          disk = [...saved, registration]
          return { registration, machine }
        })
        pending = preparing.then(entry => entry.machine)
        if (step.op === "reuse") assert.equal(await pending, step.active[step.target])
        break
      }
      case "publish":
        finish(true)
        assert.equal(await pending, step.active[step.target])
        break
      case "fail":
        finish(false)
        await assert.rejects(pending!, /Prepare failed/)
        break
      case "blocked": break
      default: assert.fail(`Unknown operation ${step.op}`)
    }
    assert.equal(phase, step.phase)
    assert.equal(candidate, step.candidate)
    const saved = teams.filter(team => step.saved[team]).map(team => ({ ...target(team), directory: step.saved[team]! }))
    assert.deepEqual(disk, saved)
    assert.deepEqual(registrations.failed, saved.filter(entry => !step.active[entry.teamId]))
    for (const team of teams) {
      const active = registrations.active.get(registrationKey(target(team)))
      assert.equal(active?.machine ?? "", step.active[team])
      assert.equal(active?.registration.directory ?? "", step.active[team])
    }
  }
})
