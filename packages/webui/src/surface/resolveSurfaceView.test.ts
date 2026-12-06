/**
 * Mirrors the parts of Companion's shared-lib/lib/__tests__/SurfaceLayout.test.ts and SurfaceLayoutEstimate.test.ts
 * that still apply once placement, rotation and render sizes are gone, so a re-sync that breaks the port shows here.
 */
import { describe, expect, test } from 'vitest'
import { layoutLeds } from './ledLayout.js'
import {
	controlKind,
	resolveSurfaceView,
	type ResolvedSurfaceControl,
	type ResolvedSurfaceView,
	type SurfaceAppearance,
	type SurfaceControlStyle,
	type SurfaceLayout,
} from './resolveSurfaceView.js'
import { placeSurfaceControls, surfaceUnitScale } from './surfaceGeometry.js'

const key = (w: number, h = w): SurfaceControlStyle => ({ bitmap: { w, h }, colors: null, leds: null })
const plain: SurfaceControlStyle = { bitmap: null, colors: null, leds: null }

/** A layout from `[id, row, column, style]` entries, as the web UI builds one from its tiles */
function layoutOf(...controls: [string, number, number, SurfaceControlStyle][]): SurfaceLayout {
	return {
		controls: Object.fromEntries(controls.map(([id, row, column, style]) => [id, { row, column, style }])),
	}
}

function controlAt(view: ResolvedSurfaceView, id: string): ResolvedSurfaceControl {
	const control = view.controls.find((control) => control.id === id)
	if (!control) throw new Error(`no control ${id}`)
	return control
}

/** A plain 2x2 of square buttons */
const squareLayout = layoutOf(
	['0/0', 0, 0, key(72)],
	['0/1', 0, 1, key(72)],
	['1/0', 1, 0, key(72)],
	['1/1', 1, 1, key(72)]
)

/** Shaped like a Stream Deck +: 8 square keys over 4 segments of a 2:1 touch strip */
const plusLayout = layoutOf(
	...[0, 1, 2, 3].flatMap((column): [string, number, number, SurfaceControlStyle][] => [
		[`0/${column}`, 0, column, key(120)],
		[`1/${column}`, 1, column, key(120)],
		[`2/${column}`, 2, column, key(200, 100)],
	])
)

describe('control feedback', () => {
	test('says what each control shows: a bitmap over colours, colours, or nothing', () => {
		const view = resolveSurfaceView(
			layoutOf(
				['rgb', 0, 0, { bitmap: null, colors: 'hex', leds: null }],
				['lcd', 0, 1, key(96)],
				['lit', 0, 2, { bitmap: { w: 96, h: 96 }, colors: 'hex', leds: null }],
				['empty', 0, 3, plain]
			),
			null
		)!

		expect(controlAt(view, 'rgb').feedback).toBe('color')
		expect(controlAt(view, 'lcd').feedback).toBe('bitmap')
		expect(controlAt(view, 'lit').feedback).toBe('bitmap')
		expect(controlAt(view, 'empty').feedback).toBe('none')
	})
})

describe('resolveSurfaceView, estimated', () => {
	test('returns null for a layout which describes no controls', () => {
		expect(resolveSurfaceView({ controls: {} }, null)).toBeNull()
	})

	test('lays the controls out at the size the surface draws them, with a gap between', () => {
		const view = resolveSurfaceView(squareLayout, null)!

		expect(controlAt(view, '0/0').bounds).toEqual({ x: 0, y: 0, width: 72, height: 72 })
		const gap = controlAt(view, '0/1').bounds.x - 72
		expect(gap).toBeGreaterThan(0)
		expect(view.extent).toEqual({ width: 72 * 2 + gap, height: 72 * 2 + gap })
		expect(view.body).toBeNull()
		expect(view.controls.every((control) => control.kind === 'button')).toBe(true)
	})

	test('draws a Stream Deck + strip at its own shape, with the keys centred over it', () => {
		const view = resolveSurfaceView(plusLayout, null)!

		expect(controlAt(view, '2/0').bounds).toMatchObject({ width: 200, height: 100 })
		expect(controlAt(view, '0/0').bounds.height).toBe(120)
		expect(controlAt(view, '0/0').bounds.x).toBeCloseTo(controlAt(view, '2/0').bounds.x + (200 - 120) / 2)
	})

	test('lets a wide display spill into the empty cell beside it, keeping the keys above evenly spaced', () => {
		// Shaped like a Stream Deck Neo: 4x2 keys, then a touch button, an info bar across two columns, a touch button
		const touch: SurfaceControlStyle = { bitmap: null, colors: 'hex', leds: null }
		const view = resolveSurfaceView(
			layoutOf(
				...[0, 1].flatMap((row) =>
					[0, 1, 2, 3].map((column): [string, number, number, SurfaceControlStyle] => [
						`${row}/${column}`,
						row,
						column,
						key(96),
					])
				),
				['2/0', 2, 0, touch],
				['2/1', 2, 1, key(248, 58)],
				['2/3', 2, 3, touch]
			),
			null
		)!

		const xs = [0, 1, 2, 3].map((column) => controlAt(view, `0/${column}`).bounds.x)
		const steps = xs.slice(1).map((x, i) => x - xs[i]!)
		expect(steps[1]).toBeCloseTo(steps[0]!)
		expect(steps[2]).toBeCloseTo(steps[0]!)

		const bar = controlAt(view, '2/1').bounds
		const left = controlAt(view, '0/1').bounds
		const right = controlAt(view, '0/2').bounds
		expect(bar.x + bar.width / 2).toBeCloseTo((left.x + right.x + right.width) / 2)

		// The touch button fills its cell: as wide as the keys above, as tall as the bar beside it
		expect(controlAt(view, '2/0').bounds).toMatchObject({ width: 96, height: 58 })
	})

	test('keeps a knob with a ring of leds round', () => {
		const view = resolveSurfaceView(
			layoutOf(
				['0/0', 0, 0, key(200, 100)],
				['1/0', 1, 0, { bitmap: null, colors: null, leds: { segments: 24, mode: 'full-ring' } }]
			),
			null
		)!

		const knob = controlAt(view, '1/0')
		expect(knob.bounds.width).toBe(knob.bounds.height)
		expect(knob.leds).toEqual({ segments: 24, mode: 'full-ring' })
	})

	test('draws every control a nominal key on a surface with no displays to go on', () => {
		const view = resolveSurfaceView(layoutOf(['a', 0, 0, plain], ['b', 0, 1, plain]), null)!

		expect(view.controls.map((control) => [control.bounds.width, control.bounds.height])).toEqual([
			[72, 72],
			[72, 72],
		])
	})
})

describe('resolveSurfaceView with a described appearance', () => {
	const squareAppearance: SurfaceAppearance = {
		size: { width: 400, height: 400 },
		bodyColor: '#101010',
		controls: {
			'0/0': { x: 10, y: 10, width: 80, height: 80, shape: { shape: 'ellipse' } },
			'0/1': { x: 110, y: 10, width: 80, height: 80 },
			'1/0': { x: 10, y: 110, width: 80, height: 80, shape: { shape: 'rect' } },
			'1/1': { x: 110, y: 110, width: 80, height: 80, shape: { shape: 'rect', cornerRadius: 20 } },
		},
	}

	test('draws each control exactly where the face puts it, on its body', () => {
		const view = resolveSurfaceView(squareLayout, squareAppearance)!

		expect(controlAt(view, '1/1').bounds).toEqual({ x: 110, y: 110, width: 80, height: 80 })
		expect(view.extent).toEqual({ width: 400, height: 400 })
		expect(view.body).toEqual({ color: '#101010', image: null })
		expect(resolveSurfaceView(squareLayout, { ...squareAppearance, bodyImage: 'data:x' })!.body).toEqual({
			color: '#101010',
			image: 'data:x',
		})
	})

	test('takes the shape from the face, and only rounds a rect given a radius', () => {
		const view = resolveSurfaceView(squareLayout, squareAppearance)!

		expect(controlAt(view, '0/0').shape).toEqual({ type: 'circle' })
		expect(controlAt(view, '0/1').shape).toEqual({ type: 'rect', cornerRadiusRatio: 0 })
		expect(controlAt(view, '1/0').shape).toEqual({ type: 'rect', cornerRadiusRatio: 0 })
		expect(controlAt(view, '1/1').shape).toEqual({ type: 'rect', cornerRadiusRatio: 0.25 })
	})

	test('draws a knob, jog or shuttle as a circle, whatever shape the face gives it', () => {
		const squareRect = { shape: 'rect' as const, cornerRadius: 20 }
		const view = resolveSurfaceView(squareLayout, {
			...squareAppearance,
			controls: {
				'0/0': { x: 10, y: 10, width: 80, height: 80, kind: 'encoder' },
				'0/1': { x: 110, y: 10, width: 80, height: 80, kind: 'jog', shape: squareRect },
				'1/0': { x: 10, y: 110, width: 80, height: 80, kind: 'shuttle', shape: squareRect },
				'1/1': { x: 110, y: 110, width: 80, height: 80, kind: 'lcd-segment', shape: squareRect },
			},
		})!

		expect(controlAt(view, '0/0')).toMatchObject({ kind: 'encoder', shape: { type: 'circle' } })
		expect(controlAt(view, '0/1')).toMatchObject({ kind: 'jog', shape: { type: 'circle' } })
		expect(controlAt(view, '1/0')).toMatchObject({ kind: 'shuttle', shape: { type: 'circle' } })
		expect(controlAt(view, '1/1')).toMatchObject({ kind: 'lcd-segment', shape: { type: 'rect' } })
	})

	test('stacks the controls as the face lists them, so a later one is drawn on top', () => {
		const { '0/0': first, ...rest } = squareAppearance.controls
		const view = resolveSurfaceView(squareLayout, { ...squareAppearance, controls: { ...rest, '0/0': first! } })!

		expect(view.controls.map((control) => control.id)).toEqual(['0/1', '1/0', '1/1', '0/0'])
	})

	test('falls back to the estimate when the face does not cover every control', () => {
		const view = resolveSurfaceView(squareLayout, {
			...squareAppearance,
			controls: { '0/0': squareAppearance.controls['0/0']! },
		})!

		expect(view.body).toBeNull()
	})
})

describe('controlKind', () => {
	test('draws anything it does not know as a button, a kind newer than this included', () => {
		expect(controlKind('jog')).toBe('jog')
		expect(controlKind(undefined)).toBe('button')
		expect(controlKind('trackball')).toBe('button')
	})
})

describe('surfaceUnitScale', () => {
	test('draws the smallest bitmap control 72px across at 100%', () => {
		const view = resolveSurfaceView(plusLayout, null)!
		const scale = surfaceUnitScale(view, 1)

		expect(controlAt(view, '0/0').bounds.width * scale).toBeCloseTo(72)
		expect(surfaceUnitScale(view, 0.5)).toBeCloseTo(scale / 2)
	})
})

describe('placeSurfaceControls', () => {
	test('grows a thin control’s hit area, but never past its neighbour or the face', () => {
		const view = resolveSurfaceView(
			{
				controls: {
					strip: { row: 0, column: 0, style: key(200, 10) },
					below: { row: 1, column: 0, style: key(200, 10) },
				},
			},
			null
		)!
		const [strip, below] = placeSurfaceControls(view, 1)

		expect(strip!.hit.height).toBeGreaterThan(strip!.box.height)
		expect(strip!.hit.top).toBeGreaterThanOrEqual(0)
		expect(strip!.hit.top + strip!.hit.height).toBeLessThanOrEqual(below!.hit.top)
	})
})

describe('layoutLeds', () => {
	test('puts a ring outside the control, starting at six o’clock, with black leds off', () => {
		const layout = layoutLeds({ segments: 4, mode: 'full-ring' }, ['#ff0000', '#000000', '#00ff00', '#0000ff'])
		if (layout.type !== 'ring') throw new Error('not a ring')

		expect(layout.radius - layout.width / 2).toBeGreaterThan(50)
		expect(layout.segments.map((segment) => segment.color)).toEqual(['#ff0000', null, '#00ff00', '#0000ff'])
		const [, x, y] = layout.segments[0]!.path.split(' ')
		expect(Number(x)).toBeGreaterThan(50)
		expect(Number(y)).toBeGreaterThan(50)
	})

	test('runs a strip across the bottom, unlit when no colours were sent', () => {
		const layout = layoutLeds({ segments: 5, mode: 'simple' }, null)
		if (layout.type !== 'strip') throw new Error('not a strip')

		expect(layout.segments).toHaveLength(5)
		expect(layout.segments.every((segment) => segment.color === null && segment.y > 80)).toBe(true)
	})
})
