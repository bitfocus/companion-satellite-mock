import { useCallback, useState } from 'react'
import type { ControlTile } from './App.js'
import type { SurfaceAppearance } from './surface/resolveSurfaceView.js'
import { SurfaceFace, useSurfaceView } from './surface/SurfaceFace.js'

type SurfaceViewMode = 'face' | 'grid'

const VIEW_MODE_KEY = 'satellite-mock:surface-view'

/** Face or grid, remembered across reloads. Face unless the grid was chosen, including when storage is unavailable. */
function useSurfaceViewMode(): [SurfaceViewMode, (mode: SurfaceViewMode) => void] {
	const [mode, setMode] = useState<SurfaceViewMode>(() => {
		try {
			return localStorage.getItem(VIEW_MODE_KEY) === 'grid' ? 'grid' : 'face'
		} catch {
			return 'face'
		}
	})

	const select = useCallback((next: SurfaceViewMode) => {
		setMode(next)
		try {
			localStorage.setItem(VIEW_MODE_KEY, next)
		} catch {
			// Storage unavailable; the choice still holds for this page load.
		}
	}, [])

	return [mode, select]
}

/**
 * What the server believes it last sent to each control.
 *
 * This is the alignment tool: put it next to the real device and any difference is a client bug.
 * The preview is always a PNG rendered server-side from the same style the device was sent, so it
 * shows what *was sent*, not a browser re-interpretation of it.
 *
 * Two ways to look at it: the face, drawn as Companion draws the surface so it can be held up
 * against the device, and the plain grid of every control by row and column.
 */
export function SurfaceMirror({
	tiles,
	gridSize,
	appearance,
}: {
	tiles: ControlTile[]
	gridSize: { rows: number; columns: number }
	appearance: SurfaceAppearance | null
}) {
	const [mode, setMode] = useSurfaceViewMode()
	const view = useSurfaceView(tiles, appearance)

	if (tiles.length === 0) {
		return (
			<section className="card">
				<h2>Surface</h2>
				<p className="muted">No surface registered yet.</p>
			</section>
		)
	}

	return (
		<section className="card" data-testid="surface-panel">
			<div className="card-head">
				<h2>
					Surface{' '}
					<span className="muted">
						{gridSize.columns}×{gridSize.rows}
					</span>
				</h2>
				<div className="segmented" role="group" aria-label="Surface view">
					<button type="button" aria-pressed={mode === 'face'} onClick={() => setMode('face')}>
						Face
					</button>
					<button type="button" aria-pressed={mode === 'grid'} onClick={() => setMode('grid')}>
						Grid
					</button>
				</div>
			</div>
			{mode === 'face' && view ? (
				<>
					<SurfaceFace view={view} tiles={tiles} appearance={appearance} />
					<p className="hint">
						{view.body
							? 'Face as described by the client’s DEVICE-APPEARANCE.'
							: appearance
								? 'Face estimated from the layout: the client’s DEVICE-APPEARANCE does not cover every control, so it is not used.'
								: 'Face estimated from the layout; the client sent no DEVICE-APPEARANCE.'}{' '}
						Each control shows what was last sent to it. Hover a control for its id.
					</p>
				</>
			) : (
				<>
					<SurfaceGrid tiles={tiles} gridSize={gridSize} />
					<p className="hint">
						Rendered from the style last sent to each control. Tiles the client did not request a bitmap for
						are shown anyway, so the colour and text are still visible.
					</p>
				</>
			)}
		</section>
	)
}

/** Every control at its row and column, with its id under it. */
function SurfaceGrid({ tiles, gridSize }: { tiles: ControlTile[]; gridSize: { rows: number; columns: number } }) {
	return (
		<div
			className="grid"
			style={{
				gridTemplateColumns: `repeat(${Math.max(1, gridSize.columns)}, minmax(0, 1fr))`,
				gridTemplateRows: `repeat(${Math.max(1, gridSize.rows)}, minmax(0, 1fr))`,
				// About the size of a real key: a 4×2 surface stretched across a wide window is
				// mostly empty space.
				maxWidth: `${Math.max(1, gridSize.columns) * 8}rem`,
			}}
		>
			{tiles.map((tile) => (
				<figure
					key={tile.id}
					className={tile.style.pressed ? 'tile pressed' : 'tile'}
					// Place each tile at its real coordinate. The client may declare controls in any
					// order, and a manifest surface may have gaps; flowing them in array order scrambles
					// both. 1-based because CSS grid lines start at 1.
					style={{ gridColumn: tile.column + 1, gridRow: tile.row + 1 }}
				>
					<img src={tile.preview} alt={tile.style.text || tile.id} />
					<figcaption>
						<span className="tile-id">{tile.id}</span>
						{tile.style.type !== 'BUTTON' && <span className="tile-type">{tile.style.type}</span>}
					</figcaption>
				</figure>
			))}
		</div>
	)
}
