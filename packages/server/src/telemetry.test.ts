import { afterEach, describe, expect, it } from 'vitest'
import { ButtonRenderer } from './render/renderer.js'
import { DEFAULT_BUTTON_STYLE } from './render/buttonStyle.js'
import { SessionManager } from './sessions.js'
import { commandLabel, telemetry, type Telemetry } from './telemetry.js'

const original: Telemetry = { ...telemetry }
afterEach(() => Object.assign(telemetry, original))

describe('commandLabel', () => {
	it('keeps known commands, whatever their case', () => {
		expect(commandLabel('KEY-PRESS DEVICEID=x KEY=0')).toBe('KEY-PRESS')
		expect(commandLabel('ping 123')).toBe('PING')
		expect(commandLabel('ADD-DEVICE OK DEVICEID="x" ')).toBe('ADD-DEVICE')
	})

	it('folds anything else into one label, so clients cannot mint new series', () => {
		// Every distinct label value is a series Prometheus keeps forever.
		const labels = new Set(Array.from({ length: 1000 }, (_, i) => commandLabel(`RANDOM-${i} X=1`)))
		expect([...labels]).toEqual(['OTHER'])
		expect(commandLabel('')).toBe('OTHER')
	})
})

describe('telemetry hooks', () => {
	it('reports each claim outcome, and which limit refused one', () => {
		const claims: string[] = []
		const limits: string[] = []
		telemetry.claim = (result) => claims.push(result)
		telemetry.limitHit = (limit) => limits.push(limit)

		const manager = new SessionManager({ graceMs: 1000, maxLifetimeMs: 10_000, claimAttemptsPerMinute: 1 })
		const session = manager.create()
		manager.claim(session.claimCode, 'browser', '203.0.113.1')
		manager.claim('ZZZZZZ', 'browser', '203.0.113.1')

		expect(claims).toEqual(['success', 'rate-limited'])
		expect(limits).toEqual(['claim-per-ip'])
	})

	it('times renders that miss the cache, and only those', () => {
		const renders: string[] = []
		telemetry.render = (format, seconds) => {
			expect(seconds).toBeGreaterThanOrEqual(0)
			renders.push(format)
		}
		const renderer = new ButtonRenderer()
		const options = { width: 16, height: 16, format: 'png' } as const
		renderer.render({ ...DEFAULT_BUTTON_STYLE, text: 'A' }, options)
		renderer.render({ ...DEFAULT_BUTTON_STYLE, text: 'A' }, options)
		expect(renders).toEqual(['png'])
	})
})
