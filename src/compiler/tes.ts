import { assertDeepEq, indirectEval, toFixed, write } from './util.ts'

import { findCycle, findShortestCycle } from './algorithms.ts'
import { Compiler, readPackageSourceFromFs, type PackageSource } from './compile.ts'

function testGraphAlgorithms(): void {
	let golden0 = [
		{
			name: "minimal_2_cycle",
			input: [[1], [0]],
			expected: [0, 1],
			expectedShortest: [0, 1],
		},
		{
			name: "acyclic_diamond",
			input: [[1, 2], [3], [3, 3], []],
			expected: null,
			expectedShortest: null,
		},
		{
			name: "self_loop",
			input: [[2], [1], []],
			expected: [1],
			expectedShortest: [1],
		},
		{
			name: "tail_into_cycle",
			input: [[1], [2, 3], [3], [4], [2]],
			expected: [2, 3, 4],
			expectedShortest: [2, 3, 4],
		},
		{
			name: "two_disjoint_cycles",
			input: [[3], [2], [1], [4], [5], [3]],
			expected: [3, 4, 5],
			expectedShortest: [1, 2],
		},
		{
			name: "backtrack_then_cycle",
			input: [[1, 7], [2], [], [], [5], [6], [7], [4, 0]],
			expected: [7, 4, 5, 6],
			expectedShortest: [0, 7],
		},
	]

	let golden = golden0.map(x =>
		({ ...x, input: x.input.map(y => new Uint16Array  (y)) }))
	for (let t of golden) {
		assertDeepEq(findCycle(t.input.length, v => t.input[v]!), t.expected)
		assertDeepEq(findShortestCycle(t.input), t.expectedShortest)
	}
}

function test(src: PackageSource): void {
	let t = performance.now()
	let obj = new Compiler(src, true).compile()

	// write(`Obj: ${obj}`)
	// write(`Src: ${src}\n`)
	write(`Exec:`)
	indirectEval(obj)
	write(`Test time: ${toFixed(performance.now()-t, 2)} ms`)
}

async function main(): Promise<void> {
	testGraphAlgorithms()
	let src = await readPackageSourceFromFs("./src/test/")
	test(src)
}

await main()