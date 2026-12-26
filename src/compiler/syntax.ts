import { assert, assertDeepEq, assertDefined, assertNonNull, chain, every, first, Fuel, last, makeFraction, mapGet, mapInPlace, mapValues, nonExhaustiveMatch, range, toString, unexpectedMatch, unSingleton, view, type ObjectMap } from './util.ts'

import { fail } from 'node:assert/strict'
import { findCycle, findShortestCycle } from './algorithms.ts'
import { mangle } from './codegen.ts'
import { CompileError, resolveModPath, type OsFile } from './compile.ts'
import type { CtxItem } from './huk.ts'
import { getFile, type Digest, type QueryCache } from './query-cache.ts'

function isPrefix(s: string, i: number, w: string): boolean {
	if (w.length > s.length - i) return false
	for (let j = 0; j < w.length; j++)
		if (s[i + j] !== w[j]) return false
	return true
}

function unsignalNaN(x: HyperReal, message: string): number {
	if (x === signalingNan) fail(message)
	return x
}

const identAnlautRule = /[a-zA-Z\-]/v
const identInlautRule = /[a-zA-Z0-9\/\-]/v

// let infixOperatorAnlautRule =
//   /[\p{General_Category=Symbol}\p{General_Category=Punctuation}]/u
const infixOperatorInlautRule = /\S/v
// let infixOperatorAuslautRule = infixOperatorAnlautRule

const pathInlautRule = /[a-zA-Z0-9\-\/.]/v

export const signalingNan = Symbol("signaling-NaN")
export type HyperReal = number | typeof signalingNan

export type InfixDecl = {
	opSequence: string,
	associativity: string,
	strength: HyperReal,
	isMethod: boolean,
	replacement: string
}

export type Field = { name: string, type: TypeExpr }
export type Constructor = { name: string, fields: Field[] }

export type Annotation = { name: string, text: string }
export type Binding = { name: string, type: TypeExpr }

export type Span = { fileD: Digest<OsFile>, offset: number }

export function mkSpan(item: Toplevel, offset: number): Span {
	return { ...item.span, offset }
}

// A Toplevel is the syntactic part of an Item data structure
export namespace ToplevelTag {
	export const typeexpr = Symbol("type-expr")
	export const axiom = Symbol("axiom")
	export const cls = Symbol("cls")
	export const _let = Symbol("let")
	export const fun = Symbol("fun")
	export const infixdecl = Symbol("infix-decl")
}

export type TypeExpr =
	// Normalization function sneaks outer typechecking context through `ctx`
	// into TypeExpr typechecking and codegen
	{ tag: typeof ToplevelTag.typeexpr, span: Span, arena: Instr[],
		ctx: CtxItem[] | null
	 }
export type Toplevel =
	| TypeExpr
	| { tag: typeof ToplevelTag.axiom, span: Span,
		name: string, gs: string[] }
	| { tag: typeof ToplevelTag.cls, span: Span,
		name: string, gs: string[], conss: Constructor[] }
	| { tag: typeof ToplevelTag._let, span: Span,
		name: string, retT: TypeExpr, arena: Instr[] }
	| { tag: typeof ToplevelTag.fun, span: Span,
		isMethod: boolean, name: string, gs: string[], bs: Binding[],
		retT: TypeExpr, annots: Annotation[], arena: Instr[] }
	| { tag: typeof ToplevelTag.infixdecl, span: Span } & InfixDecl

export namespace InstrTag {
	export const int = Symbol("int")
	export const strlit = Symbol("strlit")
	export const native = Symbol("native")
	export const use = Symbol("use")
	export const app = Symbol("app")
	export const endapp = Symbol("endapp")
	export const lam = Symbol("lam")
	export const array = Symbol("array")
	export const endarray = Symbol("endarray")

	export const any = Symbol("any")
	export const arrow = Symbol("arrow")
	export const endarrow = Symbol("endarrow")
}

export type Instr =
	| { tag: typeof InstrTag.int, span: number, data: number }
	| { tag: typeof InstrTag.strlit, span: number, data: string }
	| { tag: typeof InstrTag.native, span: number, code: string }
	| { tag: typeof InstrTag.use, span: number, name: string }
	| { tag: typeof InstrTag.app, span: number, metName: string | null }
	| { tag: typeof InstrTag.endapp, span: number }
	| { tag: typeof InstrTag.lam, span: number, ps: string[] }
	| { tag: typeof InstrTag.array, span: number }
	| { tag: typeof InstrTag.endarray, span: number }

	| { tag: typeof InstrTag.any, span: number }
	| { tag: typeof InstrTag.arrow, span: number }
	| { tag: typeof InstrTag.endarrow, span: number }

// All public methods consume `this`, rendering its state unspecified.
// Assuming that, they are purely functional.
//
// Only case of non-consumption is illustrated by this equivalence
// let s = new Syntax(file, text, importedInfixes, offset)
// let rpp = s.preparse()
// let rp = s.parse()
// is equivalent to
// let rpp = new Syntax(file, text, importedInfixes, offset).preparse()
// let rp = new Syntax(file, text, importedInfixes, rpp.offset).parse()
export class Syntax {
private exportedInfixes: InfixDecl[] = []

constructor(
	private fileD: Digest<OsFile>,
	private s: string,
	private importedInfixes: InfixDecl[],
	private i: number
) {}

private mkSpan(offset: number): Span {
	return { fileD: this.fileD, offset }
}

private notPastEof(): boolean {
	return this.i < this.s.length
}

private checkInvariant(): void {
	assert(this.notPastEof(), "i out of bounds")
}

private peekWord(w: string): boolean {
	return isPrefix(this.s, this.i, w)
}

private tryWordNoWhitespace(w: string): boolean {
	if (!this.peekWord(w)) return false
	this.i += w.length
	return true
}

private tryWord(w: string): boolean {
	let b = this.tryWordNoWhitespace(w)
	if (!b) return false
	this.tryWhitespace()
	return true
}

private assertWord(w: string): void {
	if (!this.tryWord(w)) fail(`expected "${w}"`)
}

private peekChar(): string {
	this.checkInvariant()
	return this.s[this.i]
}

private char(): string {
	this.checkInvariant()
	return this.s[this.i++]
}

private tryComment(): void {
	for (;;) {
	if (this.tryWord("#{")) {
		while (this.notPastEof() && this.peekChar() !== '}') {
			if (this.peekChar() === '#')
				this.tryComment()
			else
				this.i++
		}
		this.i++
	} else if (this.tryWord("#")) {
		while (this.notPastEof() && this.peekChar() !== '\n') this.i++
		this.i++
	} else break
	}
}

private tryWhitespace(): void {
	while (this.notPastEof()) {
		this.tryComment()
		if (/\s/v.test(this.peekChar())) {
			this.i++
			continue
		}
		break
	}
}

private uintNoWhiteSpace(): number | null {
	if (!/[0-9]/v.test(this.peekChar())) return null
	let n = 0
	do {
		n *= 10
		n += parseInt(this.char(), 10)
	} while (this.notPastEof() && /[0-9]/v.test(this.peekChar()))
	return n
}

private uint(): number | null {
	let n = this.uintNoWhiteSpace()
	this.tryWhitespace()
	return n
}

// parses a double-precision floating-point number
private ieee754(): HyperReal {
	if (this.tryWord("NaN") || this.tryWord("qNaN"))
		return NaN
	if (this.tryWord("sNaN"))
		return signalingNan

	let sign = this.tryWord("-") ? -1 : 1
	if (this.tryWord("∞"))
		return sign * Infinity
	let int = this.uintNoWhiteSpace() ?? 0
	this.assertWord(".")
	let fraction = this.uint() ?? 0
	return sign * (int + makeFraction(fraction))
}

private charactersWhile(r: RegExp): string {
	let s = ""
	while (this.notPastEof()) {
		let c = this.peekChar()
		if (!r.test(c)) break
		s += c
		this.i++
	}
	this.tryWhitespace()
	return s
}

private ident(anlautRule = identAnlautRule, inlautRule = identInlautRule
): string | null {
	if (!this.notPastEof() ||
		!anlautRule.test(this.peekChar()))
		return null
	let id = this.charactersWhile(inlautRule)
	return mangle(id)
}

private assertIdent(anlautRule = identAnlautRule, inlautRule = identInlautRule
): string {
	return assertNonNull(this.ident(anlautRule, inlautRule), "expected ident")
}

private stringLiteral(end: string): string {
	let s = ""
	while (!this.tryWordNoWhitespace(end))
		s += this.char()
	this.tryWhitespace()
	return s
}

private type(): TypeExpr {
	return {tag: ToplevelTag.typeexpr,
		span: this.mkSpan(this.i),
		arena: this.expr(),
		ctx: null
	}
}

private idents(end: string): string[] {
	let ns = []
	while (!this.tryWord(end))
		ns.push(this.assertIdent())
	return ns
}

private generics(): string[] {
	let gs = []
	while (this.tryWord("'")) {
		gs.push(this.assertIdent())
	}
	return gs
}

private binding(): Binding | null {
	let name = this.ident()
	if (name === null) return null
	this.assertWord(":")
	let type = this.type()
	return { name, type }
}

private bindings(): Binding[] {
	let bs: Binding[] = []
	while (!this.tryWord(")")) {
		bs.push(assertNonNull(this.binding(), "expected a binding"))
	}
	return bs
}

private lambda(outInss: Instr[]): void {
	// assumption: this.notPastEof() && "λ{".includes(this.peekChar())
	let span = this.i
	let isEmbraced = this.char() === "{"
	this.tryWhitespace()
	let ps = this.idents(".")
	outInss.push({tag: InstrTag.lam, span, ps})
	outInss.push(...this.expr())
	if (isEmbraced) this.assertWord("}")
}

private exprNoInfix(): Instr[] {
	// codepoint index of expression start
	let span = this.i
	let insQueue: Instr[] = []
	if (this.tryWord('"')) {
		insQueue.push({tag: InstrTag.strlit, span, data: this.stringLiteral('"')})
	} else if (this.tryWord("native[|")) {
		insQueue.push({tag: InstrTag.native, span, code: this.stringLiteral("|]")})
	} else if ("λ{".includes(this.peekChar())) {
		this.lambda(insQueue)
	} else if (/[0-9]/v.test(this.peekChar())) {
		insQueue.push({tag: InstrTag.int, span, data: assertNonNull(this.uint())})
	} else if (this.tryWord("@[")) {
		insQueue.push({tag: InstrTag.array, span})
		let closingSpan = this.i
		while (!this.tryWord("]")) {
			insQueue.push(...this.expr())
			closingSpan = this.i
		}
		insQueue.push({tag: InstrTag.endarray, span: closingSpan})
	} else if (this.tryWord("(")) {
		let closingSpan = this.i
		let subexprs: [number, Instr[]][] = []
		while (!this.tryWord(")")) {
			subexprs.push([this.i, this.expr()])
			closingSpan = this.i
		}

		// Elaborate (1) to 1
		// Elaborate (1 2 3) to Pair(1 Pair(2 3))
		for (let [seSpan, se] of view(subexprs, 0, subexprs.length - 1)) {
			insQueue.push({tag: InstrTag.app, span: seSpan, metName:null})
			insQueue.push({tag: InstrTag.use, span: seSpan, name:"PairᐅNew"})
			insQueue.push(...se)
		}
		insQueue.push(...last(subexprs)[1])
		for (let _ of range(subexprs.length-1))
			insQueue.push({tag: InstrTag.endapp, span: closingSpan})
	} else if (this.tryWord("@any")) {
		return [{tag: InstrTag.any, span}]
	} else if (this.tryWord("[")) {
		insQueue.push({tag: InstrTag.arrow, span})
		let closingSpan = this.i
		while (!this.tryWord("]")) {
			insQueue.push(...this.expr())
			closingSpan = this.i
		}
		insQueue.push({tag: InstrTag.endarrow, span: closingSpan})
		insQueue.push(...this.expr())
		return insQueue
	} else {
		let name = assertNonNull(this.ident(), "expected expression")
		insQueue.push({tag: InstrTag.use, span, name})
	}

	for (;;) {
	span = this.i

	// try parsing a function application, start with possible method name
	let metName = null
	if (this.tryWord(".")) {
		metName = this.assertIdent()
	}

	if (this.notPastEof() && "(λ{".includes(this.peekChar())) {
		insQueue.unshift({tag: InstrTag.app, span, metName})
		let closingSpan = this.i
		if (this.tryWord("("))
			while (!this.tryWord(")")) {
				insQueue.push(...this.expr())
				closingSpan = this.i
			}

		// lambda arguments allowed after closing parenthesis
		while (this.notPastEof() && "λ{".includes(this.peekChar())) {
			this.lambda(insQueue)
			closingSpan = this.i
		}
		insQueue.push({tag: InstrTag.endapp, span: closingSpan})
		continue
	}

	assert(metName === null, "missing arguments after method name")
	break
	} // end postfix loop
	return insQueue
}

private static shuntingYardSpill(outputStack: Instr[][],
	operatorStack: {span:number, decl:InfixDecl}[]): void {
	let op = assertDefined(operatorStack.pop())
	let right = assertDefined(outputStack.pop())
	let left = assertDefined(outputStack.pop())

	// arrange a function call around `left` in its buffer
	let inss = left
	if (op.decl.isMethod) {
		// blit "app+metName", [left], [right] and "endapp"
		inss.unshift({tag: InstrTag.app, span:op.span, metName:op.decl.replacement})
	} else {
		// blit "app", "use", [left], [right] and "endapp"
		inss.unshift({tag: InstrTag.app, span:op.span, metName:null},
			{tag: InstrTag.use, span:op.span, name:op.decl.replacement})
	}
	// left stays between app and right
	inss.push(...right)
	inss.push({tag: InstrTag.endapp, span:last(right).span})

	outputStack.push(inss)
}

// returns an array of instructions
private expr(): Instr[] {
	let first = this.exprNoInfix()

	// Try binary operators
	// Employ the shunting yard algorithm where output stack items are
	// fully baked instruction sequences
	let outputStack: Instr[][] = [first]
	let operatorStack: {span:number, decl:InfixDecl}[] = []
	for (;;) {
		let span = this.i
		let decl = chain(this.importedInfixes, this.exportedInfixes).find(
			infixDecl => this.tryWord(infixDecl.opSequence))
		if (decl === undefined) break

		let strength = unsignalNaN(decl.strength, "operator precedence was NaN")

		// If new operator has lower precedence then operator TOS,
		// spill stack to output
		while (operatorStack.length > 0) {
			let tos = last(operatorStack).decl
			let tosStrength = tos.strength as number
			if (tosStrength < strength) break

			// Handle associativity
			if (tosStrength === strength) {
				// todo: there are 9 possible combinations of associativity
				// figure out how to resolve them
				assertDeepEq(tos.associativity, decl.associativity)
				if (tos.associativity === "none")
					fail("both infix operators are non-associative")
				if (tos.associativity === "right") break
				// left associative operators proceed to spilling
			}

			Syntax.shuntingYardSpill(outputStack, operatorStack)
		}

		operatorStack.push({span, decl})

		outputStack.push(this.exprNoInfix())
	}

	// Spill remnants
	while (operatorStack.length > 0)
		Syntax.shuntingYardSpill(outputStack, operatorStack)

	return unSingleton(outputStack)
}

private toplevel(): Toplevel {
	let annots: Annotation[] = []
	if (this.tryWord("@")) {
		let name = this.assertIdent()
		this.assertWord('(')
		let text = this.stringLiteral(')')
		annots.push({name, text})
	}

	let span = this.i
	if (this.tryWord("axiom")) {
		let name = this.assertIdent()
		let gs = this.generics()

		return {tag: ToplevelTag.axiom, span: this.mkSpan(span), name, gs}
	} else if (this.tryWord("class")) {
		let name = this.assertIdent()
		let gs = this.generics()

		let conss: Constructor[] = []
		while (!this.tryWord("end")) {
			this.assertWord("|")
			let name = this.assertIdent()
			this.assertWord("(")

			let fields: Field[] = []
			let c = 0
			while (!this.tryWord(")")) {
				fields.push({
					name: `_${c++}`,
					type: this.type()
				})
			}

			conss.push({name, fields})
		}

		return {tag: ToplevelTag.cls, span: this.mkSpan(span), name, gs, conss}
	} else if (this.tryWord("let")) {
		let name = this.assertIdent()
		this.assertWord(":")
		let retT = this.type()
		this.assertWord("=")

		return {tag: ToplevelTag._let, span: this.mkSpan(span), name, retT, arena: this.expr()}
	} else if (this.tryWord("fun")) {
		let isMethod = this.tryWord(".")
		let name = this.assertIdent()
		this.assertWord("(")
		let gs = this.generics()
		let bs = this.bindings()
		this.assertWord(":")
		let retT = this.type()
		this.assertWord("=")

		let arena = this.expr()
		return {tag: ToplevelTag.fun, span: this.mkSpan(span), isMethod, name, gs, bs, retT, annots, arena}
	} else if (this.tryWord("infix")) {
		let associativity = "none"
		if (this.tryWord("left")) associativity = "left"
		if (this.tryWord("right")) associativity = "right"
		this.assertWord("at")
		let strength: HyperReal = this.ieee754()

		this.assertWord('"')
		let opSequence = this.stringLiteral('"')
		this.assertWord("=")

		this.assertWord('"')
		let isMethod = this.tryWord(".")
		let replacement = this.stringLiteral('"')

		// assert(infixOperatorAnlautRule.test(firstStr(opSequence)),
		//   "an infix operator shall start with a symbol")
		assert(every(opSequence, c => infixOperatorInlautRule.test(c)),
			"an infix operator shall contain no whitespace")
		// assert(infixOperatorAuslautRule.test(lastStr(opSequence)),
		//   "an infix operator shall end with a symbol")

		replacement = mangle(replacement)
		let infix: InfixDecl = {opSequence: opSequence, associativity, strength, isMethod, replacement}
		this.exportedInfixes.push(infix)

		return {tag: ToplevelTag.infixdecl, span: this.mkSpan(span), ...infix}
	}
	else
		fail("expected toplevel")
}

parse(): [Toplevel[], InfixDecl[]] {
	let toplevels = []
	let fuel = new Fuel()
	try {
		this.tryWhitespace()
		while (this.notPastEof()) {
			fuel.step()
			toplevels.push(this.toplevel())
		}
		return [toplevels, this.exportedInfixes]
	} catch (e) {
		throw new CompileError(this.mkSpan(this.i), undefined, undefined,
			{ cause: e })
	}
}

// Parse beginning of file for imports
// Refer to `Language.md` for module system
preparse(): PreparseResult<FullPath> {
	let infixImports: FullPath[] = []
	this.tryWhitespace()
	while (this.tryWord("open")) {
		let isInfix = this.tryWord("infix")
		assert(isInfix)
		// scans the whole foo:bar/baz/zap.meml
		let pkgName = this.assertIdent()
		this.assertWord(':')
		let subPath = this.ident(pathInlautRule, pathInlautRule)
		if (subPath === null)
			throw new CompileError(this.mkSpan(this.i), 'expected path of form `foo:bar/baz/zap.meml`')
		infixImports.push(`${pkgName}:${subPath}`)
	}
	return { il: { infixImportFiles: infixImports }, offset: this.i }
}
}

export type ImportList<Path> = {
		// list of module-paths to files from which operators are imported
		// of form "pkgName:bar/baz/zap.meml"
		infixImportFiles: Path[],
}

export type PreparseResult<Path> = { il: ImportList<Path>, offset: number}
// pkgName:module/module/file.meml
export type FullPath = string
function preparse0(qc: QueryCache, fileD: Digest<OsFile>
): PreparseResult<FullPath> {
	let { path: _, text } = getFile(qc, fileD)
	return new Syntax(fileD, text, [], 0).preparse()
}

// Returns imports and offset where to continue parsing
export function preparse(qc: QueryCache, fileD: Digest<OsFile>
): PreparseResult<FullPath> {
	return qc.getOrComputeWithDigestsUnsafe("preparse", [fileD], preparse0)
}

function resolveImports0(qc: QueryCache,
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<OsFile>>, fileD: Digest<OsFile>
): { path: string, resolvedFileD: Digest<OsFile> }[] {
	// todo: possibly merge into `preparse`

	let { il, offset: _offset } = preparse(qc, fileD)
	return il.infixImportFiles.map(subPath0 => {
			let [pkgName, subPath] = subPath0.split(':')
			let importPath = resolveModPath(packageNameToPath, pkgName, subPath)
			return { path: importPath, resolvedFileD: mapGet(pathToFileDigest, importPath) }
		})
}

function resolveImports(qc: QueryCache,
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<OsFile>>, fileD: Digest<OsFile>
): { path: string, resolvedFileD: Digest<OsFile> }[] {
	return qc.getOrCompute("resolve-imports",
		[packageNameToPath, pathToFileDigest, fileD], resolveImports0)
}

function parseFrom0(qc: QueryCache, fileD: Digest<OsFile>, offset: number,
	importedInfixes: InfixDecl[]): [Digest<Toplevel>[], InfixDecl[]] {
	let { path: _, text } = getFile(qc, fileD)
	let result: any = new Syntax(fileD, text, importedInfixes, offset).parse()
	// replace toplevels in first field with their digests
	mapInPlace(result[0], toplevel => qc.casAdd("item", toplevel))
	return result
}

// Returns toplevels and exported infixes
export function parseFrom(qc: QueryCache, fileD: Digest<OsFile>, offset: number,
	importedInfixes: InfixDecl[]): [Digest<Toplevel>[], InfixDecl[]] {
	return qc.getOrCompute("parse-from", [fileD, offset, importedInfixes], parseFrom0)
}

export function parse0(qc: QueryCache,
		packageNameToPath: ObjectMap<string>,
		pathToFileDigest: ObjectMap<Digest<OsFile>>, fileD: Digest<OsFile>
): [Digest<Toplevel>[], InfixDecl[]] {
	assertInfixImportAcyclicity(qc, packageNameToPath, pathToFileDigest)
	let { il: _il, offset } = preparse(qc, fileD)
	let resolvedImports =
		resolveImports(qc, packageNameToPath, pathToFileDigest, fileD)
	let importedInfixDecls =
		resolvedImports.flatMap(({ resolvedFileD }) => {
			let [_toplevel, exportedInfixes] = parse(
				qc, packageNameToPath, pathToFileDigest, resolvedFileD)
			return exportedInfixes
		})

	return parseFrom(qc, fileD, offset, importedInfixDecls)
}

// Returns toplevels and exported infixes
// n. b.: parsing depends on what files are available. If an imported file is
// removed, parsing would fail, but the compiler cannot reach this state as it
// does not have a digest to put into the query system.
export function parse(qc: QueryCache,
		packageNameToPath: ObjectMap<string>,
		pathToFileDigest: ObjectMap<Digest<OsFile>>, fileD: Digest<OsFile>
): [Digest<Toplevel>[], InfixDecl[]] {
	return qc.getOrCompute("parse",
		[packageNameToPath, pathToFileDigest, fileD], parse0)
}

export function assertInfixImportAcyclicity0(qc: QueryCache,
		packageNameToPath: ObjectMap<string>,
		pathToFileDigest: ObjectMap<Digest<OsFile>>
): void {
	// Build a graph induced by files importing operators from one another.
	let fileDs = mapValues(pathToFileDigest)
	let adj = fileDs.map(fileD =>
		new Uint16Array(resolveImports(qc, packageNameToPath, pathToFileDigest, fileD).map(
			importPath => {
				let ix = fileDs.indexOf(importPath.resolvedFileD)
				assert(ix !== -1)
				return ix
			})))

	// Run DFS to quickly check if there are any cycles
	// oxlint-disable-next-line yoda
	if (null === findCycle(adj.length, v => adj[v]!))
		return

	// Run slower BFS to find shortest cycle
	let cycle = assertNonNull(findShortestCycle(adj))
	let cycle1 = cycle.map(i => qc.casGet<OsFile>("file", fileDs[i]).path)
	cycle1.push(first(cycle1))
	fail(`Cycle detected in importing infix operators: ${(cycle1.join(" -> "))}`)
}

export function assertInfixImportAcyclicity(qc: QueryCache,
	packageNameToPath: ObjectMap<string>,
	pathToFileDigest: ObjectMap<Digest<OsFile>>
): void {
	return qc.getOrCompute("assert-infix-import-acyclicity", [packageNameToPath, pathToFileDigest], assertInfixImportAcyclicity0)
}

function showExpr0(arena: Instr[], boxI: [number], builder: string[]): void {
	let ins = arena[boxI[0]]
	boxI[0]++
	switch (ins.tag) {
	case InstrTag.strlit:
		builder.push(`"${ins.data}"`)
		break
	case InstrTag.native:
		builder.push(`native[|${ins.code}|]`)
		break
	case InstrTag.int:
		builder.push(toString(ins.data))
		break
	case InstrTag.array:
		builder.push("@[")
		if (arena[boxI[0]].tag!==InstrTag.endarray)
			showExpr0(arena, boxI, builder)
		while (arena[boxI[0]].tag!==InstrTag.endarray) {
			builder.push(" ")
			showExpr0(arena, boxI, builder)
		}
		boxI[0]++
		builder.push("]")
		break
	case InstrTag.any:
		builder.push("@any")
		break
	case InstrTag.arrow:
		builder.push("[")
		if (arena[boxI[0]].tag!==InstrTag.endarrow)
			showExpr0(arena, boxI, builder)
		while (arena[boxI[0]].tag!==InstrTag.endarrow) {
			builder.push(" ")
			showExpr0(arena, boxI, builder)
		}
		boxI[0]++
		builder.push("]")
		showExpr0(arena, boxI, builder)
		break
	case InstrTag.use:
		builder.push(ins.name)
		break
	case InstrTag.app:
		showExpr0(arena, boxI, builder)
		if (ins.metName !== null)
			builder.push(".", ins.metName)
		builder.push("(")
		if (arena[boxI[0]].tag !== InstrTag.endapp)
			showExpr0(arena, boxI, builder)
		while (arena[boxI[0]].tag !== InstrTag.endapp) {
			builder.push(" ")
			showExpr0(arena, boxI, builder)
		}
		builder.push(")")
		boxI[0]++
		break
	case InstrTag.lam:
		builder.push("{ ", ins.ps.join(" "), ". ")
		showExpr0(arena, boxI, builder)
		builder.push(" }")
		break
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins)
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
}

export function showExpr(arena: Instr[], i: number): string {
	let builder: string[] = []
	showExpr0(arena, [i], builder)
	return builder.join("")
}