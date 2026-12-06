/**
 * The Satellite API line codec, from Companion's own `@companion-app/satellite-protocol`.
 *
 * Companion's server uses exactly these, so re-exporting them is what keeps the mock's parsing
 * byte-for-byte the same as the real thing — quirks included, see docs/protocol.md §1.
 */
export {
	BANNED_PROPS,
	isFalsey,
	isTruthy,
	parseLineParameters,
	parseStringParamWithBooleanFallback,
	SatelliteLineBuffer,
	splitSatelliteCommand,
	parseSatelliteVariableEncoding,
	parseSatelliteControlEvents,
	encodeSatelliteVariableValue,
	decodeSatelliteVariableValue,
	type ParsedParams,
	type SatelliteLineBufferResult,
} from '@companion-app/satellite-protocol/codec'

/**
 * Read a `BYTES` parameter (1.16): a whole number of bytes, written as plain digits. Anything else
 * (missing, empty, signed, fractional, hex or padded) is null. Companion's own, which it does not export.
 */
export function parseByteCount(raw: string | true | undefined): number | null {
	if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
	const bytes = Number(raw)
	return Number.isSafeInteger(bytes) ? bytes : null
}
