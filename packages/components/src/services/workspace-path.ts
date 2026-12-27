/** The target machine can run a different OS from this client. */
export function pathKey(path: string): string {
  const windows = /^(?:[a-z]:[/\\]|\\\\|\/\/)/iu.test(path)
  return (windows ? path.replaceAll("\\", "/").toLowerCase() : path).replace(/\/+$/u, "")
}
