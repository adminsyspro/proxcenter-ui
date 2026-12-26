/** A failed API call, with the parsed answer for the refusals that carry a code. */
export class ApiRequestError extends Error {
  constructor(message: string, readonly body: unknown) {
    super(message)
  }
}
