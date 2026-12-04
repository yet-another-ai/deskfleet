import { Duplex } from "node:stream"
import { createCredentialPipe } from "@deskfleet/native"

/** Each instance gets its DACL at creation, including replacements after accept. */
export async function listenCredentialPipe(name: string, accept: (socket: Duplex) => void) {
  let next = await createCredentialPipe(name, true)
  let closed = false
  const listening = (async () => {
    while (!closed) {
      const pipe = next
      await pipe.connect()
      next = await createCredentialPipe(name, false)
      if (closed) { pipe.close(); next.close(); break }
      const socket = new Duplex({
        allowHalfOpen: false,
        read() {
          void pipe.read().then(bytes => this.push(bytes.length ? bytes : null), error => this.destroy(error))
        },
        write(chunk, _encoding, callback) { void pipe.write(chunk).then(() => callback(), callback) },
        destroy(error, callback) { pipe.close(); callback(error) },
      })
      accept(socket)
    }
  })().catch(error => {
    next.close()
    if (!closed) console.error("Credential pipe listener stopped", error)
  })
  return async () => { closed = true; next.close(); await listening }
}
