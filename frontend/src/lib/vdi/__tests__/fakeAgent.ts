/**
 * For the tests that fake the guest agent at agentExec: `exec` is given the input of a
 * script without the number of the question, and what it prints repeats that number, as
 * every script does (`run` in guestAgent.ts). What is not one JSON object is left as it is.
 */
type Exec = (...a: any[]) => Promise<any>

export const repeatsAsk = (exec: Exec): Exec => async (target, command, input, ...rest) => {
  if (typeof input !== 'string') return exec(target, command, input, ...rest)
  const { ask } = JSON.parse(input)
  // As it was written, but for the number.
  const given = input.replace(/,?"ask":"[^"]*"/, '')
  const r = await exec(target, command, given === '{}' ? undefined : given, ...rest)
  try {
    const said = JSON.parse(r.out)
    if (ask && said && typeof said === 'object' && !Array.isArray(said)) return { ...r, out: r.out.trim().replace(/^\{(?=\s*(\}?))/, (_: string, end: string) => `{"ask":${JSON.stringify(ask)}${end ? '' : ','}`) + '\r\n' }
  } catch {}
  return r
}
