// Why a service gave no answer, in the words the person reads: never a code.
/** Why a service gave no answer, in the person's words: no
 *  codes; what happened, then what to do. The classes are models/anthropic.ts's, which the Pokee client shares. */
export function refusalWords(service: string, cls: string | undefined): string {
  if (cls === 'balance' || cls === 'spend_cap' || cls === 'self_limit') return `${service} says the account is out of credit or at its spending limit`;
  if (cls === 'config_error') return `${service} refused the request: check its key in Settings › Keys`;
  if (cls === 'rate_limited' || cls === 'ramp_limited' || cls === 'overloaded' || cls === 'server_5xx') return `${service} is busy`;
  if (cls === 'timeout' || cls === 'network') return `${service} could not be reached`;
  return `${service} did not answer`;
}
