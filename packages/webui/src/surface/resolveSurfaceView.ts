/**
 * Resolving a surface's layout, and the appearance it may have described, into a face to draw.
 *
 * Ported from Companion's shared-lib/lib/SurfaceLayout.ts (`resolveSurfaceView` and the helpers it uses). Kept close
 * to the original so it can be re-synced. What differs, and why:
 * - The layout is built from the mock's control tiles, each of which already carries its own resolved style, so
 *   there are no named style presets and no `resolveControlStylePreset`.
 * - There is no grid placement: the mirror shows one surface on its own, so it is never offset or rotated, and a
 *   described appearance is always used when it covers every control.
 * - Preview render sizes, aspect ratios and grid bounds are left out, as only the editor uses them.
 */
import { estimateFace } from './estimateFace.js'

/** The leds a control has around or along it, as the client declared them in its layout. */
export interface SurfaceLedsConfig {
	segments: number
	mode: string
}

/** What a control is drawn from: the parts of its style which say what it shows. */
export interface SurfaceControlStyle {
	bitmap: { w: number; h: number } | null
	colors: string | null
	leds: SurfaceLedsConfig | null
}

/** A surface's layout: every control, by id, with where it sits on the panel and what it shows. */
export interface SurfaceLayout {
	controls: Record<string, { row: number; column: number; style: SurfaceControlStyle }>
}

/**
 * The face a client described with DEVICE-APPEARANCE.
 *
 * The same shape as `SatelliteSurfaceAppearance` from `@companion-app/satellite-protocol/schemas`, written out here
 * so the web UI does not take a dependency on the protocol package for one type.
 */
export interface SurfaceAppearance {
	size: { width: number; height: number }
	bodyColor: string
	bodyImage?: string | undefined
	controls: Record<
		string,
		{
			x: number
			y: number
			width: number
			height: number
			shape?: { shape: 'rect'; cornerRadius?: number | undefined } | { shape: 'ellipse' } | undefined
			kind?: 'button' | 'encoder' | 'jog' | 'lcd-segment' | 'shuttle' | undefined
			label?: string | undefined
		}
	>
}

/** A rectangle on the face of a surface, in layout units. Only the ratios between controls matter. */
export interface SurfaceRect {
	x: number
	y: number
	width: number
	height: number
}

/** How a control is drawn: a rounded rectangle, or a circle for a round encoder or jog. */
export type SurfaceControlShape =
	| {
			type: 'rect'
			/** As a fraction of the shorter side, so it survives being scaled */
			cornerRadiusRatio: number
	  }
	| { type: 'circle' }

/**
 * What sort of control it is, so it can be drawn as one: a knob rather than a round key, a slice of a shared screen
 * rather than a key of its own. Anything not described as otherwise is a button.
 */
export type SurfaceControlKind = 'button' | 'encoder' | 'jog' | 'shuttle' | 'lcd-segment'

/**
 * What a control shows of its button: a drawn image, only a colour (an rgb-lit key, a touch strip which lights up),
 * or nothing at all (a plain key, a pedal).
 */
export type SurfaceControlFeedback = 'bitmap' | 'color' | 'none'

/** One control of a surface: where it is, and how it is drawn. */
export interface ResolvedSurfaceControl {
	/** The control's id in the layout, which is stable and unique within the surface */
	id: string
	/** Where the control is on the face of the surface, and how big it is there */
	bounds: SurfaceRect
	shape: SurfaceControlShape
	kind: SurfaceControlKind
	feedback: SurfaceControlFeedback
	/** The leds the control has around or along it, as well as whatever it shows, or null when it has none */
	leds: SurfaceLedsConfig | null
}

/** A surface's layout, resolved into something that can be drawn. */
export interface ResolvedSurfaceView {
	/**
	 * Every control of the surface, in the order they are drawn, so a later one is on top: as the face lists them when
	 * the surface described one, otherwise as the layout does
	 */
	controls: readonly ResolvedSurfaceControl[]
	/** The whole face, in the same layout units as the control bounds */
	extent: { width: number; height: number }
	/** The face's background, when the surface described one, to draw behind the controls; null for the plain ground */
	body: { color: string; image: string | null } | null
}

/** What a control shows, from its style. A bitmap wins over colours, as that is what the panel draws. */
export function controlFeedback(style: SurfaceControlStyle): SurfaceControlFeedback {
	if (style.bitmap) return 'bitmap'
	if (style.colors) return 'color'

	return 'none'
}

/** How round a control's corners are, as a fraction of its shorter side. A Stream Deck key, near enough. */
const CONTROL_CORNER_RATIO = 0.12

/** The size of a control which declares no bitmap, when the surface has nothing else to go on */
const NOMINAL_CONTROL_SIZE = 72

/**
 * Work out where a surface's controls are.
 *
 * Returns null when the layout describes no controls at all.
 *
 * Drawn exactly from the surface's appearance when it described one covering every control; otherwise estimated
 * from the layout, see `estimateFace`.
 */
export function resolveSurfaceView(
	layout: SurfaceLayout,
	appearance: SurfaceAppearance | null
): ResolvedSurfaceView | null {
	const entries = Object.entries(layout.controls)
	if (entries.length === 0) return null

	const bitmaps: { w: number; h: number }[] = []
	for (const [, control] of entries) {
		if (control.style.bitmap) bitmaps.push(control.style.bitmap)
	}

	// A control with no bitmap still takes up room; the smallest thing the surface draws is the closest to a size
	// for it, failing that a nominal key.
	const fallbackSide =
		bitmaps.length > 0 ? Math.min(...bitmaps.map((bitmap) => Math.min(bitmap.w, bitmap.h))) : NOMINAL_CONTROL_SIZE

	interface PlacedControl {
		id: string
		gridX: number
		gridY: number
		/** How big its display is on the face, or null when it has none */
		display: { width: number; height: number } | null
		feedback: SurfaceControlFeedback
		leds: SurfaceLedsConfig | null
	}

	const placed: PlacedControl[] = entries.map(([id, control]) => {
		const bitmap = control.style.bitmap
		return {
			id,
			gridX: control.column,
			gridY: control.row,
			display: bitmap ? { width: bitmap.w, height: bitmap.h } : null,
			feedback: controlFeedback(control.style),
			leds: control.style.leds ?? null,
		}
	})

	// A surface which described its own face is drawn from that, exactly, rather than the estimate below.
	if (appearance && placed.every((control) => appearance.controls[control.id])) {
		// Stacked as the face lists them, not as the layout does: a later one is drawn on top - a jog wheel inside its
		// shuttle ring
		const faceOrder = Object.keys(appearance.controls)
		const stacked = placed.toSorted((a, b) => faceOrder.indexOf(a.id) - faceOrder.indexOf(b.id))

		const controls: ResolvedSurfaceControl[] = stacked.map((control) => {
			// Checked present for every control just above
			const face = appearance.controls[control.id]!
			const kind = controlKind(face.kind)
			return {
				id: control.id,
				bounds: { x: face.x, y: face.y, width: face.width, height: face.height },
				shape: shapeFromAppearance(face, kind),
				kind,
				feedback: control.feedback,
				leds: control.leds,
			}
		})

		return {
			controls,
			extent: { width: appearance.size.width, height: appearance.size.height },
			body: { color: appearance.bodyColor, image: appearance.bodyImage ?? null },
		}
	}

	const face = estimateFace(
		placed.map((control) => ({
			track: { x: control.gridX, y: control.gridY },
			display: control.display,
			ring: control.leds?.mode === 'full-ring',
		})),
		fallbackSide
	)

	const controls: ResolvedSurfaceControl[] = placed.map((control, index) => ({
		id: control.id,
		// One bounds per input, in the same order
		bounds: face.bounds[index]!,
		shape: { type: 'rect', cornerRadiusRatio: CONTROL_CORNER_RATIO },
		// The layout alone does not say what a control is, so an estimated face is all keys
		kind: 'button',
		feedback: control.feedback,
		leds: control.leds,
	}))

	return {
		controls,
		extent: face.extent,
		// No described face; the plain ground shows between the controls
		body: null,
	}
}

/**
 * What kind of control the face says this is. Taken as a plain string, so a kind newer than this knows of is drawn as
 * a button rather than refused.
 */
export function controlKind(kind: string | undefined): SurfaceControlKind {
	switch (kind) {
		case 'encoder':
		case 'jog':
		case 'shuttle':
		case 'lcd-segment':
			return kind
		default:
			return 'button'
	}
}

/** The kinds which turn, so are always round */
export function isRotaryKind(kind: SurfaceControlKind): boolean {
	return kind === 'encoder' || kind === 'jog' || kind === 'shuttle'
}

/**
 * A described face is drawn as described: a rect is only rounded when the surface gives it a radius. Anything which
 * turns is round whatever shape the face gives it.
 */
export function shapeFromAppearance(
	face: SurfaceAppearance['controls'][string],
	kind: SurfaceControlKind
): SurfaceControlShape {
	if (isRotaryKind(kind) || face.shape?.shape === 'ellipse') return { type: 'circle' }

	const cornerRadius = face.shape?.shape === 'rect' ? (face.shape.cornerRadius ?? 0) : 0
	const minSide = Math.min(face.width, face.height)

	return { type: 'rect', cornerRadiusRatio: minSide > 0 ? cornerRadius / minSide : 0 }
}
