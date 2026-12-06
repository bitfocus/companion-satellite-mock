import { buildControlEvent, convertXYToIndex, type ControlEvent } from '@satellite-mock/protocol'
import type { Device } from './devices.js'

/**
 * How long a key must be held before the `hold` event, standing in for the duration of a
 * run-while-held action group. Companion has no single value — each group has its own — so this is
 * a typical one.
 */
export const HOLD_EVENT_DELAY_MS = 500

/**
 * Sends `CONTROL-EVENT` (API 1.17) for physical presses, as Companion does for a button with actions.
 *
 * The mock has no buttons or actions, so it behaves as though every control had both a press group
 * and a run-while-held group: `press` when the key goes down, and `hold` once it has stayed down for
 * `HOLD_EVENT_DELAY_MS`. Companion sends one `press` per physical press — the release group running
 * afterwards is not reported again — so a release sends nothing. Only the events the client listed
 * in `CONTROL_EVENTS` are sent.
 */
export class ControlEventSender {
	readonly #send: (line: string) => void
	readonly #holdDelayMs: number
	/** Hold timers for keys still down, by device and control. */
	readonly #held = new Map<string, ReturnType<typeof setTimeout>>()

	constructor(send: (line: string) => void, holdDelayMs = HOLD_EVENT_DELAY_MS) {
		this.#send = send
		this.#holdDelayMs = holdDelayMs
	}

	/** A `KEY-PRESS` was accepted. Call after the `OK`, as Companion runs the actions after replying. */
	keyPress(device: Device, controlId: string, pressed: boolean): void {
		const key = `${device.id}\0${controlId}`

		// A new press replaces one still held on the same key, as Companion finishes the old press's
		// events; a release ends it.
		const timer = this.#held.get(key)
		if (timer) clearTimeout(timer)
		this.#held.delete(key)

		if (!pressed) return

		this.#emit(device, controlId, 'press')

		if (device.controlEvents.includes('hold')) {
			const holdTimer = setTimeout(() => {
				this.#held.delete(key)
				this.#emit(device, controlId, 'hold')
			}, this.#holdDelayMs)
			holdTimer.unref?.()
			this.#held.set(key, holdTimer)
		}
	}

	/** Stop the events of every press on a device, when it is removed. */
	forgetDevice(deviceId: string): void {
		for (const [key, timer] of this.#held) {
			if (key.startsWith(`${deviceId}\0`)) {
				clearTimeout(timer)
				this.#held.delete(key)
			}
		}
	}

	/** Stop everything, when the connection closes. */
	clear(): void {
		for (const timer of this.#held.values()) clearTimeout(timer)
		this.#held.clear()
	}

	#emit(device: Device, controlId: string, event: ControlEvent): void {
		if (!device.controlEvents.includes(event)) return

		const control = device.surface.controls.get(controlId)
		if (!control) return

		if (device.surface.fromManifest) {
			this.#send(buildControlEvent({ deviceId: device.id, controlId, event }))
			return
		}

		const key = convertXYToIndex(control.column, control.row, device.surface.gridSize)
		if (key === null) return
		this.#send(buildControlEvent({ deviceId: device.id, key, event }))
	}
}
