import {
	buildBitmapEvictions,
	buildErrorResponse,
	buildOk,
	buildSubState,
	buildSurface,
	controlAt,
	decodeBase64,
	decodeSatelliteVariableValue,
	ERRORS,
	ID_PATTERN,
	isFalsey,
	isTruthy,
	layoutFromLegacyParams,
	LOCATION_PATTERN,
	parseBitmapFormat,
	parseByteCount,
	parseKeyParam,
	parseRotationDelta,
	parseSatelliteControlEvents,
	parseSatelliteVariableEncoding,
	parseStringParamWithBooleanFallback,
	parseTransferableValues,
	RESERVED_ID_PREFIXES,
	SatelliteConfigFieldsSchema,
	SatelliteSurfaceAppearanceSchema,
	SatelliteSurfaceLayoutSchema,
	type ParsedParams,
	type TransferableValue,
	type SatelliteControlStylePreset,
} from '@satellite-mock/protocol'
import { z } from 'zod'
import { BitmapCache } from './bitmapCache.js'
import type { Device } from './devices.js'
import { DEFAULT_BUTTON_STYLE } from './render/buttonStyle.js'
import type { CommandContext, CommandHandler, SatelliteSession } from './satelliteSession.js'

/**
 * Handlers for every inbound command.
 *
 * Validation order matters and is copied from upstream: a client that sends a message with several
 * problems must be told about the *same* one Companion would report, or a client author debugging
 * against the mock chases a different bug than the one they have.
 */

/** How much decoded JSON we will accept in a single parameter, before parsing it. */
const MAX_DECODED_JSON_BYTES = 256 * 1024
const MAX_VARIABLES = 32
const MAX_CONFIG_FIELDS = 32
const MAX_DEVICES_PER_CONNECTION = 4
const MAX_SUBSCRIPTIONS_PER_CONNECTION = 64
/** The mock actually rasterises every control, so it caps rendered controls below upstream's grid limit. */
const MAX_RENDERED_CONTROLS = 512
const MAX_BITMAP_DIMENSION = 512
/**
 * Most a client may ask the server to track in its bitmap cache. Companion has no limit, but the
 * record costs the server memory per id, and the mock is public.
 */
const MAX_BITMAP_CACHE_BYTES = 256 * 1024 * 1024

function fail(session: SatelliteSession, messageName: string, deviceId: string | null, message: string): void {
	session.send(buildErrorResponse(messageName, deviceId, message, session.capabilities))
}

function ok(
	session: SatelliteSession,
	messageName: string,
	deviceId: string | null,
	args: Record<string, string | number | boolean> = {}
): void {
	session.send(buildOk(messageName, deviceId, session.capabilities, args))
}

/** Decode a base64 JSON parameter, size-checked before decode and before parse. */
function decodeJsonParam(value: string, maxDecodedBytes = MAX_DECODED_JSON_BYTES): unknown | undefined {
	const decoded = decodeBase64(value, maxDecodedBytes)
	if (decoded === undefined) return undefined
	try {
		return JSON.parse(decoded)
	} catch {
		return undefined
	}
}

/** Upstream's device lookup: missing id, or a device owned by someone else, are indistinguishable. */
function requireDevice(context: CommandContext, messageName: string): Device | undefined {
	const { session, params } = context
	if (!params.DEVICEID) {
		fail(session, messageName, null, ERRORS.missingDeviceId)
		return undefined
	}
	const id = String(params.DEVICEID)
	const device = session.devices.getOwned(id, session.connection)
	if (!device) {
		fail(session, messageName, id, ERRORS.deviceNotFound)
		return undefined
	}
	return device
}

function styleWithinLimits(style: SatelliteControlStylePreset): boolean {
	if (!style.bitmap) return true
	return style.bitmap.w <= MAX_BITMAP_DIMENSION && style.bitmap.h <= MAX_BITMAP_DIMENSION
}

const addDevice: CommandHandler = (context) => {
	const messageName = 'ADD-DEVICE'
	const { session, params } = context

	if (!params.DEVICEID || params.DEVICEID === true) return fail(session, messageName, null, ERRORS.missingDeviceId)
	if (!params.PRODUCT_NAME) return fail(session, messageName, String(params.DEVICEID), ERRORS.missingProductName)

	const id = String(params.DEVICEID)
	const serial = params.SERIAL ? String(params.SERIAL) : id

	// Upstream checks only `serial` here, so a reserved DEVICEID paired with a clean SERIAL is
	// accepted. Faithfully reproduced: a client relying on that would otherwise break against us.
	if (RESERVED_ID_PREFIXES.some((prefix) => serial.startsWith(prefix))) {
		return fail(session, messageName, id, params.SERIAL ? ERRORS.reservedSerial : ERRORS.reservedDeviceId)
	}

	const existing = session.devices.get(id)
	/** Set when another connection already holds this id and we are going to say so on the surface. */
	let idInUse = false
	if (existing) {
		if (existing.connection === session.connection) return fail(session, messageName, id, ERRORS.deviceAlreadyAdded)

		// Quirk, and the same under either policy: the error goes to the socket that already holds
		// the device. That client is entitled to know someone tried to take its id, and it keeps it.
		// Sent straight to the other connection rather than through its session: we hold the device,
		// not its session. It therefore does not appear in that session's trace, which is a known gap.
		existing.connection.send(
			buildErrorResponse(messageName, id, ERRORS.deviceExistsElsewhere, session.capabilities)
		)

		// Companion sends the requesting socket nothing at all, leaving it to time out.
		if (session.duplicatePolicy === 'strict') return

		// Friendly: carry on and build the surface, so there is something to draw the reason onto.
		// Note this also moves the duplicate check *after* layout validation for this policy — a
		// request that is both duplicate and malformed reports the malformed layout, because a
		// surface we cannot build is a surface we cannot explain anything on.
		idInUse = true
	}

	if (session.devices.forConnection(session.connection).length >= MAX_DEVICES_PER_CONNECTION) {
		return fail(session, messageName, id, 'Too many devices on this connection')
	}

	// --- layout ---
	let surface
	if (params.LAYOUT_MANIFEST && session.capabilities.layoutManifest) {
		const decoded = decodeJsonParam(String(params.LAYOUT_MANIFEST))
		const parsed = decoded === undefined ? undefined : SatelliteSurfaceLayoutSchema.safeParse(decoded)
		if (!parsed?.success) return fail(session, messageName, id, ERRORS.invalidLayoutManifest)
		surface = buildSurface(parsed.data, true)
	} else {
		const layout = layoutFromLegacyParams(params)
		if (typeof layout === 'string') return fail(session, messageName, id, layout)
		surface = buildSurface(layout, false)
	}

	if (surface.controls.size > MAX_RENDERED_CONTROLS) {
		return fail(session, messageName, id, `Too many controls (limit ${MAX_RENDERED_CONTROLS})`)
	}
	for (const control of surface.controls.values()) {
		// Rejected rather than silently clamped, so a client bug surfaces instead of producing
		// mysteriously wrong-sized images.
		if (!styleWithinLimits(control.style)) {
			return fail(session, messageName, id, `Bitmap too large (limit ${MAX_BITMAP_DIMENSION}px)`)
		}
	}

	// --- variables ---
	let variables: TransferableValue[] = []
	if (params.VARIABLES !== undefined && session.capabilities.transferableValues) {
		const decoded = decodeJsonParam(String(params.VARIABLES))
		const parsed = decoded === undefined ? undefined : parseTransferableValues(decoded)
		if (!parsed || parsed.length > MAX_VARIABLES) return fail(session, messageName, id, ERRORS.invalidVariables)
		variables = parsed
	}

	// --- config fields ---
	let configFields
	if (params.CONFIG_FIELDS !== undefined && session.capabilities.configFields) {
		const decoded = decodeJsonParam(String(params.CONFIG_FIELDS))
		const parsed = decoded === undefined ? undefined : SatelliteConfigFieldsSchema.safeParse(decoded)
		if (!parsed?.success || parsed.data.length > MAX_CONFIG_FIELDS) {
			return fail(session, messageName, id, ERRORS.invalidConfigFields)
		}
		configFields = parsed.data
	}

	const pincodeLock = params.PINCODE_LOCK
	const device: Device = {
		id,
		serial,
		serialIsUnique: params.SERIAL_IS_UNIQUE !== undefined ? isTruthy(params.SERIAL_IS_UNIQUE) : true,
		productName: String(params.PRODUCT_NAME),
		connection: session.connection,
		surface,
		bitmapFormat: parseBitmapFormat(params.BITMAP_FORMAT, session.capabilities.bitmapFormats),
		supportsBrightness:
			!session.capabilities.brightnessOptOut || params.BRIGHTNESS === undefined || isTruthy(params.BRIGHTNESS),
		supportsLockedState:
			session.capabilities.pincodeLock && (pincodeLock === 'FULL' || pincodeLock === 'PARTIAL')
				? pincodeLock
				: false,
		canChangePage:
			session.capabilities.changePage && typeof params.CAN_CHANGE_PAGE === 'string' && params.CAN_CHANGE_PAGE
				? params.CAN_CHANGE_PAGE
				: undefined,
		variables,
		configFields,
		addedAt: Date.now(),
		firmwareUpdateUrl: null,
		// Absent or unknown means `string`, so older clients keep receiving text. Before 1.16 the
		// parameter did not exist, and is ignored.
		variableEncoding: session.capabilities.jsonVariables
			? (parseSatelliteVariableEncoding(params.VARIABLE_ENCODING) ?? 'string')
			: 'string',
		// Unknown events are dropped, so a client can ask for ones a newer version defines.
		controlEvents: session.capabilities.controlEvents ? parseSatelliteControlEvents(params.CONTROL_EVENTS) : [],
		appearance: null,
	}

	if (idInUse) {
		// Deliberately not registered: the id belongs to the other connection and it keeps it, so
		// this surface can be drawn on but never driven. Input referencing the id is refused by
		// `getOwned` exactly as it would be for any unregistered device.
		session.events.onDeviceRejected?.(session, device, 'id-in-use')
		ok(session, messageName, id)
		return
	}

	session.devices.add(device)
	session.events.onDeviceAdded?.(session, device)
	ok(session, messageName, id)
}

const removeDevice: CommandHandler = (context) => {
	const device = requireDevice(context, 'REMOVE-DEVICE')
	if (!device) return
	context.session.devices.remove(device.id)
	context.session.controlEvents.forgetDevice(device.id)
	context.session.events.onDeviceRemoved?.(context.session, device)
	ok(context.session, 'REMOVE-DEVICE', device.id)
}

/** Resolve the target control for a legacy or advanced input message. */
function resolveControl(context: CommandContext, messageName: string, device: Device): { id: string } | undefined {
	const { session, params } = context

	if (device.surface.fromManifest) {
		if (!params.CONTROLID) {
			fail(session, messageName, device.id, ERRORS.missingControlId)
			return undefined
		}
		const controlId = String(params.CONTROLID)
		if (!device.surface.controls.has(controlId)) {
			fail(session, messageName, device.id, ERRORS.unknownControlId)
			return undefined
		}
		return { id: controlId }
	}

	// A falsey KEY is rejected here, before parseKeyParam — which is what stops `KEY=` resolving to
	// key 0. See the quirk list in docs/protocol.md.
	if (!params.KEY) {
		fail(session, messageName, device.id, ERRORS.missingKey)
		return undefined
	}
	const xy = parseKeyParam(String(params.KEY), device.surface.gridSize)
	if (!xy) {
		fail(session, messageName, device.id, ERRORS.invalidKey)
		return undefined
	}
	const control = controlAt(device.surface, xy[0], xy[1])
	if (!control) {
		fail(session, messageName, device.id, ERRORS.invalidKey)
		return undefined
	}
	return { id: control.id }
}

const keyPress: CommandHandler = (context) => {
	const messageName = 'KEY-PRESS'
	const device = requireDevice(context, messageName)
	if (!device) return

	const control = resolveControl(context, messageName, device)
	if (!control) return

	if (!context.params.PRESSED) return fail(context.session, messageName, device.id, ERRORS.missingPressed)
	const pressed = !isFalsey(context.params.PRESSED)

	context.session.events.onKeyPress?.(context.session, device, control.id, pressed)
	ok(context.session, messageName, device.id)
	// After the OK, as Companion replies before the actions run that the events report.
	context.session.controlEvents.keyPress(device, control.id, pressed)
}

const keyRotate: CommandHandler = (context) => {
	const messageName = 'KEY-ROTATE'
	const { session, params } = context
	const device = requireDevice(context, messageName)
	if (!device) return

	const control = resolveControl(context, messageName, device)
	if (!control) return

	if (!params.DIRECTION) return fail(session, messageName, device.id, ERRORS.missingDirection)
	const delta = parseRotationDelta(params.DIRECTION, session.capabilities.rotaryAmount)

	session.events.onKeyRotate?.(session, device, control.id, delta)
	ok(session, messageName, device.id)
}

const pincodeKey: CommandHandler = (context) => {
	const messageName = 'PINCODE-KEY'
	const device = requireDevice(context, messageName)
	if (!device) return

	const key = context.params.KEY
	if (!key) return fail(context.session, messageName, device.id, ERRORS.missingKey)

	const digit = Number(key)
	if (isNaN(digit) || digit < 0 || digit > 9) return fail(context.session, messageName, device.id, ERRORS.invalidKey)

	context.session.events.onPincodeKey?.(context.session, device, digit)
	ok(context.session, messageName, device.id)
}

const setVariableValue: CommandHandler = (context) => {
	const messageName = 'SET-VARIABLE-VALUE'
	const { session, params } = context
	const device = requireDevice(context, messageName)
	if (!device) return

	const variable = params.VARIABLE
	if (!variable || variable === true) return fail(session, messageName, device.id, ERRORS.missingVariable)

	const encoded = params.VALUE
	if (encoded === undefined || encoded === true) return fail(session, messageName, device.id, ERRORS.missingValue)

	// ENCODING arrived in 1.16; an older server ignores it and takes the value as text.
	const encoding = session.capabilities.jsonVariables ? parseSatelliteVariableEncoding(params.ENCODING) : 'string'
	if (!encoding) return fail(session, messageName, device.id, ERRORS.invalidEncoding)

	const text = decodeBase64(encoded, MAX_DECODED_JSON_BYTES)
	if (text === undefined) return fail(session, messageName, device.id, ERRORS.missingValue)

	let value: unknown
	try {
		value = decodeSatelliteVariableValue(text, encoding)
	} catch {
		return fail(session, messageName, device.id, ERRORS.invalidValue)
	}

	session.events.onVariableValue?.(session, device, variable, value)
	// The variable name is echoed only from 1.7.1.
	ok(session, messageName, device.id, session.capabilities.echoVariableOnOk ? { VARIABLE: variable } : {})
}

/**
 * `DEVICE-APPEARANCE` (1.15): how to draw the face of the surface. Its own message rather than part of
 * `ADD-DEVICE`, because a body image can be large. All or nothing, as in Companion: one that does not
 * place every control of the layout is refused whole, rather than drawing a face with holes in it.
 */
const deviceAppearance: CommandHandler = (context) => {
	const messageName = 'DEVICE-APPEARANCE'
	const { session, params } = context
	const device = requireDevice(context, messageName)
	if (!device) return

	if (!params.APPEARANCE || params.APPEARANCE === true) {
		return fail(session, messageName, device.id, ERRORS.missingAppearance)
	}

	const invalid = (reason: string) =>
		// The reason may span lines (from zod), which a message value cannot.
		fail(session, messageName, device.id, `Invalid APPEARANCE: ${reason.replace(/\s*[\r\n]+\s*/g, ' ')}`)

	// Bounded by the line limit already; the decoded size is checked again so a body image is never
	// parsed beyond it.
	const decoded = decodeJsonParam(params.APPEARANCE, session.maxLineBytes)
	if (decoded === undefined) return invalid('it is not base64 encoded JSON')

	const parsed = SatelliteSurfaceAppearanceSchema.safeParse(decoded)
	if (!parsed.success) return invalid(z.prettifyError(parsed.error))

	const appearance = parsed.data
	const uncovered = [...device.surface.controls.keys()].filter((id) => !Object.hasOwn(appearance.controls, id))
	if (uncovered.length > 0) return invalid(`it is missing controls: ${uncovered.join(', ')}`)

	device.appearance = appearance
	session.events.onDeviceAppearance?.(session, device)
	ok(session, messageName, device.id)
}

/**
 * `BITMAP-CACHE` (1.16): opt in to caching bitmaps, resize the budget, or purge with 0. Synchronous,
 * so no message can be sent between deciding what to evict and telling the client.
 */
const bitmapCacheSize: CommandHandler = (context) => {
	const messageName = 'BITMAP-CACHE'
	const { session, params } = context

	const budgetBytes = parseByteCount(params.BYTES)
	if (budgetBytes === null) return fail(session, messageName, null, ERRORS.invalidBytes)
	if (budgetBytes > MAX_BITMAP_CACHE_BYTES) {
		return fail(session, messageName, null, `Cache too large (limit ${MAX_BITMAP_CACHE_BYTES} bytes)`)
	}

	const cache = session.bitmapCache
	if (budgetBytes === 0) {
		// Purge: everything goes, and the client may drop its cache once it has the OK.
		if (cache) for (const line of buildBitmapEvictions('all')) session.send(line)
		session.bitmapCache = null
	} else if (cache) {
		const evicted = cache.resize(budgetBytes)
		const lines =
			evicted.length > 0 && cache.entryCount === 0 ? buildBitmapEvictions('all') : buildBitmapEvictions(evicted)
		for (const line of lines) session.send(line)
	} else {
		session.bitmapCache = new BitmapCache(budgetBytes)
	}

	ok(session, messageName, null, { BYTES: budgetBytes })
}

/**
 * `BITMAP-COST` (1.16): what a cached bitmap really costs the client to store. Never answered, as in
 * Companion, except with an error.
 */
const bitmapCost: CommandHandler = (context) => {
	const messageName = 'BITMAP-COST'
	const { session, params } = context

	const bitmapId = params.BITMAP_ID
	if (typeof bitmapId !== 'string' || !bitmapId) return fail(session, messageName, null, ERRORS.missingBitmapId)
	const bytes = parseByteCount(params.BYTES)
	if (bytes === null) return fail(session, messageName, null, ERRORS.invalidBytes)

	// A report for a bitmap since evicted, or after caching was turned off, is harmless.
	const evicted = session.bitmapCache?.setCost(bitmapId, bytes) ?? []
	for (const line of buildBitmapEvictions(evicted)) session.send(line)
}

const firmwareUpdateInfo: CommandHandler = (context) => {
	const messageName = 'FIRMWARE-UPDATE-INFO'
	const device = requireDevice(context, messageName)
	if (!device) return

	const url = context.params.UPDATE_URL
	if (url === undefined || url === true) return fail(context.session, messageName, device.id, ERRORS.missingUpdateUrl)

	// Stored as inert text and surfaced in the web UI. Never fetched, never linkified — this is the
	// only user-supplied URL the protocol carries, and the no-egress invariant depends on it staying
	// data. See docs/security.md.
	device.firmwareUpdateUrl = url === '' ? null : url
	context.session.events.onFirmwareUpdateInfo?.(context.session, device, device.firmwareUpdateUrl)
	ok(context.session, messageName, device.id)
}

const changePage: CommandHandler = (context) => {
	const messageName = 'CHANGE-PAGE'
	const device = requireDevice(context, messageName)
	if (!device) return

	if (context.params.DIRECTION === undefined) {
		return fail(context.session, messageName, device.id, ERRORS.missingDirection)
	}
	const forward = isTruthy(context.params.DIRECTION)

	// Companion silently ignores this when the user has disabled page changes, and always answers OK.
	context.session.events.onChangePage?.(context.session, device, forward)
	ok(context.session, messageName, device.id)
}

// --- subscriptions ---

function requireSubscriptions(session: SatelliteSession, messageName: string): boolean {
	if (session.subscriptionsAvailable) return true
	fail(session, messageName, null, ERRORS.subscriptionsNotEnabled)
	return false
}

function parseSubStyle(params: ParsedParams): SatelliteControlStylePreset | undefined {
	if (params.STYLE && params.STYLE !== true) {
		const decoded = decodeJsonParam(String(params.STYLE))
		if (decoded === undefined || typeof decoded !== 'object') return undefined
		return decoded as SatelliteControlStylePreset
	}

	const style: SatelliteControlStylePreset = {}
	if (params.BITMAP !== undefined && !isFalsey(params.BITMAP)) {
		let size = Number(params.BITMAP)
		if (isNaN(size) || size < 5) size = 72
		style.bitmap = { w: size, h: size }
	}
	// `isTruthy('hex')` is false — it only accepts true/yes/>=1 — so checking it here silently
	// dropped colours for every `ADD-SUB COLORS=hex`. Upstream uses this helper for both the
	// surface and the subscription path, and so must we.
	const colors = parseStringParamWithBooleanFallback(['hex', 'rgb'] as const, 'hex', params.COLORS)
	if (colors) style.colors = colors
	style.text = params.TEXT !== undefined && isTruthy(params.TEXT)
	style.textStyle = params.TEXT_STYLE !== undefined && isTruthy(params.TEXT_STYLE)
	return style
}

const addSub: CommandHandler = (context) => {
	const messageName = 'ADD-SUB'
	const { session, params } = context
	if (!requireSubscriptions(session, messageName)) return

	const subId = params.SUBID
	if (!subId || subId === true) return fail(session, messageName, null, ERRORS.missingSubId)
	const id = String(subId)
	if (!ID_PATTERN.test(id)) return fail(session, messageName, null, ERRORS.invalidSubId)
	if (session.subscriptions.has(id)) return fail(session, messageName, null, ERRORS.subIdAlreadyInUse)
	if (session.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
		return fail(session, messageName, null, 'Too many subscriptions')
	}

	const locationStr = params.LOCATION
	if (!locationStr || locationStr === true) return fail(session, messageName, null, ERRORS.missingLocation)
	const match = LOCATION_PATTERN.exec(String(locationStr))
	if (!match) return fail(session, messageName, null, ERRORS.invalidLocation)

	const style = parseSubStyle(params)
	if (!style) return fail(session, messageName, null, ERRORS.invalidStyle)
	if (!styleWithinLimits(style))
		return fail(session, messageName, null, `Bitmap too large (limit ${MAX_BITMAP_DIMENSION}px)`)

	const subscription = {
		subId: id,
		location: { pageNumber: Number(match[1]), row: Number(match[2]), column: Number(match[3]) },
		style,
		bitmapFormat: parseBitmapFormat(params.BITMAP_FORMAT, session.capabilities.bitmapFormats),
	}
	session.subscriptions.set(id, subscription)

	session.send(buildOk(messageName, null, session.capabilities, { SUBID: id }))

	// Companion pushes the current state straight away — including for a location with no button,
	// which is a valid subscription that simply renders empty.
	//
	// The values are always filled in rather than omitted: a client that asked for colours and gets a
	// SUB-STATE carrying none may reasonably leave the button as it was, so an empty location still
	// has to say what empty looks like. This is also the *only* initial send — an earlier version had
	// a second layer following up with the real content, which produced a blank state then a real one
	// and worked only when that layer happened to be wired up.
	const content = session.events.resolveSubscriptionContent?.(subscription) ?? DEFAULT_BUTTON_STYLE
	session.send(
		buildSubState({
			subId: id,
			values: {
				pressed: content.pressed,
				type: content.type,
				color: content.bgColor,
				textColor: content.textColor,
				text: content.text,
				fontSize: content.fontSize,
			},
			preset: style,
			caps: session.capabilities,
		})
	)
	session.events.onSubscriptionAdded?.(session, subscription)
}

const removeSub: CommandHandler = (context) => {
	const messageName = 'REMOVE-SUB'
	const { session, params } = context
	if (!requireSubscriptions(session, messageName)) return

	const subId = params.SUBID
	if (!subId || subId === true) return fail(session, messageName, null, ERRORS.missingSubId)
	const id = String(subId)
	if (!session.subscriptions.has(id)) return fail(session, messageName, null, ERRORS.unknownSubId)

	session.subscriptions.delete(id)
	session.send(buildOk(messageName, null, session.capabilities, { SUBID: id }))
}

const subPress: CommandHandler = (context) => {
	const messageName = 'SUB-PRESS'
	const { session, params } = context
	if (!requireSubscriptions(session, messageName)) return

	const subId = params.SUBID
	if (!subId || subId === true) return fail(session, messageName, null, ERRORS.missingSubId)
	const id = String(subId)
	const subscription = session.subscriptions.get(id)
	if (!subscription) return fail(session, messageName, null, ERRORS.unknownSubId)

	if (!params.PRESSED) return fail(session, messageName, null, ERRORS.missingPressed)
	session.events.onSubPress?.(session, subscription, !isFalsey(params.PRESSED))
	session.send(buildOk(messageName, null, session.capabilities, { SUBID: id }))
}

const subRotate: CommandHandler = (context) => {
	const messageName = 'SUB-ROTATE'
	const { session, params } = context
	if (!requireSubscriptions(session, messageName)) return

	const subId = params.SUBID
	if (!subId || subId === true) return fail(session, messageName, null, ERRORS.missingSubId)
	const id = String(subId)
	const subscription = session.subscriptions.get(id)
	if (!subscription) return fail(session, messageName, null, ERRORS.unknownSubId)

	if (!params.DIRECTION) return fail(session, messageName, null, ERRORS.missingDirection)
	const delta = parseRotationDelta(params.DIRECTION, session.capabilities.rotaryAmount)
	session.events.onSubRotate?.(session, subscription, delta)
	session.send(buildOk(messageName, null, session.capabilities, { SUBID: id }))
}

/**
 * Commands available at the active capability level.
 *
 * Anything gated by version is filtered here rather than inside the handler, so an older profile
 * answers `Unknown command` exactly as a server of that vintage would, instead of a more helpful
 * error that no real Companion would ever send.
 */
export function buildCommandHandlers(capabilities: {
	keyRotate: boolean
	transferableValues: boolean
	pincodeLock: boolean
	subscriptions: boolean
	changePage: boolean
	firmwareUpdateInfo: boolean
	appearance: boolean
	bitmapCache: boolean
}): Map<string, CommandHandler> {
	const handlers = new Map<string, CommandHandler>([
		['ADD-DEVICE', addDevice],
		['REMOVE-DEVICE', removeDevice],
		['KEY-PRESS', keyPress],
	])

	if (capabilities.keyRotate) handlers.set('KEY-ROTATE', keyRotate)
	if (capabilities.transferableValues) handlers.set('SET-VARIABLE-VALUE', setVariableValue)
	if (capabilities.pincodeLock) handlers.set('PINCODE-KEY', pincodeKey)
	if (capabilities.changePage) handlers.set('CHANGE-PAGE', changePage)
	if (capabilities.firmwareUpdateInfo) handlers.set('FIRMWARE-UPDATE-INFO', firmwareUpdateInfo)
	if (capabilities.appearance) handlers.set('DEVICE-APPEARANCE', deviceAppearance)
	if (capabilities.bitmapCache) {
		handlers.set('BITMAP-CACHE', bitmapCacheSize)
		handlers.set('BITMAP-COST', bitmapCost)
	}
	if (capabilities.subscriptions) {
		handlers.set('ADD-SUB', addSub)
		handlers.set('REMOVE-SUB', removeSub)
		handlers.set('SUB-PRESS', subPress)
		handlers.set('SUB-ROTATE', subRotate)
	}

	return handlers
}
