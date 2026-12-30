open infix test:std.meml.rs

# Ok: mutual recursion
fun foo(): Iota = bar()
fun bar(): Iota = foo()

# Err: mutual recursion in signature
@Fails("""Cyclical dependency detected while checking signature:
tyck-signature("foo1") ->
tyck("<type-expression>") ->
tyck("bar1") ->
tyck-signature("foo1")""")
fun foo1(): bar1(Iota) = Iota/Iota()
@Fails("""Cyclical dependency detected while checking signature:
tyck-signature("foo1") ->
tyck("<type-expression>") ->
tyck("bar1") ->
tyck-signature("foo1")""")
fun bar1(): Iota = foo1()

@Fails("""error: `A` is not a subtype of `B`""")
fun f('A 'B x:A): B = x

let -check-id: id(Int) = 1

let -check-tuple1: Pair(Int Pair(String Bool)) = (1 "" Bool/True())
let -check-tuple2: Int = (((1)))

let -check-let1: Type = Int
let -check-let2: -check-let1 = 1

# Compile-time assertion of a bool
fun test(b:Bool): Type = b.choose(Iota Void)
let -check-precedence: test(1 + 2 * 3 + 4 == 11) = Iota/Iota()

# Adds constructors and a matching function to global scope
# Matching function Option/elim analyses the object in first parameter and chooses one of lambdas passed to it, while giving it the object's fields
let -check1: [Option(Int) []String [Int]String] String
	= Option/elim

fun compareTypes(x:Type y:Type): Ordering =
	x.name() <=> y.name()
let -tuple-of-stuffs: make-tuple-type(@[Int String Bool].sorted(compareTypes)) =
	(Bool/True() 1 "string here")

fun main(): Iota =
let(@[1 2 3]) λarray.
let(Array/to-Iter(array)) λiterator.
let(iterator.map(Int/increment)) λincremented.
let(incremented.to-Array()) λincremented-arr.
let(@[2 3 4]) λexpected.
incremented-arr.eq(expected Int/eq).then()
{ . write("✅ comparison success") }
{ . write("❌ comparison failed"); write(incremented-arr); write(expected);
	error("test error") }