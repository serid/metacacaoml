import process from 'node:process'

import { assert, indirectEval } from './util.ts'

import { Compiler, readPackageSourceFromFs } from './compile.ts'

async function main(): Promise<void> {
	process.argv.splice(0, 2) // drop executable path and script path
	assert(process.argv.length === 1, "Expecting exactly 1 argument.")

	let src = await readPackageSourceFromFs(process.argv[0])
	indirectEval(new Compiler(src, false).compile())
}

await main()