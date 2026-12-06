import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { pino } from 'pino'
import { loadConfig, type Config } from './config.js'
import { SatelliteServer } from './satelliteServer.js'
import type { SatelliteEvents } from './events.js'

/**
 * Command-level tests, driven over a real socket.
 *
 * The point of these is fidelity: a client author debugging against the mock must be told about the
 * *same* problem Companion would report, in the same words, or they chase a different bug than the
 * one they have. So these assert on exact error strings and on validation order.
 */

const logger = pino({ level: 'silent' })
const servers: SatelliteServer[] = []
const sockets: WebSocket[] = []

interface Client {
	socket: WebSocket
	lines: string[]
	send(line: string): void
	waitFor(match: string | RegExp, timeoutMs?: number): Promise<string>
	/** Wait until `count` lines match — `waitFor` alone resolves on one already in the buffer. */
	waitForCount(match: string | RegExp, count: number, timeoutMs?: number): Promise<void>
	/** Every line received so far, so a test can assert something did NOT arrive. */
	readonly received: string[]
}

async function startServer(
	overrides: Partial<Config> = {},
	options: { events?: SatelliteEvents; subscriptionsEnabled?: boolean } = {}
): Promise<{ server: SatelliteServer; url: string }> {
	const config = { ...loadConfig({ NODE_ENV: 'test' }), SATELLITE_PORT: 0, ...overrides }
	const server = new SatelliteServer({ config, logger, ...options })
	await server.listen()
	servers.push(server)
	return { server, url: `ws://127.0.0.1:${server.address!.port}/ws/satellite` }
}

async function connect(url: string, query = ''): Promise<Client> {
	const socket = new WebSocket(url + query)
	sockets.push(socket)
	const lines: string[] = []
	socket.on('message', (data) => {
		for (const line of data.toString().split('\n')) if (line.length > 0) lines.push(line.trimEnd())
	})
	await new Promise<void>((resolve, reject) => {
		socket.once('open', () => resolve())
		socket.once('error', reject)
	})

	const client: Client = {
		socket,
		lines,
		received: lines,
		send: (line) => socket.send(line.endsWith('\n') ? line : `${line}\n`),
		async waitFor(match, timeoutMs = 2000) {
			const test = (l: string) => (typeof match === 'string' ? l.startsWith(match) : match.test(l))
			const deadline = Date.now() + timeoutMs
			for (;;) {
				const found = lines.find(test)
				if (found) return found
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${match}; got:\n${lines.join('\n')}`)
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
		},
		async waitForCount(match, count, timeoutMs = 2000) {
			const test = (l: string) => (typeof match === 'string' ? l.startsWith(match) : match.test(l))
			const deadline = Date.now() + timeoutMs
			for (;;) {
				if (lines.filter(test).length >= count) return
				if (Date.now() > deadline) {
					throw new Error(`timed out waiting for ${count}x ${match}; got:\n${lines.join('\n')}`)
				}
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
		},
	}
	await client.waitFor('BEGIN')
	return client
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close()
	for (const server of servers.splice(0)) await server.close()
})

const ADD = 'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME="Test Surface"'

describe('ADD-DEVICE', () => {
	it('registers a legacy surface', async () => {
		const { url, server } = await startServer()
		const client = await connect(url)
		client.send(ADD)
		expect(await client.waitFor('ADD-DEVICE')).toBe('ADD-DEVICE OK DEVICEID="dev1"')

		const device = server.devices.get('dev1')
		expect(device?.productName).toBe('Test Surface')
		expect(device?.surface.gridSize).toEqual({ rows: 4, columns: 8 })
		expect(device?.surface.fromManifest).toBe(false)
	})

	it.each([
		['ADD-DEVICE', 'ADD-DEVICE ERROR MESSAGE="Missing DEVICEID"'],
		['ADD-DEVICE DEVICEID=dev1', 'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Missing PRODUCT_NAME"'],
		[
			'ADD-DEVICE DEVICEID=emulator:1 PRODUCT_NAME=x',
			'ADD-DEVICE ERROR DEVICEID="emulator:1" MESSAGE="Reserved DEVICEID"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x SERIAL=group:1',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Reserved SERIAL"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x KEYS_TOTAL=0',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Invalid KEYS_TOTAL"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x KEYS_PER_ROW=99999',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Invalid KEYS_PER_ROW"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x LAYOUT_MANIFEST=bm90anNvbg==',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Invalid LAYOUT_MANIFEST"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x VARIABLES=bm90anNvbg==',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Invalid VARIABLES"',
		],
		[
			'ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x CONFIG_FIELDS=bm90anNvbg==',
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Invalid CONFIG_FIELDS"',
		],
	])('rejects %s', async (send, expected) => {
		const { url } = await startServer()
		const client = await connect(url)
		client.send(send)
		expect(await client.waitFor('ADD-DEVICE')).toBe(expected)
	})

	it('accepts a reserved DEVICEID when a clean SERIAL is supplied', async () => {
		// Upstream checks only the resolved serial, so this passes. Reproduced deliberately: a client
		// relying on it would otherwise work against Companion and fail against the mock.
		const { url } = await startServer()
		const client = await connect(url)
		client.send('ADD-DEVICE DEVICEID=emulator:1 PRODUCT_NAME=x SERIAL=streamdeck:123')
		expect(await client.waitFor('ADD-DEVICE')).toBe('ADD-DEVICE OK DEVICEID="emulator:1"')
	})

	it('rejects a second registration of the same id on the same connection', async () => {
		const { url } = await startServer()
		const client = await connect(url)
		client.send(ADD)
		await client.waitFor('ADD-DEVICE OK')
		client.lines.length = 0
		client.send(ADD)
		expect(await client.waitFor('ADD-DEVICE')).toBe(
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Device already added"'
		)
	})

	it('under ?duplicates=strict, tells the EXISTING connection and the new one nothing', async () => {
		const { url } = await startServer()
		const first = await connect(url, '?duplicates=strict')
		first.send(ADD)
		await first.waitFor('ADD-DEVICE OK')
		first.lines.length = 0

		const second = await connect(url, '?duplicates=strict')
		second.lines.length = 0
		second.send(ADD)

		expect(await first.waitFor('ADD-DEVICE')).toBe(
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Device exists elsewhere"'
		)
		await settle()
		// Companion's silence, reproduced exactly. This is what a client must survive in production.
		expect(second.received.filter((l) => l.startsWith('ADD-DEVICE'))).toEqual([])
	})

	it('by default accepts the second connection so it can be told why it cannot pair', async () => {
		const { url } = await startServer()
		const first = await connect(url)
		first.send(ADD)
		await first.waitFor('ADD-DEVICE OK')
		first.lines.length = 0

		const second = await connect(url)
		second.lines.length = 0
		second.send(ADD)

		// The holder is still told, exactly as under strict — it is entitled to know.
		expect(await first.waitFor('ADD-DEVICE')).toBe(
			'ADD-DEVICE ERROR DEVICEID="dev1" MESSAGE="Device exists elsewhere"'
		)
		// ...and the newcomer gets an answer instead of a dead end.
		expect(await second.waitFor('ADD-DEVICE')).toBe('ADD-DEVICE OK DEVICEID="dev1"')
	})

	it('the friendly path does not let the second connection take over the id', async () => {
		const { url, server } = await startServer()
		const first = await connect(url)
		first.send(ADD)
		await first.waitFor('ADD-DEVICE OK')

		const second = await connect(url)
		second.send(ADD)
		await second.waitFor('ADD-DEVICE OK')
		await settle()

		// One registration, still owned by the connection that got there first. Accepting the
		// newcomer must never become a way to hijack a surface.
		expect(server.devices.size).toBe(1)

		// Ownership proven by who can drive it, rather than by comparing the single registration
		// against itself. The first connection still can...
		first.lines.length = 0
		first.send('KEY-PRESS DEVICEID="dev1" KEY=0 PRESSED=1')
		expect(await first.waitFor('KEY-PRESS')).toBe('KEY-PRESS OK DEVICEID="dev1"')

		// ...and the second, holding only a drawable surface, cannot.
		second.lines.length = 0
		second.send('KEY-PRESS DEVICEID="dev1" KEY=0 PRESSED=1')
		expect(await second.waitFor('KEY-PRESS')).toContain('Device not found')
	})

	it('registers an advanced surface from a layout manifest', async () => {
		const { url, server } = await startServer()
		const client = await connect(url)
		const manifest = Buffer.from(
			JSON.stringify({
				stylePresets: { default: { colors: 'hex' }, enc: { colors: 'rgb' } },
				controls: { '0/0': { row: 0, column: 0 }, 'enc/0': { row: 1, column: 3, stylePreset: 'enc' } },
			})
		).toString('base64')
		client.send(`ADD-DEVICE DEVICEID=dev1 PRODUCT_NAME=x LAYOUT_MANIFEST=${manifest}`)
		await client.waitFor('ADD-DEVICE OK')

		const device = server.devices.get('dev1')!
		expect(device.surface.fromManifest).toBe(true)
		expect(device.surface.gridSize).toEqual({ rows: 2, columns: 4 })
		expect(device.surface.controls.get('enc/0')!.style.colors).toBe('rgb')
	})

	it('negotiates the bitmap format, falling back to rgb for anything unadvertised', async () => {
		const { url, server } = await startServer()
		const client = await connect(url)
		client.send(`${ADD} BITMAP_FORMAT=webp`)
		await client.waitFor('ADD-DEVICE OK')
		expect(server.devices.get('dev1')!.bitmapFormat).toBe('webp')

		client.send('ADD-DEVICE DEVICEID=dev2 PRODUCT_NAME=x BITMAP_FORMAT=jpeg')
		await client.waitFor('ADD-DEVICE OK DEVICEID="dev2"')
		expect(server.devices.get('dev2')!.bitmapFormat).toBe('rgb')
	})

	it('rejects an oversized bitmap rather than silently clamping it', async () => {
		const { url } = await startServer()
		const client = await connect(url)
		client.send(`${ADD} BITMAPS=4096`)
		expect(await client.waitFor('ADD-DEVICE')).toContain('Bitmap too large')
	})

	it('caps devices per connection', async () => {
		const { url } = await startServer()
		const client = await connect(url)
		for (let i = 0; i < 4; i++) client.send(`ADD-DEVICE DEVICEID=dev${i} PRODUCT_NAME=x`)
		await client.waitForCount('ADD-DEVICE OK', 4)
		client.send('ADD-DEVICE DEVICEID=dev9 PRODUCT_NAME=x')
		expect(await client.waitFor(/ADD-DEVICE ERROR DEVICEID="dev9"/)).toContain('Too many devices')
	})

	it('releases devices when the connection closes, freeing the id for another client', async () => {
		const { url, server } = await startServer()
		const first = await connect(url)
		first.send(ADD)
		await first.waitFor('ADD-DEVICE OK')
		expect(server.devices.size).toBe(1)

		first.socket.close()
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(server.devices.size).toBe(0)

		const second = await connect(url)
		second.send(ADD)
		expect(await second.waitFor('ADD-DEVICE')).toBe('ADD-DEVICE OK DEVICEID="dev1"')
	})
})

describe('input commands', () => {
	async function withDevice(extra = '') {
		const events: { presses: [string, boolean][]; rotates: [string, number][] } = { presses: [], rotates: [] }
		const { url, server } = await startServer(
			{},
			{
				events: {
					onKeyPress: (_s, _d, controlId, pressed) => events.presses.push([controlId, pressed]),
					onKeyRotate: (_s, _d, controlId, delta) => events.rotates.push([controlId, delta]),
				},
			}
		)
		const client = await connect(url)
		client.send(`${ADD} ${extra}`)
		await client.waitFor('ADD-DEVICE OK')
		client.lines.length = 0
		return { client, server, events }
	}

	it('accepts a flat key index and resolves it to a control', async () => {
		const { client, events } = await withDevice()
		client.send('KEY-PRESS DEVICEID=dev1 KEY=9 PRESSED=1')
		expect(await client.waitFor('KEY-PRESS')).toBe('KEY-PRESS OK DEVICEID="dev1"')
		expect(events.presses).toEqual([['1/1', true]])
	})

	it('accepts row/column notation for the same control', async () => {
		const { client, events } = await withDevice()
		client.send('KEY-PRESS DEVICEID=dev1 KEY=1/1 PRESSED=true')
		await client.waitFor('KEY-PRESS OK')
		expect(events.presses).toEqual([['1/1', true]])
	})

	it('treats PRESSED=0 as a release, not as a missing parameter', async () => {
		const { client, events } = await withDevice()
		client.send('KEY-PRESS DEVICEID=dev1 KEY=0 PRESSED=0')
		await client.waitFor('KEY-PRESS OK')
		expect(events.presses).toEqual([['0/0', false]])
	})

	it.each([
		[
			'KEY-PRESS',
			'KEY-PRESS DEVICEID=nope KEY=0 PRESSED=1',
			'KEY-PRESS ERROR DEVICEID="nope" MESSAGE="Device not found"',
		],
		['KEY-PRESS', 'KEY-PRESS KEY=0 PRESSED=1', 'KEY-PRESS ERROR MESSAGE="Missing DEVICEID"'],
		['KEY-PRESS', 'KEY-PRESS DEVICEID=dev1 PRESSED=1', 'KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Missing KEY"'],
		[
			'KEY-PRESS',
			'KEY-PRESS DEVICEID=dev1 KEY= PRESSED=1',
			'KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Missing KEY"',
		],
		[
			'KEY-PRESS',
			'KEY-PRESS DEVICEID=dev1 KEY=99 PRESSED=1',
			'KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Invalid KEY"',
		],
		['KEY-PRESS', 'KEY-PRESS DEVICEID=dev1 KEY=0', 'KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Missing PRESSED"'],
		[
			'KEY-ROTATE',
			'KEY-ROTATE DEVICEID=dev1 KEY=0',
			'KEY-ROTATE ERROR DEVICEID="dev1" MESSAGE="Missing DIRECTION"',
		],
	])('%s error: %s', async (prefix, send, expected) => {
		const { client } = await withDevice()
		client.send(send)
		expect(await client.waitFor(prefix)).toBe(expected)
	})

	it('carries the rotation magnitude at 1.14', async () => {
		const { client, events } = await withDevice()
		client.send('KEY-ROTATE DEVICEID=dev1 KEY=0 DIRECTION=5')
		client.send('KEY-ROTATE DEVICEID=dev1 KEY=0 DIRECTION=-3')
		client.send('KEY-ROTATE DEVICEID=dev1 KEY=0 DIRECTION=0')
		await client.waitForCount('KEY-ROTATE OK', 3)
		expect(events.rotates).toEqual([
			['0/0', 5],
			['0/0', -3],
			['0/0', -1],
		])
	})

	it('requires CONTROLID on an advanced surface and rejects an unknown one', async () => {
		const manifest = Buffer.from(
			JSON.stringify({ stylePresets: { default: {} }, controls: { 'a/1': { row: 0, column: 0 } } })
		).toString('base64')
		const { client } = await withDevice(`LAYOUT_MANIFEST=${manifest}`)

		client.send('KEY-PRESS DEVICEID=dev1 KEY=0 PRESSED=1')
		expect(await client.waitFor('KEY-PRESS')).toBe('KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Missing CONTROLID"')
		client.lines.length = 0

		client.send('KEY-PRESS DEVICEID=dev1 CONTROLID=nope PRESSED=1')
		expect(await client.waitFor('KEY-PRESS')).toBe('KEY-PRESS ERROR DEVICEID="dev1" MESSAGE="Unknown CONTROLID"')
	})

	it('validates a pincode digit', async () => {
		const { client } = await withDevice()
		client.send('PINCODE-KEY DEVICEID=dev1 KEY=7')
		expect(await client.waitFor('PINCODE-KEY')).toBe('PINCODE-KEY OK DEVICEID="dev1"')
		client.lines.length = 0
		client.send('PINCODE-KEY DEVICEID=dev1 KEY=10')
		expect(await client.waitFor('PINCODE-KEY')).toBe('PINCODE-KEY ERROR DEVICEID="dev1" MESSAGE="Invalid KEY"')
	})

	it('echoes the variable name on SET-VARIABLE-VALUE and decodes the payload', async () => {
		let received: [string, unknown] | undefined
		const { url } = await startServer({}, { events: { onVariableValue: (_s, _d, k, v) => (received = [k, v]) } })
		const client = await connect(url)
		client.send(ADD)
		await client.waitFor('ADD-DEVICE OK')

		client.send('SET-VARIABLE-VALUE DEVICEID=dev1 VARIABLE="my-var" VALUE="aGVsbG8gd29ybGQ="')
		expect(await client.waitFor('SET-VARIABLE-VALUE')).toBe(
			'SET-VARIABLE-VALUE OK DEVICEID="dev1" VARIABLE="my-var"'
		)
		expect(received).toEqual(['my-var', 'hello world'])
	})

	it('stores a firmware update url as inert text and never fetches it', async () => {
		let reported: string | null | undefined
		const { url, server } = await startServer(
			{},
			{ events: { onFirmwareUpdateInfo: (_s, _d, u) => (reported = u) } }
		)
		const client = await connect(url)
		client.send(ADD)
		await client.waitFor('ADD-DEVICE OK')

		client.send('FIRMWARE-UPDATE-INFO DEVICEID=dev1 UPDATE_URL="http://127.0.0.1:1/should-never-be-fetched"')
		expect(await client.waitFor('FIRMWARE-UPDATE-INFO')).toBe('FIRMWARE-UPDATE-INFO OK DEVICEID="dev1"')
		expect(reported).toBe('http://127.0.0.1:1/should-never-be-fetched')
		expect(server.devices.get('dev1')!.firmwareUpdateUrl).toBe('http://127.0.0.1:1/should-never-be-fetched')

		client.lines.length = 0
		client.send('FIRMWARE-UPDATE-INFO DEVICEID=dev1 UPDATE_URL=""')
		await client.waitFor('FIRMWARE-UPDATE-INFO OK')
		expect(server.devices.get('dev1')!.firmwareUpdateUrl).toBeNull()
	})
})

describe('subscriptions', () => {
	it('subscribes, pushes initial state, and unsubscribes', async () => {
		const { url } = await startServer()
		const client = await connect(url)

		client.send('ADD-SUB SUBID=my/sub LOCATION=1/2/3 COLORS=hex')
		expect(await client.waitFor('ADD-SUB')).toBe('ADD-SUB OK SUBID="my/sub"')
		expect(await client.waitFor('SUB-STATE')).toContain('SUBID="my/sub"')

		client.send('REMOVE-SUB SUBID=my/sub')
		expect(await client.waitFor('REMOVE-SUB')).toBe('REMOVE-SUB OK SUBID="my/sub"')
	})

	it.each([
		['ADD-SUB LOCATION=1/2/3', 'ADD-SUB ERROR MESSAGE="Missing SUBID"'],
		['ADD-SUB SUBID="bad id" LOCATION=1/2/3', 'ADD-SUB ERROR MESSAGE="Invalid SUBID"'],
		['ADD-SUB SUBID=a', 'ADD-SUB ERROR MESSAGE="Missing LOCATION"'],
		['ADD-SUB SUBID=a LOCATION=nope', 'ADD-SUB ERROR MESSAGE="Invalid LOCATION"'],
		['REMOVE-SUB SUBID=nope', 'REMOVE-SUB ERROR MESSAGE="Unknown SUBID"'],
		['SUB-PRESS SUBID=nope PRESSED=1', 'SUB-PRESS ERROR MESSAGE="Unknown SUBID"'],
	])('rejects %s', async (send, expected) => {
		const { url } = await startServer()
		const client = await connect(url)
		client.send(send)
		expect(await client.waitFor(send.split(' ')[0]!)).toBe(expected)
	})

	it('rejects a duplicate SUBID', async () => {
		const { url } = await startServer()
		const client = await connect(url)
		client.send('ADD-SUB SUBID=a LOCATION=1/1/1')
		await client.waitFor('ADD-SUB OK')
		client.lines.length = 0
		client.send('ADD-SUB SUBID=a LOCATION=1/1/1')
		expect(await client.waitFor('ADD-SUB')).toBe('ADD-SUB ERROR MESSAGE="SUBID already in use"')
	})

	it('reports Subscriptions not enabled when the operator has turned them off', async () => {
		const { url } = await startServer({}, { subscriptionsEnabled: false })
		const client = await connect(url)
		expect(client.received.find((l) => l.startsWith('CAPS'))).toContain('SUBSCRIPTIONS=0')

		client.send('ADD-SUB SUBID=a LOCATION=1/1/1')
		expect(await client.waitFor('ADD-SUB')).toBe('ADD-SUB ERROR MESSAGE="Subscriptions not enabled"')
	})
})

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')

describe('DEVICE-APPEARANCE (1.15)', () => {
	const face = (controls: Record<string, unknown>) =>
		b64({ size: { width: 100, height: 50 }, bodyColor: '#222222', controls })
	const MANIFEST = b64({
		stylePresets: { default: { bitmap: { w: 72, h: 72 } } },
		controls: { a: { row: 0, column: 0 }, b: { row: 0, column: 1 } },
	})

	async function withManifestDevice(query = '') {
		const { url, server } = await startServer()
		const client = await connect(url, query)
		client.send(`${ADD} LAYOUT_MANIFEST="${MANIFEST}"`)
		await client.waitFor('ADD-DEVICE OK')
		client.lines.length = 0
		return { client, server }
	}

	it('stores an appearance that places every control', async () => {
		const { client, server } = await withManifestDevice()
		const controls = {
			a: { x: 0, y: 0, width: 40, height: 40 },
			b: { x: 50, y: 0, width: 40, height: 40, kind: 'encoder' },
		}
		client.send(`DEVICE-APPEARANCE DEVICEID=dev1 APPEARANCE="${face(controls)}"`)
		expect(await client.waitFor('DEVICE-APPEARANCE')).toBe('DEVICE-APPEARANCE OK DEVICEID="dev1"')
		expect(server.devices.get('dev1')?.appearance?.controls['b']?.kind).toBe('encoder')
	})

	it('refuses one that leaves a control out, naming it', async () => {
		const { client, server } = await withManifestDevice()
		client.send(
			`DEVICE-APPEARANCE DEVICEID=dev1 APPEARANCE="${face({ a: { x: 0, y: 0, width: 40, height: 40 } })}"`
		)
		expect(await client.waitFor('DEVICE-APPEARANCE')).toBe(
			'DEVICE-APPEARANCE ERROR DEVICEID="dev1" MESSAGE="Invalid APPEARANCE: it is missing controls: b"'
		)
		expect(server.devices.get('dev1')?.appearance).toBeNull()
	})

	it('reports a missing, undecodable or invalid appearance on one line', async () => {
		const { client } = await withManifestDevice()
		client.send('DEVICE-APPEARANCE DEVICEID=dev1')
		expect(await client.waitFor('DEVICE-APPEARANCE')).toBe(
			'DEVICE-APPEARANCE ERROR DEVICEID="dev1" MESSAGE="Missing APPEARANCE"'
		)
		client.lines.length = 0
		client.send('DEVICE-APPEARANCE DEVICEID=dev1 APPEARANCE="!!!"')
		expect(await client.waitFor('DEVICE-APPEARANCE')).toBe(
			'DEVICE-APPEARANCE ERROR DEVICEID="dev1" MESSAGE="Invalid APPEARANCE: it is not base64 encoded JSON"'
		)
		client.lines.length = 0
		client.send(`DEVICE-APPEARANCE DEVICEID=dev1 APPEARANCE="${b64({ size: {} })}"`)
		expect(await client.waitFor('DEVICE-APPEARANCE')).toMatch(
			/^DEVICE-APPEARANCE ERROR DEVICEID="dev1" MESSAGE="Invalid APPEARANCE: [^\n]+"$/
		)
	})

	it('does not exist before 1.15', async () => {
		const { client } = await withManifestDevice('?api=1.14.0')
		client.send(`DEVICE-APPEARANCE DEVICEID=dev1 APPEARANCE="${face({})}"`)
		expect(await client.waitFor('ERROR')).toBe('ERROR MESSAGE="Unknown command: DEVICE-APPEARANCE"')
	})
})

describe('variable encoding (1.16)', () => {
	async function withVariables(query = '', extra = '') {
		let received: unknown
		const { url } = await startServer({}, { events: { onVariableValue: (_s, _d, _k, v) => (received = v) } })
		const client = await connect(url, query)
		client.send(`${ADD} ${extra}`)
		await client.waitFor('ADD-DEVICE OK')
		client.lines.length = 0
		return { client, received: () => received }
	}

	it('decodes ENCODING=json with its type intact', async () => {
		const { client, received } = await withVariables()
		client.send(`SET-VARIABLE-VALUE DEVICEID=dev1 VARIABLE=v VALUE="${b64({ n: 1 })}" ENCODING=json`)
		await client.waitFor('SET-VARIABLE-VALUE OK')
		expect(received()).toEqual({ n: 1 })
	})

	it('rejects an unknown ENCODING and a VALUE that is not JSON', async () => {
		const { client } = await withVariables()
		client.send('SET-VARIABLE-VALUE DEVICEID=dev1 VARIABLE=v VALUE="aGk=" ENCODING=xml')
		expect(await client.waitFor('SET-VARIABLE-VALUE')).toBe(
			'SET-VARIABLE-VALUE ERROR DEVICEID="dev1" MESSAGE="Invalid ENCODING"'
		)
		client.lines.length = 0
		client.send('SET-VARIABLE-VALUE DEVICEID=dev1 VARIABLE=v VALUE="aGk=" ENCODING=json')
		expect(await client.waitFor('SET-VARIABLE-VALUE')).toBe(
			'SET-VARIABLE-VALUE ERROR DEVICEID="dev1" MESSAGE="Invalid VALUE"'
		)
	})

	it('ignores ENCODING before 1.16, taking the value as text', async () => {
		const { client, received } = await withVariables('?api=1.15.0')
		client.send('SET-VARIABLE-VALUE DEVICEID=dev1 VARIABLE=v VALUE="aGk=" ENCODING=xml')
		await client.waitFor('SET-VARIABLE-VALUE OK')
		expect(received()).toBe('hi')
	})

	it('records VARIABLE_ENCODING from ADD-DEVICE, defaulting to string', async () => {
		const { url, server } = await startServer()
		const client = await connect(url)
		client.send(`${ADD} VARIABLE_ENCODING=json`)
		client.send('ADD-DEVICE DEVICEID=dev2 PRODUCT_NAME=x VARIABLE_ENCODING=yaml')
		await client.waitForCount(/^ADD-DEVICE OK/, 2)
		expect(server.devices.get('dev1')?.variableEncoding).toBe('json')
		expect(server.devices.get('dev2')?.variableEncoding).toBe('string')
	})
})

describe('BITMAP-CACHE and BITMAP-COST (1.16)', () => {
	async function cached(query = '') {
		const { url } = await startServer()
		const client = await connect(url, query)
		return client
	}

	it('opts in, resizes and purges', async () => {
		const client = await cached()
		client.send('BITMAP-CACHE BYTES=1000000')
		expect(await client.waitFor('BITMAP-CACHE')).toBe('BITMAP-CACHE OK BYTES=1000000')
		client.lines.length = 0
		client.send('BITMAP-CACHE BYTES=500')
		expect(await client.waitFor('BITMAP-CACHE')).toBe('BITMAP-CACHE OK BYTES=500')
		client.lines.length = 0
		// As Companion: a purge with a cache in place tells the client to drop everything, held or not.
		client.send('BITMAP-CACHE BYTES=0')
		await client.waitFor('BITMAP-CACHE')
		expect(client.received).toEqual(['BITMAP-EVICT ALL=1', 'BITMAP-CACHE OK BYTES=0'])
	})

	it.each(['', 'BYTES=', 'BYTES=-1', 'BYTES=1.5', 'BYTES=0x10', 'BYTES=" 1"'])('rejects %j', async (bytes) => {
		const client = await cached()
		client.send(`BITMAP-CACHE ${bytes}`)
		expect(await client.waitFor('BITMAP-CACHE')).toBe('BITMAP-CACHE ERROR MESSAGE="Invalid BYTES"')
	})

	it('answers BITMAP-COST only with errors', async () => {
		const client = await cached()
		client.send('BITMAP-COST BYTES=10')
		expect(await client.waitFor('BITMAP-COST')).toBe('BITMAP-COST ERROR MESSAGE="Missing BITMAP_ID"')
		client.lines.length = 0
		client.send('BITMAP-COST BITMAP_ID=abc BYTES=x')
		expect(await client.waitFor('BITMAP-COST')).toBe('BITMAP-COST ERROR MESSAGE="Invalid BYTES"')
		client.lines.length = 0
		client.send('BITMAP-COST BITMAP_ID=abc BYTES=10')
		await settle()
		expect(client.received).toEqual([])
	})

	it('does not exist before 1.16', async () => {
		const client = await cached('?api=1.15.0')
		client.send('BITMAP-CACHE BYTES=100')
		expect(await client.waitFor('ERROR')).toBe('ERROR MESSAGE="Unknown command: BITMAP-CACHE"')
	})
})

describe('CONTROL-EVENT (1.17)', () => {
	async function withEvents(extra: string, query = '') {
		const { url, server } = await startServer()
		const client = await connect(url, query)
		client.send(`${ADD} ${extra}`)
		await client.waitFor('ADD-DEVICE OK')
		client.lines.length = 0
		return { client, server }
	}

	it('sends press after the KEY-PRESS OK, and nothing for the release', async () => {
		const { client } = await withEvents('CONTROL_EVENTS=press')
		client.send('KEY-PRESS DEVICEID=dev1 KEY=9 PRESSED=1')
		client.send('KEY-PRESS DEVICEID=dev1 KEY=9 PRESSED=0')
		await client.waitForCount('KEY-PRESS OK', 2)
		await settle()
		expect(client.received).toEqual([
			'KEY-PRESS OK DEVICEID="dev1"',
			'CONTROL-EVENT DEVICEID="dev1" KEY=9 EVENT="press"',
			'KEY-PRESS OK DEVICEID="dev1"',
		])
	})

	it('sends hold once a key stays down, by CONTROLID on a manifest surface', async () => {
		const manifest = b64({ stylePresets: { default: {} }, controls: { knob: { row: 0, column: 0 } } })
		const { client } = await withEvents(`LAYOUT_MANIFEST="${manifest}" CONTROL_EVENTS="hold,sparkle"`)
		client.send('KEY-PRESS DEVICEID=dev1 CONTROLID=knob PRESSED=1')
		expect(await client.waitFor('CONTROL-EVENT', 2000)).toBe(
			'CONTROL-EVENT DEVICEID="dev1" CONTROLID="knob" EVENT="hold"'
		)
		// Only hold was asked for; the unknown event is dropped rather than refused.
		expect(client.received.filter((l) => l.startsWith('CONTROL-EVENT'))).toHaveLength(1)
	})

	it('cancels the hold when the key is released first', async () => {
		const { client } = await withEvents('CONTROL_EVENTS=hold')
		client.send('KEY-PRESS DEVICEID=dev1 KEY=0 PRESSED=1')
		client.send('KEY-PRESS DEVICEID=dev1 KEY=0 PRESSED=0')
		await client.waitForCount('KEY-PRESS OK', 2)
		await new Promise((resolve) => setTimeout(resolve, 700))
		expect(client.received.some((l) => l.startsWith('CONTROL-EVENT'))).toBe(false)
	})

	it('sends nothing to a client that did not ask, or before 1.17', async () => {
		for (const [extra, query] of [
			['', ''],
			['CONTROL_EVENTS=press', '?api=1.16.0'],
		] as const) {
			const { client, server } = await withEvents(extra, query)
			client.send('KEY-PRESS DEVICEID=dev1 KEY=0 PRESSED=1')
			await client.waitFor('KEY-PRESS OK')
			await settle()
			expect(client.received.some((l) => l.startsWith('CONTROL-EVENT'))).toBe(false)
			expect(server.devices.get('dev1')?.controlEvents).toEqual([])
		}
	})
})
