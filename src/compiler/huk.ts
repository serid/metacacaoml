import { any, assert, assertDeepEq, assertDeepFlowEq, assertDefined, assertNonNull, Dexterity, exceptionCauses, filter, filterMap, findUniqueIndex, first, flipHands, joinS, map, mapGet, mapGetOrUndefined, mapInsert, mapMake, mapNew, nonExhaustiveMatch, prettyPrint, range, setSet, unexpectedMatch, view, write, zip, type ObjectMap, type ObjectSet } from './util.ts'

import { fail } from 'node:assert/strict'
import { CompileError, getToplevelSymbol, getToplevelSymbols, normalize, type SymbolToItemDigest } from './compile.ts'
import { QueryCycleError, unwrapQCE, type Digest, type QueryCache } from './query-cache.ts'
import { InstrTag, mkSpan, showExpr, ToplevelTag, type Constructor, type Instr, type Span, type Toplevel, type TypeExpr } from './syntax.ts'

//! Implements typechecking using an algorithm from
//! https://arxiv.org/abs/1306.6032
//! simplified to omit higher-rank polymorphism

export type Type =
	| { tag: "any" }
	| { tag: "use", name: string }
	| { tag: "euse", name: string }
	| { tag: "cons", fullName: string, args: Type[] }
	| { tag: "arrow", domain: Type[], codomain: Type }

export type CtxItem =
	| { tag: "uni", name: string }
	| { tag: "var", name: string, ty: Type }
	| { tag: "evar", name: string }
	| { tag: "esolve", name: string, solution: Type }
	| { tag: "mark", id: number }

export type NewGlobals = ObjectMap<{gs: string[], ty: Type}>

export type TyckResult = {
	methodSymbolAt: ObjectMap<string>,
	symbolicDependencies: ObjectSet,

	// Global names (symbols) introduced by this item, their generic parameters
	// and type (signature)
	// key is symbol name
	newGlobals: NewGlobals,
}

function showType(ty: Type | null): string {
	if (ty === null) return String(ty)
	switch (ty.tag) {
	case "any":
		return "any"
	case "use":
		return ty.name
	case "euse":
		return `?${ty.name}`
	case "cons":
		return `${ty.fullName}(${ty.args.map(showType).join(" ")})`
	case "arrow":
		return `[${ty.domain.map(showType).join(" ")}]${showType(ty.codomain)}`
	default:
		return prettyPrint(ty)
	}
}

const useType: Type = {tag: "cons", fullName: "Type", args: []}

function mkUse(name: string): Type {
	return {tag:"use",name}
}

function mkEUse(name: string): Type {
	return {tag:"euse",name}
}

function mkEVar(name: string): CtxItem {
	return {tag:"evar",name}
}

export class ExpectedFailureError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options)
	}
}

// The item typechecker, named after Yenisei
class Huk {
private symbolToItemDigest: SymbolToItemDigest
private item: Toplevel

private k: number = 0
private ctx: CtxItem[] = []

// log of typing judgements applied
private depth: number = 0
private log: string[] = []

// Codegen will be querying the methodname
private methodSymbolAt: ObjectMap<string> = mapNew()

// This item depends on these meml symbols at runtime
private symbolicDependencies: ObjectSet = mapNew()

constructor(
	private qc: QueryCache,
	private symbolToItemDigestD: Digest<SymbolToItemDigest>,
	private itemD: Digest<Toplevel>,
) {
	this.symbolToItemDigest =
		this.qc.casGet("symbol-to-item-digest", this.symbolToItemDigestD)
	this.item = this.qc.casGet("item", this.itemD)
	if (this.item.tag === ToplevelTag.typeexpr)
		this.ctx = assertNonNull(this.item.ctx)
}

private arena(): Instr[] {
	return any(this.item).arena
}

private ins(): Instr {
	return this.arena()[Math.max(this.k-1, 0)]
}

private nextIns(): Instr {
	return this.arena()[this.k]
}

private stepIns(): Instr {
	return this.arena()[this.k++]
}

private mkSpan(): Span {
	return mkSpan(this.item, this.ins().span)
}

// invent a name like hint but not present in "taken"
private static invent(hint: string, taken: string[]): string {
	while (taken.includes(hint)) {
		let [_, alpha, num] =
			/(\D*)(\d*)/v.exec(hint)!
		let numstr = num===""?"0":parseInt(num,10)+1
		hint = alpha + numstr
	}
	return hint
}

private showCtx(): string {
	let s = map(this.ctx, x => {
		switch (x.tag) {
		case "uni": return x.name
		case "var": return `${x.name}: ${showType(x.ty)}`
		case "evar": return `?${x.name}`
		case "esolve": return `?${x.name} = ${showType(x.solution)}`
		case "mark": return `m${x.id}`
		default: return prettyPrint(x)
		}
	})
	return joinS(s)
}

private pushTyping(s: string): void {
	this.log.push("  ".repeat(this.depth) + s)
}

private pushCtx(): void {
	this.pushTyping(`\x1b[33m${this.showCtx()}\x1b[0m`)
}

private enterTyping(s: string): void {
	this.pushTyping(s)
	this.depth++
}

private exitTyping(s: string): void {
	this.depth--
	this.pushTyping(s)
	this.pushCtx()
}

private addTyping(s: string): void {
	this.pushTyping(s)
	this.pushCtx()
}

// normalization by jit compilation
private normalize(tyExpr: TypeExpr): any {
	assertDeepEq(tyExpr.tag, ToplevelTag.typeexpr)

	//kinda hacky idk
	tyExpr = {...tyExpr, ctx: [...this.ctx]}
	let tyExprD = this.qc.casAdd("item", tyExpr)

	return normalize(this.qc, this.symbolToItemDigestD, tyExprD)
}

private getTakenEVarNames(): string[] {
	return filterMap(this.ctx, x =>
		x.tag === "evar" || x.tag === "esolve" ? x.name : null).toArray()
}

private inventEVars(hint: string, howMany: number): string[] {
	let taken = this.getTakenEVarNames()
	let inventions = []
	for (let _ of range(howMany)) {
		let name = Huk.invent(hint, taken)
		taken.push(name)
		inventions.push(name)
	}
	return inventions
}

private inventEVarsFromHints(hints: string[]): string[] {
	let taken = this.getTakenEVarNames()
	let inventions = []
	for (let hint of hints) {
		let name = Huk.invent(hint, taken)
		taken.push(name)
		inventions.push(name)
	}
	return inventions
}

private allocEVar(hint: string): string {
	let name = Huk.invent(hint, this.getTakenEVarNames())
	this.ctx.push(mkEVar(name))
	return name
}

// Replace universal variables with existentials
private instantiate(vars: string[], ty: Type): Type {
	this.enterTyping(`|- inst(${prettyPrint(vars)}, ${showType(ty)})`)

	// generate fresh evar names
	let uniVars = mapNew<string>()
	let inventions = this.inventEVarsFromHints(vars)
	for (let [uniName, evar] of zip(vars, inventions))
		mapInsert(uniVars, uniName, evar)
	this.ctx.push(...inventions.map(mkEVar)/*.reverse()*/)

	let ty1 = Huk.instantiate0(uniVars, ty)
	this.exitTyping(`-| inst(${prettyPrint(vars)}, ${showType(ty)}) -> ${showType(ty1)}`)
	return ty1
}

private static instantiate0(uniVars: ObjectMap<string>, ty: Type): Type {
	let go = (ty: Type): Type => {
		switch (ty.tag) {
		case "cons":
			return {
				tag: "cons",
				fullName: ty.fullName,
				args: ty.args.map(go)
			}
		case "arrow":
			return {
				tag: "arrow",
				domain: ty.domain.map(go),
				codomain: go(ty.codomain)
			}
		case "use": {
			let name = mapGetOrUndefined(uniVars, ty.name)
			if (name === undefined) return ty
			return mkEUse(name)
		}
		case "any":
		case "euse":
			return ty
		default:
			nonExhaustiveMatch(ty satisfies never)
		}
	}
	return go(ty)
}

// bidir.pdf: [Г]A
private substitute(ty: Type): Type {
	//this.addTyping(`[${this.showCtx()}]${showType(ty)}`)
	let go = (ty: Type): Type => {
		switch (ty.tag) {
		case "any":
		case "use":
			return ty
		case "euse": {
			let ix = findUniqueIndex(this.ctx, x =>
				x.tag === "esolve" && x.name === ty.name)
			if (ix !== -1)
				return go(any(this.ctx[ix]).solution)

			// evar not solved, but is it even declared?
			ix = findUniqueIndex(this.ctx,
				x => x.tag === "evar" && x.name === ty.name)
			assert(ix !== -1, "evar not found") // invariant
			return ty
		}
		case "cons":
			return {
				tag: "cons",
				fullName: ty.fullName,
				args: ty.args.map(go)
			}
		case "arrow":
			return {
				tag: "arrow",
				domain: ty.domain.map(go),
				codomain: go(ty.codomain)
			}
		default:
			nonExhaustiveMatch(ty satisfies never)
		}
	}
	return go(ty)
}

// Known as "InstantiateL/InstantiateR" in paper
// Left, alpha <:= other
// or
// Right, other <=: alpha
//
// EVar solving is very sensitive to order in which evars occur in context.
// I still don't know what structure this order obeys and how Jana and Neel
// arrived at it, but it seems that making an arrow of evars allocates the evars
// in reverse order in context, see InstLArr
private instantiateEvar(direction: Dexterity, alpha: string, other: Type): void {
	switch (direction) {
	case Dexterity.Left:
		this.addTyping(`|- ?${alpha} <:= ${showType(other)}`); break
	case Dexterity.Right:
		this.addTyping(`|- ${showType(other)} <=: ?${alpha}`); break
	}
	assert(!this.ctx.some(
		x => x.tag === "esolve" && x.name === alpha),
		"evar already solved") // invariant

	let ix = findUniqueIndex(this.ctx,
		x => x.tag === "evar" && x.name === alpha)
	assert(ix !== -1, `evar ?${alpha} not found`) // invariant

	switch (other.tag) {
	case "euse": {
		// If other is also an evar use, then we're doing either
		// InstLSolve or InstLReach (or the R versions).
		// What these rules effectively do is find whichever evar is
		// further in context and solve it to firster evar.
		let ix2 = findUniqueIndex(this.ctx,
			x => x.tag === "evar" && x.name === other.name)
		assert(ix2 !== -1, `evar ?${other.name} not found`) // invariant

		if (ix < ix2)
			// Inst(L|R)Reach
			this.ctx[ix2] = {tag: "esolve", name: any(this.ctx[ix2]).name,
				solution: mkEUse(alpha)}
		else
			// Inst(L|R)Solve
			this.ctx[ix] = {tag: "esolve", name: alpha, solution: other}
		break
	}
	case "arrow": {
		// why is codomain first?
		// should domain elements be reversed too?
		let inventions = this.inventEVars("Y", other.domain.length + 1)

		let domainNames = [...inventions]
		let codomainName = assertDefined(domainNames.pop())

		let ctxSnippet = inventions.map(mkEVar)
		ctxSnippet.reverse()
		ctxSnippet.push({tag: "esolve", name: alpha, solution: {
			tag: "arrow",
			domain: domainNames.map(mkEUse),
			codomain: mkEUse(codomainName)
		}})
		this.ctx.splice(ix, 1, ...ctxSnippet)

		for (let [evar, param] of zip(domainNames, other.domain)) {
			// new information may have been generated by previous steps
			param = this.substitute(param)
			// note the contravariant twist for arrow domain
			this.instantiateEvar(flipHands(direction), evar, param)
		}
		let codomain = this.substitute(other.codomain)
		this.instantiateEvar(direction, codomainName, codomain)
		break
	}
	case "cons": {
		// designed based on the arrow case
		let argNames = this.inventEVars("K", other.args.length)

		let ctxSnippet = argNames.map(mkEVar)
		ctxSnippet.reverse()
		ctxSnippet.push({tag: "esolve", name: alpha, solution: {
			tag: "cons",
			fullName: other.fullName,
			args: argNames.map(mkEUse)
		}})
		this.ctx.splice(ix, 1, ...ctxSnippet)

		for (let [evar, arg] of zip(argNames, other.args)) {
			// new information may have been generated by previous steps
			arg = this.substitute(arg)
			this.instantiateEvar(direction, evar, arg)
		}
		break
	}
	case "any":
	case "use":
		this.ctx[ix] = {tag: "esolve", name: alpha, solution: other}
		break
	default:
		nonExhaustiveMatch(other satisfies never)
	}
}

private subtype_(ty1: Type, ty2: Type): void {
	if (ty1.tag === "euse" &&
		ty2.tag === "euse" &&
		ty1.name === ty2.name)
		return
	if (ty1.tag === "euse") {
		//todo: occurs check
		this.instantiateEvar(Dexterity.Left, ty1.name, ty2)
		return
	}
	if (ty2.tag === "euse") {
		//todo: occurs check
		this.instantiateEvar(Dexterity.Right, ty2.name, ty1)
		return
	}
	if (ty1.tag === "any" || ty2.tag === "any")
		return

	switch (ty1.tag) {
	case "use":
		assert(ty2.tag === "use" && ty1.name === ty2.name)
		break
	case "cons":
		if (ty2.tag !== "cons") fail()
		assertDeepEq(ty1.fullName, ty2.fullName)
		for (let [x, y] of zip(ty1.args, ty2.args)) {
			// new information may have been generated by previous steps
			x = this.substitute(x)
			y = this.substitute(y)
			this.subtype(x, y)
		}
		break
	case "arrow": {
		if (ty2.tag !== "arrow") fail()
		assert(ty1.domain.length === ty2.domain.length)
		for (let [x, y] of zip(ty1.domain, ty2.domain)) {
			// new information may have been generated by previous steps
			x = this.substitute(x)
			y = this.substitute(y)
			this.subtype(y, x) // note the contravariant twist for arrow domain
		}
		let cd1 = this.substitute(ty1.codomain)
		let cd2 = this.substitute(ty2.codomain)
		this.subtype(cd1, cd2)
		break
	}
	default:
		nonExhaustiveMatch(ty1 satisfies never)
	}
}

private subtype(ty1: Type, ty2: Type): void {
	this.enterTyping(`|- ${showType(ty1)} <: ${showType(ty2)}`)
	this.subtype_(ty1, ty2)
	this.exitTyping(`-| ${showType(ty1)} <: ${showType(ty2)}`)
}

private subtypeUi(ty1: Type, ty2: Type): void {
	try {
		this.subtype(ty1, ty2)
	} catch (e) {
		assert(!(e instanceof CompileError))
		throw new CompileError(this.mkSpan(), this.log.join("\n"),
			`error: \`${showType(ty1)}\` is not a subtype of \`${showType(ty2)}\``,
			{ cause: e })
	}
}

private getGlobalAndInstantiate(symbol: string, msg: string): Type {
	setSet(this.symbolicDependencies, symbol)

	let dependencyItemDigest = mapGetOrUndefined(this.symbolToItemDigest, symbol)
	if (dependencyItemDigest === undefined)
		fail(msg)

	let tyckResultOrQCE = tyck1(
		this.qc, this.symbolToItemDigestD, dependencyItemDigest)

	// If an item is already being typechecked, just get its signature.
	// CACHE COHERENCE: Though QCE is ambient information not contained in query
	// key, deflecting from "tyck" query to "tyck-signature" is safe as latter
	// produces the same signature, as "tyck", while well-typedness of item
	// referred to by `symbol` will be proven by the "tyck" query that is already
	// executing.
	let newGlobals = tyckResultOrQCE instanceof QueryCycleError
		? this.getGlobalAndInstantiateSignature(dependencyItemDigest)
		: tyckResultOrQCE.newGlobals

	let gb = mapGet(newGlobals, symbol)
	return this.instantiate(gb.gs, gb.ty)
}

// Only used in `getGlobalAndInstantiate`.
private getGlobalAndInstantiateSignature(
	dependencyItemDigest: Digest<Toplevel>): NewGlobals {
	// If item's signature is already being reduced, report error.
	// CACHE COHERENCE: Actually I think caching QCE is always safe. Something along the lines of: you can't write a pure function that changes its divergence behavior (looping or peacefully returning) without changing function code or query key.
	let newGlobalsOrQCE = tyckSignature1(
		this.qc, this.symbolToItemDigestD, dependencyItemDigest)
	if (!(newGlobalsOrQCE instanceof QueryCycleError))
		return newGlobalsOrQCE

	// todo: better UI? show full item symbol
	let trace = filter(newGlobalsOrQCE.cyclePath.get(),
		e => e.queryName === "tyck" || e.queryName === "tyck-signature")
		.map(e => {
			let args = (this.qc.casGet("item", e.args[1]) as any).name
			return `${e.queryName}("${args ?? "<type-expression>"}")`
		})
	let message = joinS(trace, " ->\n")
	throw new CompileError(this.mkSpan(), undefined,
		`Cyclical dependency detected while checking signature:\n${message}`)
}

// Shared algorithm body for lambda checking and synthesis
private lambdaCheckOrInfer(ty: Type, ps: string[]): void {
	if (ty.tag !== "arrow") fail()
	assertDeepEq(ty.domain.length, ps.length)

	// Introduce a marker to stack to clean up everything after it when
	// body tyck concludes.
	// ID is index of first instruction in lambda, though it could be anything as
	// long as each lambda gets a unique one within a function tyck.
	let id = this.k
	this.ctx.push({
		tag: "mark",
		id
	})

	for (let [p, pTy] of zip(ps, ty.domain)) {
		this.ctx.push({
			tag: "var",
			name: p,
			ty: pTy
		})
	}
	this.check(ty.codomain)

	// Remove from context the prepared marker and everything after it
	// including vars and body tyck remnants
	// Evars introduced for arrow remain
	let ix = this.ctx.findLastIndex(x =>
		x.tag === "mark" &&
		x.id === id)
	assert(ix >= 0) // invariant
	this.ctx.splice(ix, this.ctx.length - ix)
}

private infer_(): Type {
	let insLocation = this.k
	let ins = this.stepIns()
	switch (ins.tag) {
	case InstrTag.strlit:
		return {tag:"cons", fullName:"String", args:[]}
	case InstrTag.native:
		return {tag: "any"}
	case InstrTag.int:
		return {tag:"cons", fullName:"Int", args:[]}
	case InstrTag.use: {
		// try finding a uni
		if (this.ctx.findLastIndex(x=>
			x.tag === "uni" && x.name === ins.name) !== -1)
			return useType
		// try finding a local
		let ix = this.ctx.findLastIndex(x=>
			x.tag === "var" && x.name === ins.name)
		if (ix !== -1)
			return any(this.ctx[ix]).ty

		return this.getGlobalAndInstantiate(ins.name, "var not found")
	}
	case InstrTag.array: {
		// if array is empty, element type is a fresh evar, otherwise infer
		let elementTy = this.nextIns().tag===InstrTag.endarray ?
			mkEUse(this.allocEVar("Arr")) :
			this.infer()

		while (this.nextIns().tag!==InstrTag.endarray)
			this.check(elementTy)
		this.k++

		return {tag:"cons", fullName:"Array", args:[elementTy]}
	}
	case InstrTag.app: {
		let isMethod = ins.metName !== null
		let fty: Type
		if (!isMethod)
			fty = this.infer()
		else {
			let receiver = this.infer()
			assertDeepEq(receiver.tag, "cons")

			let methodSymbol = `${any(receiver).fullName}ᐅ${ins.metName}`
			mapInsert(this.methodSymbolAt, insLocation, methodSymbol)

			fty = this.getGlobalAndInstantiate(methodSymbol, "method not found")
			if (fty.tag !== "arrow") fail()
			assert(fty.domain.length > 0)
			this.subtypeUi(receiver, fty.domain[0])
		}

		//todo evar
		if (fty.tag !== "arrow") fail()

		for (let par of view(fty.domain, isMethod?1:0)) {
			// substitute each parameter since context grows in information as we check arguments
			par = this.substitute(par)
			let ins = this.nextIns()
			if (ins.tag === InstrTag.endapp)
				fail(`expected argument of type ${showType(par)}`)
			this.check(par)
		}

		assertDeepEq(this.stepIns().tag, InstrTag.endapp) // invariant
		return this.substitute(fty.codomain)
	}
	// Types
	case InstrTag.any:
		return useType
	case InstrTag.arrow:
		while (this.nextIns().tag !== InstrTag.endarrow)
			this.check(useType)
		this.k++
		this.check(useType)
		return useType
	case InstrTag.lam: {
		let ps = ins.ps
		let newTy: Type = {
			tag:"arrow",
			domain:ps.map(_=>mkEUse(this.allocEVar("H"))),
			codomain:mkEUse(this.allocEVar("CH"))
		}
		this.lambdaCheckOrInfer(newTy, ps)
		return newTy
	}
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins)
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
}

private infer(): Type {
	try {
		let pretty = showExpr(this.arena(), this.k)
		this.enterTyping(`|- ${pretty} => ?`)
		let ty = this.infer_()
		this.exitTyping(`-| ${pretty} => ${showType(ty)}`)
		return ty
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.mkSpan(), this.log.join("\n"), undefined, { cause: e })
	}
}

private switchCheckToInfer(ty: Type): void {
	let ty2 = this.infer()
	this.subtypeUi(this.substitute(ty2),
		this.substitute(ty))
}

private check(ty: Type): void {
	try {
	let ins = this.nextIns()
	switch (ins.tag) {
	case InstrTag.native:
		this.k++
		return
	case InstrTag.strlit:
	case InstrTag.int:
	case InstrTag.array:
	case InstrTag.use:
	case InstrTag.app:
	// Types
	case InstrTag.any:
	case InstrTag.arrow:
		this.switchCheckToInfer(ty)
		return
	case InstrTag.lam: {
		if (ty.tag === "euse") {
			// checking against unknown, switch to inference
			this.switchCheckToInfer(ty)
			return
		}
		this.k++
		this.lambdaCheckOrInfer(ty, ins.ps)
		return
	}
	case InstrTag.endapp:
	case InstrTag.endarrow:
	case InstrTag.endarray:
		unexpectedMatch(ins)
	default:
		nonExhaustiveMatch(ins satisfies never)
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.mkSpan(), this.log.join("\n"), undefined, { cause: e })
	}
}

// Reduce and return function signature without checking if function body
// typechecks against signature.
tyckSignature(): NewGlobals {
	let item = this.item
	switch (item.tag) { // oxlint-disable-line
	case ToplevelTag.fun: {
		// normalize the function type
		let normalParams = []
		for (let name of item.gs)
			this.ctx.push({tag: "uni", name})
		for (let {name, type} of item.bs) {
			let ty = this.normalize(type)
			normalParams.push(ty)
			this.ctx.push({tag: "var", name, ty})
		}
		let domain = normalParams
		let codomain = this.normalize(item.retT)

		let symbol = getToplevelSymbol(this.qc, this.itemD)

		return mapMake({ [symbol]: {
			gs: item.gs,
			ty: {tag: "arrow", domain, codomain},
		}})
	}
	default:
		unexpectedMatch(item)
	}
}

// returns global symbols defined by this item
// or `null` when typechecking expectedly @Fails
// exception when encounters a type error and there are no @Fails annotations
// present
private tyck_(): NewGlobals {
	try {
	let item = this.item
	switch (item.tag) {
	case ToplevelTag.axiom: {
		let symbol = item.name
		return mapMake({ [symbol]: {
			gs: item.gs,
			ty: item.gs.length===0
			? useType
			: {tag:"arrow", domain:item.gs.map(_=>useType), codomain:useType}
		}})
	}
	case ToplevelTag.cls: {
		let symbol = first(getToplevelSymbols(this.qc, this.itemD))
		// add type constructor to globals
		let newGlobals: NewGlobals = mapMake({ [symbol]: {
			gs: item.gs,
			ty: item.gs.length===0
			? useType
			: {tag:"arrow", domain:item.gs.map(_=>useType), codomain:useType}
		}})

		// add generics to ctx
		for (let name of item.gs)
			this.ctx.push({tag: "uni", name})

		let normalConss: any = item.conss.map(c=>({
			...c, fields:c.fields.map(f=>
				this.normalize(f.type)
			)
		}))

		let self: Type = {tag: "cons",
			fullName:symbol,
			args:item.gs.map(mkUse)
		}
		for (let c of normalConss) {
			let name = `${symbol}ᐅ${c.name}`
			mapInsert(newGlobals, name, {
				gs: item.gs,
				ty: {tag: "arrow", domain: c.fields, codomain: self}
			})
		}
		let ret = Huk.invent("R", item.gs)
		let domain = [self].concat(normalConss.map((c: Constructor)=>({tag: "arrow",
			domain: c.fields,
			codomain: mkUse(ret)
		})
		))
		mapInsert(newGlobals, `${symbol}ᐅelim`, {
			gs: item.gs.concat([ret]),
			ty: {tag: "arrow", domain, codomain: mkUse(ret)}
		})
		return newGlobals
	}
	case ToplevelTag._let: {
		let symbol = getToplevelSymbol(this.qc, this.itemD)
		let ty = this.normalize(item.retT)
		this.check(ty)
		return mapMake({ [symbol]: {
			gs: [],
			ty
		}})
	}
	case ToplevelTag.fun: {
		assert(item.annots.length <= 1)

		// Get signature types
		let newGlobals =
			tyckSignature(this.qc, this.symbolToItemDigestD, this.itemD)
		let signature = mapGet(newGlobals, getToplevelSymbol(this.qc, this.itemD))
		.ty
		assertDeepFlowEq(signature.tag, "arrow")
		let { domain, codomain } = signature;

		// add generic parameters to ctx
		for (let name of item.gs)
			this.ctx.push({tag: "uni", name})

		for (let [{name, type:_}, ty] of zip(item.bs, domain))
			this.ctx.push({tag: "var", name, ty})

		this.check(codomain)
		return newGlobals
	}

	// When checking a type annotation
	case ToplevelTag.typeexpr:
		this.check(useType)
		return mapNew()
	case ToplevelTag.infixdecl:
		return mapNew()
	default:
		nonExhaustiveMatch(item satisfies never)
	}
	} catch (e) {
		if (e instanceof CompileError) throw e
		throw new CompileError(this.item.span, this.log.join("\n"), undefined, { cause: e })
	}
}

tyck(): TyckResult {
	let newGlobals = this.tyck_()
	return {
		methodSymbolAt: this.methodSymbolAt,
		symbolicDependencies: this.symbolicDependencies,
		newGlobals,
	}
}
}

// Checks item for type errors, discards signature
export function tyckUi(
		qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>,
		itemD: Digest<Toplevel>
): void {
	let item = qc.casGet<Toplevel>("item", itemD)
	// oxlint-disable-next-line switch-exhaustiveness-check
	switch (item.tag) {
	case ToplevelTag.fun: {
		if (item.annots.length === 0) {
			tyck(qc, symbolToItemDigestD, itemD)
			return
		}
		assertDeepEq(item.annots.length, 1)
		assertDeepEq(item.annots[0].name, "Fails")
		let expected = item.annots[0].text
		try {
			tyck(qc, symbolToItemDigestD, itemD)
			fail(`expected error: ${expected}`)
		} catch (e) {
			if (!(e instanceof Error)) fail("expected an `Error` instance")
			// If none of error messages match expectation, report discrepancy
			// and rethrow
			if (exceptionCauses(e).every(e => e.message !== expected)) {
				write(`Expected error "${expected}"`)
				throw e
			}
		}
		throw new ExpectedFailureError(
			`Items with "@Fails" annotation shall not be used`)
	}
	default:
		tyck(qc, symbolToItemDigestD, itemD)
	}
}

function tyckSignature0(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): NewGlobals {
	return new Huk(qc, symbolToItemDigestD, itemD)
		.tyckSignature()
}

function tyckSignature1(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): NewGlobals | QueryCycleError {
	return qc.getOrComputeWithDigestsUnsafe(
		"tyck-signature", [symbolToItemDigestD, itemD], tyckSignature0)
}

function tyckSignature(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): NewGlobals {
	return unwrapQCE(tyckSignature1(qc, symbolToItemDigestD, itemD))
}

// pure, qc as a pure function executor
function tyck0(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): TyckResult {
	return new Huk(qc, symbolToItemDigestD, itemD).tyck()
}

export function tyck1(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): TyckResult | QueryCycleError {
	return qc.getOrComputeWithDigestsUnsafe(
		"tyck", [symbolToItemDigestD, itemD], tyck0)
}

export function tyck(qc: QueryCache,
		symbolToItemDigestD: Digest<SymbolToItemDigest>, itemD: Digest<Toplevel>
): TyckResult {
	return unwrapQCE(tyck1(qc, symbolToItemDigestD, itemD))
}

// export function getCertainDependencies0(qc: QueryCache, toplevel: Toplevel
//     ): string[] {
//   todo()
//   // return new Huk().getCertainDependencies()
// }

// // Returns modPaths to toplevel items that must be typechecked and compiled and
// // added to global state before `toplevel` can be tyckd
// export function getCertainDependencies(qc: QueryCache, toplevel: Toplevel
//     ): string[] {
//   return qc.getOrCompute("parse", [toplevel], getCertainDependencies0)
// }