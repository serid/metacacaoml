import { fail } from 'node:assert'
import { assert, indices, mkArray, range } from './util.ts'

export function* toposort<A>(
	vertices: A[], edges: (_: A) => number[]): Iterable<A> {
	let visited = mkArray(vertices.length, false)
	function* go(i: number): Iterable<A> {
		if (visited[i]) return
		visited[i] = true
		let v = vertices[i]
		for (let j of edges(v))
			yield* go(j)
		yield v
	}
	for (let i of indices(vertices))
		yield* go(i)
}

export const cycleDetected = Symbol("cycle-detected")
export function* toposortAcyclic<A>(
	vertices: A[],
	edges: (_: A) => number[],
	reportCycles: boolean = true
): Iterable<A | typeof cycleDetected> {
	let visited = mkArray(vertices.length, DfsColor.White)
	let intermediateColor = reportCycles ? DfsColor.Grey : DfsColor.Black
	function* go(i: number): Iterable<A | typeof cycleDetected> {
		if (visited[i] === DfsColor.Black) return
		if (visited[i] === DfsColor.Grey) {
			yield cycleDetected
			return
		}
		visited[i] = intermediateColor
		let v = vertices[i]
		for (let j of edges(v))
			yield* go(j)
		yield v
		visited[i] = DfsColor.Black
	}
	for (let i of indices(vertices))
		yield* go(i)
}

enum DfsColor {
	White,
	Grey,
	Black,
}
// Returns a list of vertices that form a cycle or null if graph is acyclic.
// The returned cycle is not guaranteed to be the shortest in graph.
// result.length is the cycle length and a self-loop yields [v].
export function findCycle(
	vertexCount: number,
	edges: (_: number) => Iterable<number>,
): number[] | null {
	// Initialized with white
	let color = new Uint8Array(vertexCount)
	let iters: (Iterator<number> | null)[] = Array.from({ length: vertexCount })

	// Rerun DFS from every vertex as root. Visited is preserved inbetween runs
	// and is supposed to only have White and Black colored nodes
	for (let root of range(vertexCount)) {
		if (color[root] === DfsColor.Black) continue
		assert(color[root] !== DfsColor.Grey)
		color[root] = DfsColor.Grey

		let stack: number[] = []
		stack.push(root)
		iters[root] = edges(root)[Symbol.iterator]()

		while (stack.length > 0) {
			let v = stack[stack.length - 1]
			let step = iters[v]!.next()

			if (step.done !== undefined && step.done) {
				iters[v] = null
				color[v] = DfsColor.Black
				stack.pop()
				continue
			}

			let w = step.value
			// oxlint-disable-next-line yoda
			assert(0 <= w && w < vertexCount, `edge ${v}->${w} out of range`)

			if (color[w] === DfsColor.Black) continue
			if (color[w] === DfsColor.Grey) {
				// back edge v -> w, and w is on the current path
				return stack.slice(stack.indexOf(w))
			}

			color[w] = DfsColor.Grey
			iters[w] = edges(w)[Symbol.iterator]()
			stack.push(w)
		}
	}
	return null
}

// Returns the vertices of a shortest (minimum-length) directed cycle, in
// cycle order (result[last] has an edge back to result[0]), or null if the
// graph is acyclic. result.length is the cycle length and a self-loop yields
// [v]. Ties are broken arbitrarily (lowest source index wins).
//
// Shortest cycle through s = shortest path s -> s. BFS dequeues in
// non-decreasing distance, so the first edge back into s closes a shortest
// closed walk. The first back edge into `s` seen in BFS order is optimal for
// that source.
// Time O(V * (V + E)), space O(V).
export function findShortestCycle(
	edges: Uint16Array[], // Adjacency table
): number[] | null {
	let NONE = 2 ** 16 - 1

	let vertexCount = edges.length
	assert(vertexCount <= NONE)

	// Run that last visited v.
	// This allows us to reuse `dist` and `parent` array memory by checking if
	// cell's generation matches iteration number.
	let stamp = new Uint16Array(vertexCount).fill(NONE)
	let dist = new Uint16Array(vertexCount)
	let parent = new Uint16Array(vertexCount)

	// each vertex enqueued <= once per run
	let queue = new Uint16Array(vertexCount)
	let best: number[] | null = null

	for (let source of range(vertexCount)) {
		// 1 is the floor; nothing left to improve on.
		if (best !== null && best.length <= 1) break

		let generation = source // avoids clearing dist/parent on every run

		// A cycle through `source` closed at a vertex at distance d has length
		// d + 1, so once the frontier reaches d >= best.length - 1 this run can't
		// improve. Distances are non-decreasing in the queue, so we may stop here.
		let limit = best === null ? Infinity : best.length - 1;

		// head and tail indices inside `queue` array
		let head = 0
		let tail = 1
		queue[0] = source
		dist[source] = 0
		parent[source] = NONE

		search: while (head < tail) {
			let v = queue[head++]

			if (dist[v] >= limit) break

			for (let w of edges[v]) {
				// oxlint-disable-next-line yoda
				if (!(0 <= w && w < vertexCount)) fail(`edge ${v}->${w} out of range`)

				if (w === source) {
					// back edge v -> source closes a cycle of length dist[v] + 1
					let cycle: number[] = []
					for (let u = v; u !== NONE; u = parent[u]) cycle.push(u)
					cycle.reverse() // [source, ..., v], and v -> source
					if (best === null || cycle.length < best.length) best = cycle
					break search
				}

				if (stamp[w] === generation)
					continue // already at its shortest distance
				stamp[w] = generation
				dist[w] = dist[v] + 1
				parent[w] = v
				queue[tail++] = w
			}
		}
	}

	return best
}