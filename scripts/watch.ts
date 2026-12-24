// Rerun `check.fish` if directory contents change or Enter is pressed.

import { spawnSync } from 'node:child_process'
import { watch } from 'node:fs/promises'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { setTimeout } from 'node:timers/promises'

let rl = createInterface({
	input: stdin,
	output: stdout,
})

async function waitFirstEvent(): Promise<void> {
	for await (const _event of watch(".", { recursive: true })) break

	// Wait for other files to be saved before running the tests.
	await setTimeout(0.1)
}

async function main(): Promise<void> {
	for (;;) {
		console.clear()
		spawnSync("fish", ["--no-config", "scripts/check.fish"], { stdio: "inherit" })

		let p1 = rl.question("")
		let p2 = waitFirstEvent()
		await Promise.race([p1, p2])
	}
}
await main()