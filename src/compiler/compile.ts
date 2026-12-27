import { Buffer } from 'node:buffer'
import { basename, join } from 'node:path'

import { any, assert, assertDeepEq, assertNonNull, chain, first, GeneratorFunction, map, mapEntries, mapFromEntries, mapGet, mapHasKey, mapInsert, mapKeys, mapNew, mapValues, nextLast, nonExhaustiveMatch, type ObjectMap, type ObjectSet, prettyPrint, range, setContains, setMapKey, setSet, toFixed, toString, unexpectedMatch, unSingleton, write } from './util.ts'

import { fail } from 'node:assert/strict'
import { toposort } from './algorithms.ts'
import { codegen, rootCodegen } from './codegen.ts'
import { tyck, type TyckResultN } from './huk.ts'
import { foldDirectory } from './node-util.ts'
import { type Digest, digestAlgorithm, digestTiming, getFile, QueryCache } from './query-cache.ts'
import { InstrTag, parse, type Span, type Toplevel, ToplevelTag, type TypeExpr } from './syntax.ts'

let normalizationCount: number = 0

export class CompileError extends Error {
	constructor(public span: Span, public log: string = "", message?: string,
		options?: ErrorOptions) {
		super(message, options)
	}
}

export type OsFile = { path: string, text: string }

export type PackageSource = { name: string, rootMod: Module }
export type Module = { path: string, entries: ObjectMap<ModuleEntry> }
export type ModuleEntry =
	| { tag: "file", path: string, text: string }
	| { tag: "module", path: string, mod: Module }

export type SymbolToItemDigest = ObjectMap<Digest<Toplevel>>

export async function readPackageSourceFromFs(rootPath: string): Promise<PackageSource> {
	let name = basename(rootPath)
	let rootMod = await foldDirectory<Module>(rootPath, (dirPath, files, directories) => {
		let files1: Iterable<[string, ModuleEntry]> = map(files, ([path, name, text]) => [name, {
			tag: "file",
			path,
			text
		}])
		let directories1: Iterable<[string, ModuleEntry]> = map(directories, ([path, name, mod]) => [name, {
			tag: "module",
			path,
			mod
		}])
		return { path: dirPath, entries: mapFromEntries(chain(files1, directories1)) }
	})
	return { name, rootMod }
}

export function resolveModPath(
		packageNameToPath: ObjectMap<string>, pkgName: string, subPath: string
): string {
	return join(mapGet(packageNameToPath, pkgName), subPath)
}

export class Compiler {
private logs: string[] = []
private qc: QueryCache
private pathToFileDigest: ObjectMap<Digest<OsFile>> = mapNew()
private pathToModuleFileDs: ObjectMap<Digest<OsFile>[]> = mapNew()
private packageNameToPath: ObjectMap<string> = mapNew()

constructor(
	private src: PackageSource,
	private logging: boolean) {
		function go(m: Module,
			pathToFileDigest: ObjectMap<Digest<OsFile>>,
			pathToModuleFileDs: ObjectMap<Digest<OsFile>[]>,
			insertFile: (entry: OsFile) => Digest<OsFile>,
): void {
			let moduleFileDs: Digest<OsFile>[] = []
			for (let entry of mapValues(m.entries)) {
				if (entry.tag === "module")
					go(entry.mod, pathToFileDigest, pathToModuleFileDs, insertFile)
				if (entry.tag !== "file") unexpectedMatch(entry.tag)

				// File digest depends on path as file analysis is dependent on its path
				// since it defines what names are available and is used in error messages
				let fileD = insertFile({ path: entry.path, text: entry.text })
				mapInsert(pathToFileDigest, entry.path, fileD)
				moduleFileDs.push(fileD)
			}
			mapInsert(pathToModuleFileDs, m.path, moduleFileDs)
		}

		this.qc = new QueryCache([
				"preparse",
				"resolve-imports",
				"parse-from",
				"parse",
				"assert-infix-import-acyclicity",
				"get-toplevel-symbols",
				"get-module-exported-symbols",
				"get-item-new-globals",
				"get-unbound-fixtures",
				"normalize",
				"tyck",
				// "codegen",
			],
			[
				"file",
				"item",
				"symbol-to-item-digest",
			],
		)

		let insertFile = (entry: OsFile) =>
			this.qc.casAdd("file", entry, entry.path)
		go(src.rootMod, this.pathToFileDigest, this.pathToModuleFileDs, insertFile)

		mapInsert(this.packageNameToPath, src.name, src.rootMod.path)
	}

log(...xs: any[]): void {
	if (!this.logging) return
	write(...xs)
	for (let x of xs) this.logs.push(toString(x), " ")
	this.logs.push("\n\n")
}

private reportError(e: CompileError): void {
	if (this.logging) write(e.log)

	let { path, text } = getFile(this.qc, e.span.fileD)
	let offset = e.span.offset

	let tabsize = 2
	let tab = ' '.repeat(tabsize)

	let lineNumber = 1
	for (let i of range(offset)) if (text[i] === "\n") lineNumber++
	let lineNumberString = `${lineNumber} | `

	// line begins after either line feed or -1
	let lineStart = text.lastIndexOf("\n", offset) + 1
	let lineEnd = text.indexOf("\n", offset)
	if (lineEnd === -1) lineEnd = text.length

	let unformattedLine = text.substring(lineStart, lineEnd)
	let formattedLine = unformattedLine.replaceAll('\t', tab)
	formattedLine = `\n${lineNumberString}${formattedLine}`

	// Count characters in line prefix. Tabs count for `tabsize` characters
	let charOffset = offset - lineStart
	let cellOffset = 0
	for (let x of unformattedLine.substring(0, charOffset))
		cellOffset += x === '\t' ? tabsize : 1
	let underLinePrefix = ' '.repeat(lineNumberString.length + cellOffset)
	let fileCrumb = path
	let underline = `${underLinePrefix}^ (in '${fileCrumb}')`

	write(`${formattedLine}
${underline}
CompileError: ${e.message}
Caused by:\n`)
}

compile(): string {
	try {
		let itemDs: Digest<Toplevel>[] = []

		// todo: make typechecking and codegen pure and independent of processing
		// order. In final target code concatenation order matters for let
		// definitions because they execute top down.
		let fileDs = mapEntries(this.pathToFileDigest)
		fileDs.sort((x, y) => x[0] < y[0] ? -1 : 1)
		// todo: nested modules
		for (let [_path, file] of fileDs) {
			let [toplevels, _hereInfixExports] =
				parse(this.qc, this.packageNameToPath, this.pathToFileDigest, file)
			itemDs.push(...toplevels)
		}

		let symbolToItemDigest: SymbolToItemDigest = mapNew()
		for (let itemD of itemDs) {
			for (let symbol of getToplevelSymbols(this.qc, itemD))
				mapInsert(symbolToItemDigest, symbol, itemD)
		}
		let symbolToItemDigestD =
			this.qc.casAdd("symbol-to-item-digest", symbolToItemDigest)

		// todo: use return value
		// todo: nested modules
		getModuleExportedSymbols(this.qc, this.src.rootMod.path, fileDs.map(x=>x[1]), this.packageNameToPath, this.pathToFileDigest)

		// Typecheck all
		// key is Item Digest
		let tyckResults: ObjectMap<TyckResultN> = mapNew()
		for (let itemD of itemDs) {
			let tyckResult = tyck(this.qc, symbolToItemDigestD, itemD)
			mapInsert(tyckResults, itemD, tyckResult)
		}

		// Generate code for all
		// Sort items so that item's runtime dependecies come before it in
		// generated code
		let globalSymbols: ObjectSet = mapNew()
		let cgss: ObjectMap<string>[] = []
		let codegenEdges = (itemD: Digest<Toplevel>) => {
			let tyckResult = mapGet(tyckResults, itemD)
			if (tyckResult === null) return []
			return mapKeys(tyckResult.symbolicDependencies)
				.map(symbol => {
					let dependencyItemDigest = mapGet(symbolToItemDigest, symbol)
					return itemDs.indexOf(dependencyItemDigest)
				})
		}
		for (let itemD of toposort(itemDs, codegenEdges)) {
			let tyckResult = mapGet(tyckResults, itemD)
			if (tyckResult === null) continue

			for (let symbol of getToplevelSymbols(this.qc, itemD))
				setSet(globalSymbols, symbol)

			let cgs = codegen(this.qc,
				globalSymbols, tyckResult.methodSymbolAt, itemD)
			cgss.push(cgs)
		}

		this.log(`normalizations count: ${normalizationCount}`)
		this.log(`${digestAlgorithm} hashing time:`, toFixed(digestTiming, 2), `ms`)
		this.log(this.qc.statistics())
		this.log(`cache + CAS serial bytecount:`, Buffer.from(this.qc.dump(), "utf-8").byteLength)
		return rootCodegen(cgss)
	} catch (e) {
		if (!(e instanceof CompileError)) throw e
		this.reportError(e)
		if (e.cause !== undefined) throw e.cause as Error
		throw e
	}
}
}

// Symbols introduced by an item
function getToplevelSymbols0(qc: QueryCache, itemD: Digest<Toplevel>
): string[] {
	let item: Toplevel = qc.casGet("item", itemD)
	switch (item.tag) {
	case ToplevelTag.axiom:
		return [item.name]
	case ToplevelTag.cls: {
		let symbol = item.name
		let symbols = [symbol, `${symbol}ᐅelim`]
		for (let cons of item.conss)
			symbols.push(`${symbol}ᐅ${cons.name}`)
		return symbols
	}
	case ToplevelTag._let:
		return [item.name]
	case ToplevelTag.fun: {
		if (!item.isMethod)
			return [item.name]
		assert(item.bs.length >= 1, "methods shall have at least one parameter")

		let annotation = item.bs[0].type.arena
		let className: string
		switch (annotation[0].tag) { // oxlint-disable-line
		case InstrTag.use:
			className = annotation[0].name
			break
		case InstrTag.app:
			assert(annotation[1].tag===InstrTag.use,
				"1st parameter of a method shall be a class")
			className = any(annotation[1]).name
			break
		default:
			fail("1st parameter of a method shall be a class")
		}
		return [`${className}ᐅ${item.name}`]
	}
	case ToplevelTag.typeexpr:
		fail("type expression cannot have toplevel symbols")
	case ToplevelTag.infixdecl:
		return []
	default:
		nonExhaustiveMatch(item satisfies never)
	}
}

export function getToplevelSymbols(qc: QueryCache, itemD: Digest<Toplevel>
): string[] {
	// Digest already available. Collapse ['hash'] to 'hash' and skip secondary rehashing.
	return qc.getOrComputeWithDigestsUnsafe(
		"get-toplevel-symbols", [itemD], getToplevelSymbols0)
}

export function getToplevelSymbol(qc: QueryCache, itemD: Digest<Toplevel>
): string {
	return unSingleton(getToplevelSymbols(qc, itemD))
}

function getModuleExportedSymbols0(
	qc: QueryCache, modulePath: string, moduleFileDs: Digest<OsFile>[],
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<OsFile>>
): string[] {
	let symbols: ObjectSet = mapNew()

	for (let mfD of moduleFileDs) {
		let [ts, _infixExports] =
			parse(qc, packageNameToPath, pathToFileDigest, mfD)
		for (let t of ts)
			for (let s of getToplevelSymbols(qc, t))
				// We index into the set twice: once to check presence and another to add key if not present. Even JS set cannot fuse these into one.
				if (setContains(symbols, s))
					fail(`Symbol "${s}" already declared in "${modulePath}`)
				else
					setSet(symbols, s)
	}

	return mapKeys(symbols)
}

export function getModuleExportedSymbols(
	qc: QueryCache, modulePath: string, moduleFileDs: Digest<OsFile>[],
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<OsFile>>
): string[] {
	return qc.getOrCompute("get-module-exported-symbols", [modulePath,moduleFileDs, packageNameToPath, pathToFileDigest], getModuleExportedSymbols0)
}

// === Welcome to the JIT zone ===

function generatorFlavoredKCombinator<A>(x: A): (_: any) => Generator<never, A, any> {
	return function*(_: any): Generator<never, A, any> {
		return x
	}
}

// Give it a global object to get resulting fixture value
type UnboundFixture = (_fixtures_: ObjectMap<any>) => Generator<never, any, any>

export function jitCompileGeneratorStrict(params: string[], code: string): Function {
	return new GeneratorFunction(...params, `  "use strict";\n${code}`)
}

// Codegen and JIT compile an item into a function parametrized by global object _fixtures_.
function jitCompileItem(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>,
		itemD: Digest<Toplevel>, result: ObjectMap<UnboundFixture>): void {
	let item: Toplevel = qc.casGet("item", itemD)
	switch (item.tag) {
	case ToplevelTag.axiom:
		return
	case ToplevelTag.cls:
	case ToplevelTag._let:
	case ToplevelTag.fun: {
		let tyckResult = assertNonNull(tyck(qc, symbolToItemDigestD, itemD))
		let dependencySymbols = tyckResult.symbolicDependencies

		// todo: codegen can pull set of dependency symbols itself by calling tyck
		let codes = codegen(qc, dependencySymbols, tyckResult.methodSymbolAt, itemD)
		for (let [symbol, code] of mapEntries(codes)) {
			mapInsert(result, symbol, jitCompileGeneratorStrict(["_fixtures_"], code))
		}
		return
	}
	case ToplevelTag.typeexpr:
	case ToplevelTag.infixdecl:
		unexpectedMatch(item)
	default:
		nonExhaustiveMatch(item satisfies never)
	}
}

// Literal values or executable functions for item types that are not codgened,
// but still used as fixtures.
function getItemNativeCode(qc: QueryCache,
		itemD: Digest<Toplevel>, result: ObjectMap<UnboundFixture>): void {
	let item: Toplevel = qc.casGet("item", itemD)
	switch (item.tag) {
	case ToplevelTag.axiom: {
		let symbol = getToplevelSymbol(qc, itemD)
		let value = item.gs.length===0
			? {tag:"cons", fullName:symbol, args:[]}
			: function*(...xs: any[]): Iterable<never> {
				return {tag:"cons", fullName:symbol, args:xs}
			}
		mapInsert(result, symbol, generatorFlavoredKCombinator(value))
		return
	}
	case ToplevelTag.cls: {
		let symbol = first(getToplevelSymbols(qc, itemD))
		let value = item.gs.length===0
			? {tag:"cons", fullName:symbol, args:[]}
			: function*(...xs: any[]): Iterable<never> {
				return {tag:"cons", fullName:symbol, args:xs}
			}
		mapInsert(result, symbol, generatorFlavoredKCombinator(value))
		// for (let c of item.conss) {
		//   let name = symbol+"ᐅ"+c.name
		//   mapInsert(result, name,
		//     function*(...args: any[]): Iterable<never> {
		//       let entries = args.map((arg,i)=>["_"+i,arg])
		//       entries.push(["tag", Symbol.for(c.name)])
		//       return Object.fromEntries(entries)
		//     }
		//   )
		// }
		return
	}
	case ToplevelTag._let:
	case ToplevelTag.fun:
		return
	case ToplevelTag.typeexpr:
	case ToplevelTag.infixdecl:
		unexpectedMatch(item)
	default:
		nonExhaustiveMatch(item satisfies never)
	}
}

function getItemUnboundFixtures0(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): ObjectMap<UnboundFixture> {
	// Most items can be codegened and jit compiled to get corresponding fixtures.
	// Some items have no codegen output and use a js-native interpreter.
	// Others do both, so we collect results together.
	let result: ObjectMap<UnboundFixture> = mapNew()
	getItemNativeCode(qc, itemD, result)
	jitCompileItem(qc, symbolToItemDigestD, itemD, result)
	return result
}

function getItemUnboundFixtures(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): ObjectMap<UnboundFixture> {
	return qc.getOrComputeWithDigestsUnsafe(
		"get-unbound-fixtures", [symbolToItemDigestD, itemD], getItemUnboundFixtures0)
}

function getSymbolUnboundFixture(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, symbol: string
): UnboundFixture {
	let symbolToItemDigest =
		qc.casGet<SymbolToItemDigest>("symbol-to-item-digest", symbolToItemDigestD)
	let itemD = mapGet(symbolToItemDigest, symbol)
	let ubFixtures = getItemUnboundFixtures(qc, symbolToItemDigestD, itemD)
	return mapGet(ubFixtures, symbol)
}

export function getSymbolFixture(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, symbol: string): any {
	let symbolToItemDigest =
		qc.casGet<SymbolToItemDigest>("symbol-to-item-digest", symbolToItemDigestD)
	let _fixtures_ = mapNew()
	// Traverse transitive closure
	function traverse(symbol1: string): void {
		let itemD1 = mapGet(symbolToItemDigest, symbol1)
		let tyckResult = assertNonNull(tyck(qc, symbolToItemDigestD, itemD1))

		for (let symbol2 of mapKeys(tyckResult.symbolicDependencies)) {
			if (mapHasKey(_fixtures_, symbol2)) continue

			// Most items want their dependencies to already be in _fixtures_ before
			// the UnboundFixture is applied to _fixtures_.
			//
			// `ToplevelTag.fun` kind is an exception.
			// Its UnboundFixture can (I) and should (II) be added to _fixtures_
			// before traversing dependencies.
			// (I) because its js expression is just a generator function literal.
			// It does not run body which requires dependencies.
			// (II) because a function may have itself in transitive
			// `symbolicDependencies` if it's self-recursive or belongs to a larger
			// mutually recursive call graph.

			// Choose whether to traverse before and after adding fixture.
			let item2 = qc.casGet<Toplevel>(
				"item", mapGet(symbolToItemDigest, symbol2))
			if (item2.tag !== ToplevelTag.fun) {
				traverse(symbol2)
			}

			let ubFixture2 =
				getSymbolUnboundFixture(qc, symbolToItemDigestD, symbol2)
			mapInsert(_fixtures_, symbol2, nextLast(ubFixture2(_fixtures_)))

			if (item2.tag === ToplevelTag.fun) {
				traverse(symbol2)
			}
		}
	}

	traverse(symbol)
	let ubFixture = getSymbolUnboundFixture(qc, symbolToItemDigestD, symbol)
	return nextLast(ubFixture(_fixtures_))
}

// Normalize a type expression to fixture value.
function normalize0(qc: QueryCache,
	symbolToItemDigestD: Digest<SymbolToItemDigest>, tyExprD: Digest<Toplevel>
): any {
	normalizationCount++
	let tyExpr = qc.casGet<TypeExpr>("item", tyExprD)
	assertDeepEq(tyExpr.tag, ToplevelTag.typeexpr)

	try {
	let tyckResult = assertNonNull(tyck(qc, symbolToItemDigestD, tyExprD))

	// Prepare global _fixtures_ object
	let _fixtures_ = setMapKey(tyckResult.symbolicDependencies, s =>
		getSymbolFixture(qc, symbolToItemDigestD, s))
	for (let x of assertNonNull(tyExpr.ctx)) {
		if (x.tag === "uni")
			_fixtures_[x.name] = { tag: "use", name: x.name}
	}

	let cgs = codegen(qc, _fixtures_, tyckResult.methodSymbolAt, tyExprD)
	assertDeepEq(mapKeys(cgs), ["_"])
	let obj = `  "use strict";\n${cgs["_"]}`
	// write(`Normalization №${normalizationCount} Obj:\n${cgs._}\n`)

	try {
		let g = new GeneratorFunction("_fixtures_", obj)(_fixtures_)
		let normalized = nextLast(g)
		return normalized
	} catch (e) {
		let log = `Env: ${prettyPrint(_fixtures_)}\n` +
			`Obj: function*(_fixtures_) {\n${obj}\n}`
		throw new CompileError(tyExpr.span, log, undefined, { cause: e })
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(tyExpr.span, undefined, undefined, { cause: e })
	}
}

export function normalize(qc: QueryCache,
	symbolToItemDigestD: Digest<SymbolToItemDigest>, tyExprD: Digest<Toplevel>
): any {
	return qc.getOrComputeWithDigestsUnsafe(
		"normalize", [symbolToItemDigestD, tyExprD], normalize0)
}