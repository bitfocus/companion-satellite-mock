/**
 * Where code deep in the server reports what the metrics count.
 *
 * Every hook is a no-op until `main.ts` connects them to the Prometheus metrics, so tests and
 * anything else that builds a component directly pay nothing and need no metrics object. It is a
 * module rather than an argument threaded through every constructor because the things worth
 * counting — limits refusing traffic, claims, renders — are scattered across layers that otherwise
 * have no reason to know metrics exist.
 */

/** Which limit refused something. A fixed set, so it is safe as a metric label. */
export type LimitName =
	| 'connection-total'
	| 'connection-per-ip'
	| 'connection-rate'
	| 'blackout'
	| 'message-rate'
	| 'line-length'
	| 'claim-per-ip'
	| 'claim-global'
	| 'ui-mutation'
	| 'ui-sockets'

export type ClaimResult = 'success' | 'not-found' | 'rate-limited' | 'busy' | 'too-many-sessions'

export interface Telemetry {
	limitHit(limit: LimitName): void
	claim(result: ClaimResult): void
	render(format: string, seconds: number): void
}

export const telemetry: Telemetry = {
	limitHit: () => {},
	claim: () => {},
	render: () => {},
}

/**
 * The command names it is safe to use as a metric label.
 *
 * The first word of a line comes from the client and can be anything, and every distinct label
 * value is a time series Prometheus keeps forever — so a client sending random command names would
 * grow the server's memory without bound. Anything not listed is counted as `OTHER`.
 */
const KNOWN_COMMANDS = new Set([
	// From clients.
	'ADD-DEVICE',
	'REMOVE-DEVICE',
	'KEY-PRESS',
	'KEY-ROTATE',
	'PINCODE-KEY',
	'SET-VARIABLE-VALUE',
	'ADD-SUB',
	'REMOVE-SUB',
	'SUB-PRESS',
	'SUB-ROTATE',
	'CHANGE-PAGE',
	'FIRMWARE-UPDATE-INFO',
	'PING',
	'PONG',
	'QUIT',
	// From the server.
	'BEGIN',
	'CAPS',
	'KEY-STATE',
	'KEYS-CLEAR',
	'SUB-STATE',
	'BRIGHTNESS',
	'LOCKED-STATE',
	'VARIABLE-VALUE',
	'DEVICE-CONFIG',
	'ERROR',
])

export function commandLabel(line: string): string {
	const command = (line.split(' ', 1)[0] ?? '').toUpperCase()
	return KNOWN_COMMANDS.has(command) ? command : 'OTHER'
}
