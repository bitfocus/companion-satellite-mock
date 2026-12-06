/**
 * Putting a resolved face onto the page: how big a layout unit is drawn, where each control goes, and its corners.
 *
 * Ported from Companion's webui/src/Buttons/SurfaceView/surfaceGeometry.ts. Left out, as only the editor uses them:
 * zoom fitting against the editor's zoom range, the viewport's minimum height, hit-testing a point or a dragged box,
 * and keyboard stepping between controls. The hit areas themselves are kept, so a thin control such as a touch strip
 * can still be hovered for its tooltip from just beside it.
 */
import type { ResolvedSurfaceControl, ResolvedSurfaceView, SurfaceControlShape } from './resolveSurfaceView.js'

/** How large an ordinary control is drawn at 100%, matching a cell of Companion's grid */
export const BASE_CONTROL_SIZE = 72

/** A box on the canvas, in CSS pixels */
export interface CanvasBox {
	left: number
	top: number
	width: number
	height: number
}

/**
 * How many canvas pixels one of the surface's own layout units is drawn as.
 *
 * Tied to the smallest control on the surface rather than to the surface as a whole, so a key comes out about the size
 * a grid cell would be however large or small the whole device happens to be. Only the controls which show a bitmap
 * count, as those are what a grid cell stands in for. A surface with no bitmaps at all, such as a pedal, has its
 * narrowest control drawn a grid cell across instead, since matching a long side would shrink a tall pedal until the
 * whole device was one cell high.
 */
export function surfaceUnitScale(view: ResolvedSurfaceView, drawScale: number): number {
	const displays = view.controls.filter((control) => control.feedback === 'bitmap')
	const sides =
		displays.length > 0
			? displays.map((control) => Math.max(control.bounds.width, control.bounds.height))
			: view.controls.map((control) => Math.min(control.bounds.width, control.bounds.height))
	const reference = sides.length > 0 ? Math.min(...sides) : BASE_CONTROL_SIZE
	if (!(reference > 0)) return drawScale

	return (BASE_CONTROL_SIZE * drawScale) / reference
}

/** The CSS border-radius which draws a control's shape: a circle, or the layout's rounded corners */
export function controlBorderRadius(shape: SurfaceControlShape, box: CanvasBox): string {
	if (shape.type === 'circle') return '50%'

	return `${Math.min(box.width, box.height) * shape.cornerRadiusRatio}px`
}

/** Where a control is drawn on the canvas */
export function controlCanvasBox(control: ResolvedSurfaceControl, unitScale: number): CanvasBox {
	return {
		left: control.bounds.x * unitScale,
		top: control.bounds.y * unitScale,
		width: control.bounds.width * unitScale,
		height: control.bounds.height * unitScale,
	}
}

/**
 * How small a control may be, in canvas pixels, before it is given more room to be hovered than it is drawn with.
 * About a fingertip, and comfortably more than a mouse needs.
 */
const MIN_HIT_SIZE = 32

/** A control as it is put on the canvas: where it is drawn, and the area which picks it */
export interface PlacedSurfaceControl {
	control: ResolvedSurfaceControl
	/** Where the control is drawn */
	box: CanvasBox
	/** What picks it - the drawn box, grown around a control too thin to hit easily. Never overlaps another's. */
	hit: CanvasBox
}

interface Edges {
	left: number
	top: number
	right: number
	bottom: number
}

/**
 * Put every control of a surface onto the canvas.
 *
 * A control thinner than a fingertip (a touch strip, a row of leds) is given a hit area grown to `MIN_HIT_SIZE`
 * around it. Where two of those would collide, both are cut back to the middle of the gap between the controls
 * themselves, so on a dense face each keeps its own half of the space between them and none reaches into what
 * another draws. Controls which deliberately overlap are left alone; the later one wins there, as it is drawn on top.
 */
export function placeSurfaceControls(view: ResolvedSurfaceView, unitScale: number): PlacedSurfaceControl[] {
	const boxes = view.controls.map((control) => controlCanvasBox(control, unitScale))
	const drawn = boxes.map(toEdges)
	const grown = drawn.map((edges) => growToMinimum(edges, MIN_HIT_SIZE))
	const hits = grown.map((edges) => ({ ...edges }))

	for (let a = 0; a < drawn.length; a++) {
		for (let b = a + 1; b < drawn.length; b++) {
			if (!edgesOverlap(grown[a]!, grown[b]!)) continue

			const split = splitBetween(drawn[a]!, drawn[b]!)
			if (!split) continue // The controls themselves overlap, so there is no gap to share out

			clipToSide(hits[a]!, split.axis, split.at, split.aIsBefore)
			clipToSide(hits[b]!, split.axis, split.at, !split.aIsBefore)
		}
	}

	// Kept on the canvas, so an edge control does not reach past the face
	const limit: Edges = {
		left: 0,
		top: 0,
		right: view.extent.width * unitScale,
		bottom: view.extent.height * unitScale,
	}

	return view.controls.map((control, index) => ({
		control,
		box: boxes[index]!,
		hit: fromEdges(clampEdges(hits[index]!, drawn[index]!, limit)),
	}))
}

function toEdges(box: CanvasBox): Edges {
	return { left: box.left, top: box.top, right: box.left + box.width, bottom: box.top + box.height }
}

function fromEdges(edges: Edges): CanvasBox {
	return { left: edges.left, top: edges.top, width: edges.right - edges.left, height: edges.bottom - edges.top }
}

function growToMinimum(edges: Edges, minimum: number): Edges {
	const growX = Math.max(0, minimum - (edges.right - edges.left)) / 2
	const growY = Math.max(0, minimum - (edges.bottom - edges.top)) / 2

	return {
		left: edges.left - growX,
		top: edges.top - growY,
		right: edges.right + growX,
		bottom: edges.bottom + growY,
	}
}

function edgesOverlap(a: Edges, b: Edges): boolean {
	return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

/**
 * Where to divide the space between two controls: along whichever axis they are furthest apart on, at the middle of
 * the gap. Null when they overlap, as there is no gap.
 */
function splitBetween(a: Edges, b: Edges): { axis: 'x' | 'y'; at: number; aIsBefore: boolean } | null {
	const gapX = Math.max(b.left - a.right, a.left - b.right)
	const gapY = Math.max(b.top - a.bottom, a.top - b.bottom)
	if (gapX < 0 && gapY < 0) return null

	if (gapX >= gapY) {
		const aIsBefore = a.right <= b.left
		return { axis: 'x', at: aIsBefore ? (a.right + b.left) / 2 : (b.right + a.left) / 2, aIsBefore }
	} else {
		const aIsBefore = a.bottom <= b.top
		return { axis: 'y', at: aIsBefore ? (a.bottom + b.top) / 2 : (b.bottom + a.top) / 2, aIsBefore }
	}
}

function clipToSide(edges: Edges, axis: 'x' | 'y', at: number, keepBefore: boolean): void {
	if (axis === 'x') {
		if (keepBefore) edges.right = Math.min(edges.right, at)
		else edges.left = Math.max(edges.left, at)
	} else {
		if (keepBefore) edges.bottom = Math.min(edges.bottom, at)
		else edges.top = Math.max(edges.top, at)
	}
}

/** Keep a hit area inside the limit, but never smaller than what the control draws */
function clampEdges(edges: Edges, drawn: Edges, limit: Edges): Edges {
	return {
		left: Math.min(drawn.left, Math.max(limit.left, edges.left)),
		top: Math.min(drawn.top, Math.max(limit.top, edges.top)),
		right: Math.max(drawn.right, Math.min(limit.right, edges.right)),
		bottom: Math.max(drawn.bottom, Math.min(limit.bottom, edges.bottom)),
	}
}
