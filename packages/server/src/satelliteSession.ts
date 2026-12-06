import {
	buildBegin,
	buildCaps,
	buildPong,
	capabilitiesFor,
	ERRORS,
	parseLineParameters,
	serialiseError,
	serialiseMessage,
	SatelliteLineBuffer,
	splitSatelliteCommand,
	SUPPORTED_API_VERSION,
	unknownCommandError,
	type BitmapFormat,
	type ParsedParams,
	type SatelliteCapabilities,
} from '@satellite-mock/protocol'
import type { Config } from './config.js'
import type { Logger } from './logging.js'
import { truncate } from './logging.js'
import { TokenBucket } from './limits.js'
import type { SatelliteConnection } from './transport/types.js'
import type { BitmapCache } from './bitmapCache.js'
import { ControlEventSender } from './controlEvents.js'
import type { Device, DeviceRegistry } from './devices.js'
import type { SatelliteEvents, Subscription } from './events.js'
import { telemetry } from './telemetry.js'

/** A handler for one protocol command. Phase 3 registers the device commands here. */
export type CommandHandler = (context: CommandContext) => void

export interface CommandContext {
	session: SatelliteSession
	command: string
	/** The unparsed remainder of the line — `PING` needs it raw. */
	body: string
	params: ParsedParams
}

/**
 * How a duplicate device id is handled.
 *
 * `strict` is Companion's own behaviour: the socket that already holds the id is told, and the one
 * that asked gets no reply whatsoever. `friendly` is this server being more helpful than the real
 * thing — it accepts the registration and draws the reason onto the surface, because otherwise the
 * newcomer is in a dead end it cannot see or escape: it never gets a claim code, so it cannot even
 * reach the web UI to find out why. See docs/sessions.md.
 */
export type DuplicatePolicy = 'friendly' | 'strict'

export interface SatelliteSessionOptions {
	connection: SatelliteConnection
	config: Config
	logger: Logger
	capabilities?: SatelliteCapabilities
	/** Lets the operator disable subscriptions on a version that supports them, as Companion does. */
	subscriptionsEnabled?: boolean
	/** Narrow what CAPS advertises, to exercise a client's bitmap-format fallback. */
	bitmapFormats?: readonly BitmapFormat[] | undefined
	/** What to do when a second connection claims an already-registered device id. */
	duplicatePolicy?: DuplicatePolicy
	handlers?: Map<string, CommandHandler>
	/** Server-wide, because device ids are global in Companion — see DeviceRegistry. */
	devices: DeviceRegistry
	events?: SatelliteEvents
	now?: () => number
}

/**
 * Per-connection protocol state: the handshake, line framing, liveness and rate limiting.
 *
 * Deliberately knows nothing about devices or sessions-in-the-UI sense — Phase 3 layers those on by
 * registering command handlers, which keeps this file about the wire and only the wire.
 */
export class SatelliteSession {
	readonly connection: SatelliteConnection
	readonly capabilities: SatelliteCapabilities
	readonly devices: DeviceRegistry
	readonly events: SatelliteEvents
	readonly duplicatePolicy: DuplicatePolicy
	/** Subscriptions are per-connection, not per-device — they exist without any surface at all. */
	readonly subscriptions = new Map<string, Subscription>()
	/**
	 * The bitmaps the client caches for this connection (1.16), or null until it opts in with
	 * `BITMAP-CACHE`. Per connection, as in Companion: shared by every device and subscription on it.
	 */
	bitmapCache: BitmapCache | null = null
	/** `CONTROL-EVENT` for presses on this connection's devices (1.17). */
	readonly controlEvents = new ControlEventSender((line) => this.send(line))

	readonly #config: Config
	readonly #logger: Logger
	readonly #buffer: SatelliteLineBuffer
	readonly #messageBucket: TokenBucket
	readonly #byteBucket: TokenBucket
	readonly #handlers: Map<string, CommandHandler>
	readonly #now: () => number

	#lastReceivedAt: number
	#closed = false

	constructor(options: SatelliteSessionOptions) {
		this.connection = options.connection
		this.devices = options.devices
		this.events = options.events ?? {}
		this.#config = options.config
		this.#logger = options.logger
		this.#now = options.now ?? Date.now
		this.capabilities = options.capabilities ?? capabilitiesFor(SUPPORTED_API_VERSION)
		this.#handlers = options.handlers ?? new Map()
		// Companion's own line splitter: one frame is not one message, a trailing \r is dropped, and
		// a line over the limit (complete or not) is an overflow.
		this.#buffer = new SatelliteLineBuffer(options.config.MAX_LINE_BYTES)
		this.#lastReceivedAt = this.#now()

		this.#messageBucket = new TokenBucket(
			options.config.MAX_MESSAGES_PER_SECOND,
			options.config.MAX_MESSAGES_PER_SECOND,
			this.#now
		)
		this.#byteBucket = new TokenBucket(
			options.config.MAX_BYTES_PER_SECOND,
			options.config.MAX_BYTES_PER_SECOND,
			this.#now
		)

		this.#subscriptionsEnabled = options.subscriptionsEnabled ?? true
		this.duplicatePolicy = options.duplicatePolicy ?? 'friendly'
		this.#bitmapFormats = options.bitmapFormats
	}

	readonly #bitmapFormats: readonly BitmapFormat[] | undefined

	readonly #subscriptionsEnabled: boolean

	/**
	 * Whether subscription commands should work right now.
	 *
	 * Two separate conditions, and the distinction matters: the API version decides whether the
	 * feature *exists*, and the operator toggle decides whether it is *enabled* — which is exactly
	 * the split `CAPS` exists to express.
	 */
	get subscriptionsAvailable(): boolean {
		return this.capabilities.subscriptions && this.#subscriptionsEnabled
	}

	/** Drop every device this connection registered. Called once, on close. */
	cleanup(): Device[] {
		const removed = this.devices.removeAllFor(this.connection)
		for (const device of removed) this.events.onDeviceRemoved?.(this, device)
		this.subscriptions.clear()
		this.controlEvents.clear()
		this.bitmapCache = null
		return removed
	}

	/** Send a line and record it in the trace. All outbound traffic goes through here. */
	send(line: string): void {
		this.connection.send(line)
		this.events.onLine?.(this, 'out', line)
	}

	/** Send `BEGIN`, and `CAPS` if the advertised version is new enough to have it. */
	sendHandshake(): void {
		const handshake = {
			companionVersion: this.#config.COMPANION_VERSION,
			subscriptionsEnabled: this.#subscriptionsEnabled,
			...(this.#bitmapFormats ? { bitmapFormats: this.#bitmapFormats } : {}),
		}
		this.send(buildBegin(this.capabilities, handshake))
		const caps = buildCaps(this.capabilities, handshake)
		if (caps) this.send(caps)
	}

	/** The longest line this connection accepts, which bounds any single parameter. */
	get maxLineBytes(): number {
		return this.#config.MAX_LINE_BYTES
	}

	get lastReceivedAt(): number {
		return this.#lastReceivedAt
	}

	/** True once the connection has been idle past the configured timeout. */
	isIdle(): boolean {
		return this.#lastReceivedAt < this.#now() - this.#config.IDLE_TIMEOUT_MS
	}

	isExpired(): boolean {
		return this.connection.openedAt < this.#now() - this.#config.MAX_CONNECTION_LIFETIME_MS
	}

	/**
	 * Feed an inbound chunk.
	 *
	 * Rate limiting happens here, before parsing, so a flood costs a bucket check rather than a
	 * parse. Note the reference client pings at 10 Hz, so the defaults have to accommodate a
	 * genuinely chatty client — see docs/protocol.md §4.
	 */
	receive(chunk: string): void {
		if (this.#closed) return

		this.#lastReceivedAt = this.#now()

		const bytes = Buffer.byteLength(chunk)
		if (!this.#byteBucket.take(bytes) || !this.#messageBucket.take()) {
			this.#logger.warn({ bytes }, 'rate limit exceeded, closing connection')
			telemetry.limitHit('message-rate')
			this.#sendError('ERROR', 'Rate limit exceeded')
			this.close()
			return
		}

		const { lines, overflow } = this.#buffer.push(chunk)
		for (const line of lines) {
			this.events.onLine?.(this, 'in', line)
			// Contained, as Companion does: a reply that cannot be formatted (a client-supplied value
			// with a stray \r in it, say) throws, and one bad line must not take the connection down.
			try {
				this.#handleLine(line)
			} catch (error) {
				this.#logger.error({ err: error, line: truncate(line) }, 'error processing line')
			}
			if (this.#closed) return
		}

		if (overflow) {
			this.#logger.warn({ limit: this.#config.MAX_LINE_BYTES }, 'line too long, closing connection')
			// Reproduces upstream's doubled token: message name ERROR *and* status ERROR.
			telemetry.limitHit('line-length')
			this.#sendError('ERROR', ERRORS.lineTooLong)
			this.close()
		}
	}

	#handleLine(line: string): void {
		const { command, body } = splitSatelliteCommand(line)
		const upper = command.toUpperCase()

		// Skip the parse for PING: its payload is the raw remainder, and it is by far the most
		// frequent message on the wire.
		if (upper === 'PING') {
			// Deliberately unanswered when the chaos tool asks for it. A client should notice the
			// silence and reconnect; one that does not will sit on a dead socket forever.
			if (!this.connection.swallowPings) this.send(buildPong(body))
			return
		}
		if (upper === 'PONG') return
		if (upper === 'QUIT') {
			this.close()
			return
		}

		const handler = this.#handlers.get(upper)
		if (!handler) {
			this.#logger.debug({ line: truncate(line) }, 'unknown command')
			// `ERROR MESSAGE="…"` — no status token. Distinct from the doubled-ERROR line-too-long
			// case below, which upstream emits with both a message name and a status of ERROR.
			this.send(serialiseMessage('ERROR', null, null, { MESSAGE: unknownCommandError(upper) }))
			return
		}

		try {
			handler({ session: this, command: upper, body, params: parseLineParameters(body) })
		} catch (error) {
			this.#logger.error({ err: error, command: upper }, 'error handling command')
		}
	}

	#sendError(messageName: string, message: string): void {
		this.send(serialiseError(messageName, null, message))
	}

	/**
	 * Close the connection, optionally with a WebSocket status code the client can read.
	 *
	 * Without a code this is Companion's `destroy()`: an abrupt terminate, which is what the server
	 * does on its own error paths. A code is only ever supplied by the fault-injection tools, where
	 * the whole point is to see how the client's reconnect logic reacts to each one.
	 */
	close(code?: number, reason?: string): void {
		if (this.#closed) return
		this.#closed = true

		if (code !== undefined && this.connection.closeWith) this.connection.closeWith(code, reason)
		else this.connection.destroy()
	}

	get closed(): boolean {
		return this.#closed
	}
}
