import { deepStrictEqual, fail, notDeepStrictEqual, notStrictEqual, ok, strictEqual } from 'node:assert/strict'

export function noop(): void { }
export function identity<A>(x: A): A { return x }

export function any(x: any): any {
	return x
}

// oxlint-disable no-unnecessary-condition
const ASSERTIONS = true

// Borrow a function from node, also avoids a wrapper that clutters
// the stacktrace.
export const assert:
	(value: unknown, message?: string | Error) => asserts value =
	ASSERTIONS ? ok : noop

function assertDeepEq0<A>(
		actual: unknown, expected: A, message?: string | Error): A {
	deepStrictEqual(actual, expected, message)
	return actual
}
export const assertDeepEq:
	<A>(actual: unknown, expected: A, message?: string | Error) => A =
	ASSERTIONS ? assertDeepEq0 : any

function assertDeepEqFlow0<A>(
		actual: unknown, expected: A, message?: string | Error
): asserts actual is A {
	deepStrictEqual(actual, expected, message)
}
export const assertDeepFlowEq:
	<A>(actual: unknown, expected: A, message?: string | Error
) => asserts actual is A =
	ASSERTIONS ? assertDeepEqFlow0 : noop

function assertDeepNotEq0<A>(
		x: unknown, y: A, message?: string | Error): void {
	notDeepStrictEqual(x, y, message)
}
export const assertDeepNotEq:
	<A>(x: unknown, y: A, message?: string | Error) => void =
	ASSERTIONS ? assertDeepNotEq0 : any

function assertDefined0<A>(
		x: A | undefined, message: string | Error = "unexpected undefined"): A {
	notStrictEqual(x, undefined, message)
	return x!
}
export const assertDefined:
	<A>(x: A | undefined, message?: string | Error) => A =
	ASSERTIONS ? assertDefined0 : any

function assertNonNull0<A>(
		x: A | null, message: string | Error = "unexpected null"): A {
	notStrictEqual(x, null, message)
	return x!
}
export const assertNonNull:
	<A>(x: A | null, message?: string | Error) => A =
	ASSERTIONS ? assertNonNull0 : any

function assertNull0<A>(actual: A | null, message?: string | Error): void {
	strictEqual(actual, null, message)
}
export const assertNull:
	<A>(actual: A | null, message?: string | Error) => void =
	ASSERTIONS ? assertNull0 : noop

export function todo(msg?: string): never {
	fail(msg === undefined ? "unimplemented" : `todo: ${msg}`)
}

export function typeof2(o: any): string {
	if (Array.isArray(o)) return "array"
	return typeof o
}

export function* range(a: number, b?: number, step = 1): Generator<number> {
	if (b===undefined) {
		b = a
		a = 0
	}
	for (let i = a; i < b; i += step)
		yield i
}

export function prettyPrint(o: any): string {
	if (typeof o === "string")
		return `"${o}"`
	return toString(o)
}

export function toString(o: any): string {
	if (o === null)
		return "null"
	if (o === undefined)
		return "undefined"
	if (Array.isArray(o)) {
		if (o.length === 0) return "[]"
		let r = `[${prettyPrint(o[0])}`
		for (let x of view(o, 1, o.length))
			r += `, ${prettyPrint(x)}`
		return `${r}]`
	}
	if (typeof o === "object") {
		let entries = Object.entries(o)
		if (entries.length === 0) return "{}"
		let r = `{ ${entries[0][0]}: ${prettyPrint(entries[0][1])}`
		for (let [key, value] of view(entries, 1))
			r += `, ${key}: ${prettyPrint(value)}`
		return `${r} }`
	}
	return o.toString()
}

export function write(...os: any[]): void {
	console.log(os.map(toString).join(" "))
}

export function dbg<A>(o: A): A {
	write(o)
	return o
}

export function unexpectedMatch(o: any): never {
	fail(`unexpected variant: ${prettyPrint(o)}`)
}

export function nonExhaustiveMatch(o: any): never {
	fail(`unhandled variant: ${prettyPrint(o)}`)
}


export function deepEqual<A>(x: A, y: A): boolean {
	if (x === y) return true
	if (typeof2(x) !== typeof2(y)) return false

	if (Array.isArray(x))
		return zip(x, y as any[]).every(([a, b]) => deepEqual(a, b))
	return false
}

export type ArrayMap<A> = A[]

export interface ObjectMap<A> { [k: string]: A | undefined }

export function mapNew<A>(): ObjectMap<A> {
	return Object.create(null)
}

export function mapMake<A>(props: object): ObjectMap<A> {
	return Object.setPrototypeOf(props, null)
}

export function mapIsEmpty<A>(o: ObjectMap<A>): boolean {
	for (let _ in o)
		return false
	return true
}

export function mapHasKey<A>(o: ObjectMap<A>, key: string | number): boolean {
	return Object.hasOwn(o, key)
}

export function mapInsert<A>(
		o: ObjectMap<A>, key: string | number, value: A): void {
	assert(["string","number"].includes(typeof key))
	assert(!mapHasKey(o, key), `key already present: ${key}`)
	o[key] = value
}

export function mapInsertIfNotPresent<A>(
		o: ObjectMap<A>, key: string | number, value: A): void {
	assert(["string","number"].includes(typeof key))
	if (!mapHasKey(o, key)) o[key] = value
}

export function mapInsertIfNotPresentP<A>(
		o: ObjectMap<A>, key: string | number, producer: () => A): A {
	assert(["string","number"].includes(typeof key))
	let value = mapGetOrUndefined(o, key)
	if (value !== undefined) return value
	return o[key] = producer()
}

export function mapSet<A>(o: ObjectMap<A>, key: string | number, value: A): void {
	assert(["string","number"].includes(typeof key))
	o[key] = value
}

export function mapGet<A>(o: ObjectMap<A>, key: string | number): A {
	let value = mapGetOrUndefined(o, key)
	if (value === undefined) fail(`key not present: ${key}`)
	return value
}

export function mapGetOrUndefined<A>(o: ObjectMap<A>, key: string | number
): A | undefined {
	return o[key]
}

export function mapRemove<A>(o: ObjectMap<A>, key: string | number): void {
	assert(mapHasKey(o, key), `key not present: ${key}`)
	delete o[key]
}

export function mapClone<A>(o: ObjectMap<A>): ObjectMap<A> {
	return mapMake({ ...o })
}

// Returns the other argment if one of arguments is empty map
export function mapUnion<A>(o1: ObjectMap<A>, o2: ObjectMap<A>): ObjectMap<A> {
	if (mapIsEmpty(o1))
		return o2
	if (mapIsEmpty(o2))
		return o1
	return mapMake({ ...o1, ...o2 })
}

export function mapFromEntries<A>(es: Iterable<[string, A]>): ObjectMap<A> {
	return Object.fromEntries(es)
}

// Generator with for...in inside would still allocate an intermediate array
// with keys, probably not faster
export function mapKeys<A>(o: ObjectMap<A>): string[] {
	return Object.keys(o)
}

export function mapValues<A>(o: ObjectMap<A>): A[] {
	return Object.values(o) as any
}

export function mapEntries<A>(o: ObjectMap<A>): [string, A][] {
	return Object.entries(o) as any
}

export function mapSize<A>(o: ObjectMap<A>): number {
	let size = 0
	for (let _ in o) size++
	return size
}

// create a projection of a map that has all same entries with
// values filtered and transformed by f
// export function mapFilterMapProjection<A, B>(o: ObjectMap<A>, f: (name: string, code: A) => B | null): ObjectMap<B> {
//   return new Proxy(o, {
//     get(target, key: string, _receiver): B | undefined {
//       let value = Reflect.get(target, key)
//       if (value === undefined) return undefined
//       let out = f(key, value)
//       if (out === null) fail(key + " is nullish")
//       return out
//     },

//     ownKeys(target): string[] {
//       return [...filterMap(Object.entries(target), ([k,v])=>f(k,v)===null?null:k)]
//     }
//   }) as any
// }

export function mapMap<A, B>(
	o: ObjectMap<A>, f: (k: string, v: A) => B): ObjectMap<B> {
	let out: ObjectMap<B> = mapNew()
	for (let k in o)
		out[k] = f(k, o[k]!)
	return out
}

export interface ObjectSet{ [k: string]: any }

export function setSet(o: ObjectSet, key: string | number): void {
	mapSet(o, key, null)
}

export function setContains(o: ObjectSet, key: string): boolean {
	return mapHasKey(o, key)
}

export function setMapKey<A>(o: ObjectSet, f: (_: string) => A): ObjectMap<A> {
	let out: ObjectMap<A> = mapNew()
	for (let k in o) {
		out[k] = f(k)
	}
	return out
}

export function setProjectFromMap<A>(o: ObjectMap<A>): ObjectSet {
	return o
}

export enum Dexterity { Left, Right }
export function flipHands(dex: Dexterity): Dexterity {
	return dex === Dexterity.Left ? Dexterity.Right : Dexterity.Left
}

// Synchronous queue that may request a new element through a generator
export class Pakulikha<A> {
	q: A | null

	constructor() {
		this.q = null
	}
	send(x: A): void {
		assert(this.q === null)
		this.q = x
	}
	*recv(): Generator<undefined, A | null> {
		if (this.q === null) yield
		let ret = this.q
		this.q = null
		return ret
	}
}

export function nextLast<A, TReturn, Next>(
	g: Generator<A, TReturn, Next>, ...value: [] | [Next]): TReturn {
	let iteratorResult = g.next(...value)
	if (iteratorResult.done === undefined || !iteratorResult.done)
		fail("expected last")
	return iteratorResult.value
}

export function getOne<A, TReturn, Next>(
	g: Generator<A, TReturn, Next>, ...value: [] | [Next]): A {
	let iteratorResult = g.next(...value)
	if (iteratorResult.done === undefined || iteratorResult.done)
		fail("expected value")
	return iteratorResult.value
}



export function unSingleton<A>(xs: A[]): A {
	assertDeepEq(xs.length, 1)
	return xs[0]
}

export function first<A>(xs: ArrayLike<A>): A {
	assert(xs.length > 0, "array is empty")
	return xs[0]
}

export function last<A>(xs: ArrayLike<A>): A {
	assert(xs.length > 0, "array is empty")
	return xs[xs.length-1]
}

export function indices<A>(xs: A[]): Generator<number> {
	return range(xs.length)
}

export function count<A>(xs: Iterable<A>, y: A): number {
	let c = 0
	for (let x of xs) if (x === y) c++
	return c
}

// Methods of IteratorObject:
// chunks, drop, every, filter, find, flatMap, forEach, includes, join, map,
// reduce, some, take, toArray, windows
//
// Prefer custom generator functions with array input if your input is
// array/string, rather than iterator.
export function iter<A>(i: A[]): IteratorObject<A> {
	return i[Symbol.iterator]()
}

export function iterS(i: string): IteratorObject<string> {
	return i[Symbol.iterator]()
}

export function* view<A>(
	xs: ArrayLike<A>, from: number, to = xs.length, step = 1): Generator<A> {
	for (let i of range(from, to, step)) yield xs[i]
}

export function* zip<A, B>(xs: A[], ys: B[]): Generator<[A, B]> {
	for (let i of range(assertDeepEq(xs.length, ys.length))) yield [xs[i], ys[i]]
}

export function* enumerate<A>(i: Iterable<A>): Generator<[number, A]> {
	let index = 0
	for (let x of i)
		yield [index++, x]
}

export function* enumerateArray<A>(
		xs: A[], from: number): Generator<[number, A]> {
	for (let i = from; i < xs.length; i++)
		yield [i, xs[i]]
}

export function mkArray<A>(length: number, x: A): A[] {
	return Array(length).fill(x)
}

export function findUniqueIndex<A>(
		xs: A[], f: (_: A) => boolean, from = 0): number {
	let ri = -1
	for (let [i, x] of enumerateArray(xs, from))
		if (f(x)) {
			ri = i
			break
		}
	if (ri === -1)
		return ri
	for (let x of view(xs, ri + 1))
		if (f(x)) fail("not unique")
	return ri
}

export function find<A>(i: Iterable<A>, f: (_: A) => boolean): A | null {
	for (let x of i)
		if (f(x))
			return x
	return null
}

export function indexOf<A>(i: Iterable<A>, x: A): number {
	for (let [ix, y] of enumerate(i))
		if (y === x) return ix
	return -1
}

export function some<A>(i: Iterable<A>, f: (_: A) => boolean): boolean {
	for (let x of i) if (f(x)) return true
	return false
}

export function every<A>(i: Iterable<A>, f: (_: A) => boolean): boolean {
	for (let x of i) if (!f(x)) return false
	return true
}

export function* chain<A>(...i: Iterable<A>[]): Generator<A> {
	for (let j of i) yield* j
}

export function* map<A, B>(i: Iterable<A>, f: (_: A) => B): Generator<B> {
	for (let x of i) yield f(x)
}

export function* filter<A>(i: Iterable<A>, f: (_: A) => boolean): Generator<A> {
	for (let x of i) if (f(x)) yield x
}

export function* filterMap<A, B>(
		i: Iterable<A>, f: (_: A) => B | null): Generator<B> {
	for (let x of i) {
		let y = f(x)
		if (y !== null) yield y
	}
}

export function foldl<A, B>(i: Iterable<B>, s: A, c: (_: A, _0: B) => A): A {
	for (let x of i) s = c(s, x)
	return s
}

export function join(i: string[], sep=", "): string {
	return i.join(sep)
}

export function joinS(i: IteratorObject<string>, sep=", "): string {
	// todo: change to i.join(sep) when ES2027 becomes available in Deno and
	// typescript, not just Bun
	return i.toArray().join(sep)
}

export function* flatMap<A, B>(i: Iterable<A>, f: (_: A) => Iterable<B>): Generator<B> {
	for (let x of i) yield* f(x)
}

export function mapInPlace(xs: any[], f: (_: any) => any): void {
	for (let i of indices(xs))
		xs[i] = f(xs[i])
}


export function* exceptionCauses(e: Error): Generator<Error> {
	yield e
	for (let c: any = e.cause; c !== undefined; c = c.cause) {
		if (!(c instanceof Error)) fail("expected an `Error` instance")
		yield c
	}
}

// 12345 -> 0.12345
export function makeFraction(x: number /*integer*/): number {
	if (x === 0) return 0.0
	let numDigits = Math.floor(Math.log10(x)) + 1
	let scaled = Math.pow(10, numDigits)
	return x / scaled
}

// truncate decimal part to fixed number of digits or scientific notation
export function toFixed(x: number, digitCount: number): string {
	let s = x.toString()
	// JS sometimes toStrings number to scientific notation
	if (s.includes('e')) return s
	let i = s.indexOf('.')
	if (i === -1) return s
	return s.slice(0, i + digitCount + 1);
}

export class LateInit<T> {
	constructor(private value: T | null = null) {}

	isSet(): boolean {
		return this.value !== null
	}

	get(): T {
		if (this.value === null)
			fail("value not set yet")
		return this.value
	}

	set(value: T): void {
		if (this.value !== null)
			fail("value already set")
		this.value = value
	}

	setIfUnsetThen(value: ()=>T): void {
		this.value ??= value()
	}
}

export class Lazy<A> {
	x: A | null = null
	constructor(private xP: () => A) { }

	get(): A {
		let x = this.x
		if (x !== null)
			return x
		return this.x = this.xP()
	}
}

export class Fuel {
	constructor(private x: number = 3000) {}

	step(): void {
		if (--this.x === 0) fail("all out of fuel")
	}
}

export function indirectEval(s: string): any {
	let eval_ = eval
	return eval_(s)
}

// great stuff right here
export const GeneratorFunction: any =
	function* (): Generator<never> {}.constructor