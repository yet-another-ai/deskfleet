import type { EnrollmentTarget } from "@deskfleet/protocol/central"
import { RegistrationIdentityError, registrationKey, type MachineRegistration } from "./directory.ts"

/** An incomplete cleanup makes it unsafe to continue startup. */
export class RegistrationCleanupError extends AggregateError {}

type Active<T> = { registration: MachineRegistration; machine: T }

/** The durable index owns every directory, including those that failed to start.
 * The host serializes changes so a retry or append only publishes after success. */
export class MachineRegistrations<T> {
  readonly #saved = new Map<string, MachineRegistration>()
  readonly #active = new Map<string, Active<T>>()
  readonly #open: (registration: MachineRegistration, first: boolean) => Promise<T>

  constructor(open: (registration: MachineRegistration, first: boolean) => Promise<T>) {
    this.#open = open
  }

  get active(): ReadonlyMap<string, Active<T>> { return this.#active }

  get failed(): MachineRegistration[] {
    return [...this.#saved.values()].filter(registration => !this.#active.has(registrationKey(registration)))
  }

  async restore(registrations: MachineRegistration[]): Promise<void> {
    const failures: unknown[] = []
    for (const [index, registration] of registrations.entries()) {
      const key = registrationKey(registration)
      this.#saved.set(key, registration)
      try {
        const machine = await this.#open(registration, index === 0)
        this.#active.set(key, { registration, machine })
      } catch (error) {
        if (error instanceof RegistrationIdentityError || error instanceof RegistrationCleanupError) throw error
        failures.push(error)
      }
    }
    if (failures.length && !this.#active.size) {
      if (failures.length === 1) throw failures[0]
      throw new AggregateError(failures, "Failed to start every machine registration")
    }
  }

  async prepare(target: EnrollmentTarget, append: (saved: MachineRegistration[]) => Promise<Active<T>>): Promise<Active<T>> {
    const key = registrationKey(target)
    const active = this.#active.get(key)
    if (active) return active
    const registration = this.#saved.get(key)
    const entry = registration
      ? { registration, machine: await this.#open(registration, false) }
      : await append([...this.#saved.values()])
    this.#saved.set(key, entry.registration)
    this.#active.set(key, entry)
    return entry
  }
}
