/**
 * The surface drawn as its face, the way Companion's own web UI draws a surface when viewing the grid as one.
 *
 * Ported from Companion's webui/src/Buttons/SurfaceView: SurfaceCanvas.tsx (the canvas and its body), the parts of
 * GridButtonCell / GridButtonPreview which draw a single control, SurfaceControlDetail.tsx and SurfaceLeds.tsx.
 * Everything editor-only is left out: selection, hover tools, context menus, off-grid controls, page numbers,
 * placement and rotation, keyboard navigation and turning a knob by dragging it. The mirror only shows.
 *
 * One deliberate difference: what each control shows is the server-rendered preview of what was actually sent to the
 * device, not a fresh render of the button, for the same reason the grid view does that - see SurfaceMirror.
 */
import './surfaceFace.css'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ControlTile } from '../App.js'
import { layoutLeds } from './ledLayout.js'
import {
	resolveSurfaceView,
	type ResolvedSurfaceView,
	type SurfaceAppearance,
	type SurfaceControlKind,
	type SurfaceLayout,
	type SurfaceLedsConfig,
} from './resolveSurfaceView.js'
import { controlBorderRadius, placeSurfaceControls, surfaceUnitScale } from './surfaceGeometry.js'

/** The padding `.surface-face-viewport` keeps around the face, on each side, so a led ring at the edge still fits */
const VIEWPORT_PADDING = 12

/**
 * The most a face is scaled up to fill a wide panel. Companion draws the smallest key at 72px at 100%; a little over
 * that keeps a small surface from being lost in a wide window without blowing a 4×2 up to fill it.
 */
const MAX_DRAW_SCALE = 1.5

/**
 * The layout the face is resolved from, built from the tiles: each tile is one control of the layout, and what the
 * client asked to be sent for it says what it shows.
 */
export function layoutFromTiles(tiles: readonly ControlTile[]): SurfaceLayout {
	return {
		controls: Object.fromEntries(
			tiles.map((tile) => [
				tile.id,
				{
					row: tile.row,
					column: tile.column,
					style: { bitmap: tile.wants.bitmap, colors: tile.wants.colors, leds: tile.wants.leds },
				},
			])
		),
	}
}

/** Resolve the face, only when the layout or appearance changes rather than every time a control is redrawn */
export function useSurfaceView(
	tiles: readonly ControlTile[],
	appearance: SurfaceAppearance | null
): ResolvedSurfaceView | null {
	// Tiles arrive as a new array on every redraw, but the layout in them almost never changes, so this is keyed on
	// the layout rather than the tiles: a stale `tiles` here has the same layout by construction.
	const layoutKey = JSON.stringify(tiles.map((tile) => [tile.id, tile.row, tile.column, tile.wants]))
	const layout = useMemo(() => layoutFromTiles(tiles), [layoutKey])

	return useMemo(() => resolveSurfaceView(layout, appearance), [layout, appearance])
}

export function SurfaceFace({
	view,
	tiles,
	appearance,
}: {
	view: ResolvedSurfaceView
	tiles: readonly ControlTile[]
	appearance: SurfaceAppearance | null
}) {
	const viewportRef = useRef<HTMLDivElement | null>(null)
	const [availableWidth, setAvailableWidth] = useState<number | null>(null)

	// Measured before paint, so the face is never drawn once at the wrong size and then jumps
	useLayoutEffect(() => {
		const viewport = viewportRef.current
		if (!viewport) return

		const measure = () => setAvailableWidth(Math.max(0, viewport.clientWidth - 2 * VIEWPORT_PADDING))
		measure()

		const observer = new ResizeObserver(measure)
		observer.observe(viewport)
		return () => observer.disconnect()
	}, [])

	// Fitted to the panel so it never scrolls sideways, not even at phone width
	const naturalWidth = view.extent.width * surfaceUnitScale(view, 1)
	const drawScale =
		availableWidth !== null && naturalWidth > 0 ? Math.min(MAX_DRAW_SCALE, availableWidth / naturalWidth) : 1

	const unitScale = surfaceUnitScale(view, drawScale)
	const placed = useMemo(() => placeSurfaceControls(view, unitScale), [view, unitScale])
	const tilesById = useMemo(() => new Map(tiles.map((tile) => [tile.id, tile])), [tiles])

	const canvasStyle: React.CSSProperties = {
		width: view.extent.width * unitScale,
		height: view.extent.height * unitScale,
		// The described face is drawn behind the controls, so the body shows between them as on the device. Artwork
		// is the whole face, outline included, so its colour is not painted under it - that would fill out the
		// corners and anything else the artwork leaves clear, and lose the shape of the device against the ground.
		...(view.body?.image
			? // Quoted, as a data URI of an svg can hold the brackets and quotes which end a bare url()
				{ backgroundImage: `url(${JSON.stringify(view.body.image)})`, backgroundSize: '100% 100%' }
			: view.body && { backgroundColor: view.body.color }),
	}

	return (
		<div ref={viewportRef} className={view.body ? 'surface-face-viewport has-face' : 'surface-face-viewport'}>
			{/* Also `.grid`, so anything that finds the mirror's previews by `.grid img` finds them in either view */}
			<div className="grid surface-face-canvas" style={canvasStyle}>
				{placed.map(({ control, box, hit }) => {
					const tile = tilesById.get(control.id)
					if (!tile) return null

					const label = appearance?.controls[control.id]?.label
					const title = [control.id, label, tile.style.type !== 'BUTTON' ? tile.style.type : null]
						.filter(Boolean)
						.join(' · ')

					// The preview is what was sent, so it is shown wherever an image or text went to the device: a
					// colour-and-text key would otherwise lose its text, which the mirror exists to check.
					const showPreview = control.feedback === 'bitmap' || tile.wants.text
					const color = !showPreview && control.feedback === 'color' ? tile.style.bgColor : null

					// Placed by its hit area, with the drawn control inset within it, so a thin control can be
					// hovered from just beside it while still being drawn exactly where it is
					const cellStyle = {
						left: hit.left,
						top: hit.top,
						width: hit.width,
						height: hit.height,
						paddingLeft: box.left - hit.left,
						paddingTop: box.top - hit.top,
						paddingRight: hit.left + hit.width - (box.left + box.width),
						paddingBottom: hit.top + hit.height - (box.top + box.height),
						borderRadius: control.shape.type === 'circle' ? '50%' : undefined,
						'--control-radius': controlBorderRadius(control.shape, box),
					} as React.CSSProperties

					return (
						<div
							key={control.id}
							className={`surface-face-control control-kind-${control.kind}${tile.style.pressed ? ' pressed' : ''}`}
							style={cellStyle}
							title={title}
							data-control-id={control.id}
						>
							<div
								className="surface-face-control-border"
								style={color ? { backgroundColor: color } : undefined}
							>
								{showPreview ? (
									<img src={tile.preview} alt={tile.style.text || tile.id} />
								) : (
									!color && <div className="surface-face-placeholder">{control.id}</div>
								)}
								<SurfaceControlDetail kind={control.kind} />
								{control.leds && <SurfaceLeds config={control.leds} colors={tile.leds} />}
							</div>
						</div>
					)
				})}
			</div>
		</div>
	)
}

/**
 * What marks a control out as more than a key: the pointer of a knob, the dimple of a jog wheel, the grip of a
 * shuttle ring. Drawn over whatever the control shows, so a knob still reads as one with an image on it.
 */
const SurfaceControlDetail = memo(function SurfaceControlDetail({ kind }: { kind: SurfaceControlKind }) {
	// A key, or a slice of a screen, is just its outline
	if (kind === 'button' || kind === 'lcd-segment') return null

	return <div className={`surface-control-detail surface-control-detail-${kind}`} aria-hidden />
})

/** The leds of a control - a ring around an encoder, a strip - lit as the server last sent them */
const SurfaceLeds = memo(function SurfaceLeds({
	config,
	colors,
}: {
	config: SurfaceLedsConfig
	colors: readonly string[] | null
}) {
	const layout = useMemo(() => layoutLeds(config, colors), [config, colors])

	if (layout.type === 'ring') {
		return (
			<svg className="surface-control-leds surface-control-led-ring" viewBox={layout.viewBox} aria-hidden>
				{/* The dark track the leds sit in, which shows between them and keeps them apart from the face */}
				<circle className="led-track" cx={50} cy={50} r={layout.radius} strokeWidth={layout.width + 2} />
				{layout.segments.map((segment, index) => (
					<path
						key={index}
						d={segment.path}
						strokeWidth={layout.width}
						className={segment.color ? 'led' : 'led led-off'}
						stroke={segment.color ?? undefined}
					/>
				))}
			</svg>
		)
	}

	return (
		<svg className="surface-control-leds" viewBox={layout.viewBox} preserveAspectRatio="none" aria-hidden>
			{layout.segments.map((segment, index) => (
				<rect
					key={index}
					x={segment.x}
					y={segment.y}
					width={segment.width}
					height={segment.height}
					className={segment.color ? 'led' : 'led led-off'}
					fill={segment.color ?? undefined}
				/>
			))}
		</svg>
	)
})
