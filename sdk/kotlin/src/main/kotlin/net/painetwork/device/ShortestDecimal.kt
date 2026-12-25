// The shortest decimal form of a double, which is how ECMAScript, and so
// RFC 8785, writes one.
//
// Java's own `toString` is not used for it: before Java 19, and on Android, it
// sometimes writes a digit too many. Exact arithmetic (BigDecimal) gives the
// right answer but takes some 30 microseconds per number in an Android
// emulator, and a save writes every number again. This is Raffaele Giulietti's Schubfach
// algorithm ("The Schubfach way to render doubles", 2021), which needs a few
// multiplications. The tests compare it with exact arithmetic.
package net.painetwork.device

import java.math.BigInteger
import java.util.concurrent.atomic.AtomicReferenceArray

/** The number [digits] times ten to the power [exponent]. [digits] does not end in a zero. */
internal class ShortestDecimal private constructor(val digits: Long, val exponent: Int) {
    companion object {
        /** The shortest decimal number that reads back as this double and, of those, the one nearest to it. [x] is positive and finite. */
        fun of(x: Double): ShortestDecimal {
            // x = c * 2^q
            val bits = x.toRawBits()
            val field = (bits ushr 52).toInt()
            val fraction = bits and (1L shl 52) - 1
            val c = if (field == 0) fraction else fraction or (1L shl 52)
            val q = maxOf(field, 1) - 1075
            // The doubles below a power of two lie closer together than those above it.
            val even = fraction != 0L || field <= 1
            // Everything between these two reads back as x. In quarters of 2^q, so that both are whole.
            val low = 4 * c - (if (even) 2 else 1)
            val high = 4 * c + 2
            val odd = c and 1 // the ends themselves read back as the neighbour whose last bit is 0
            // k: ten to its power is the largest that fits between them at least once.
            val k = ((q * LOG10_2 - (if (even) 0 else LOG10_4_3)) shr 41).toInt()
            val shift = q + log2OfPower10(-k) + 2
            val g = power(-k)
            // The same three in quarters of 10^k. The last bit says whether something was cut off.
            val v = scaled(g, 4 * c shl shift)
            val left = scaled(g, low shl shift) + odd
            val right = scaled(g, high shl shift) - odd
            val s = v shr 2
            if (s >= 10) {
                // At most one multiple of 10^(k+1) fits, and it is shorter.
                val under = s / 10 * 10
                if (left <= 4 * under) return trimmed(under, k)
                if (4 * (under + 10) <= right) return trimmed(under + 10, k)
            }
            val fitsUnder = left <= 4 * s
            val fitsOver = 4 * (s + 1) <= right
            val distance = v - (4 * s + 2)
            return trimmed(if (if (fitsUnder != fitsOver) fitsUnder else distance < 0 || distance == 0L && s and 1 == 0L) s else s + 1, k)
        }

        private fun trimmed(digits: Long, exponent: Int): ShortestDecimal {
            var d = digits
            var e = exponent
            while (d % 10 == 0L) { d /= 10; e++ }
            return ShortestDecimal(d, e)
        }

        /** log10(2) and log10(4/3), times 2^41. */
        private const val LOG10_2 = 661_971_961_083L
        private const val LOG10_4_3 = 274_743_187_321L

        /** The whole part of log2(10^e). */
        private fun log2OfPower10(e: Int): Int = ((e * 913_124_641_741L) shr 38).toInt()

        private const val MASK = Long.MAX_VALUE // 63 bits
        private const val LEAST = -292
        private val powers = AtomicReferenceArray<LongArray>(324 - LEAST + 1)

        /** Ten to the power [e] in 126 bits, rounded up, as its upper and lower 63. Worked out when first used. */
        private fun power(e: Int): LongArray = powers.get(e - LEAST) ?: run {
            val drop = log2OfPower10(e) - 125
            val ten = BigInteger.TEN.pow(Math.abs(e))
            val g = (if (e >= 0) ten.shiftRight(drop) else BigInteger.ONE.shiftLeft(-drop).divide(ten)).add(BigInteger.ONE)
            longArrayOf(g.shiftRight(63).toLong(), g.toLong() and MASK).also { powers.set(e - LEAST, it) }
        }

        /** The upper part of g * c. Its last bit is set if anything below it was. */
        private fun scaled(g: LongArray, c: Long): Long {
            val middle = (g[0] * c ushr 1) + upper(g[1], c)
            return upper(g[0], c) + (middle ushr 63) or ((middle and MASK) + MASK ushr 63)
        }

        /** The upper 64 bits of the product of two numbers that are not negative. (`Math.multiplyHigh` is not in older Androids.) */
        private fun upper(a: Long, b: Long): Long {
            val low = 0xFFFF_FFFFL
            val a1 = a ushr 32
            val a0 = a and low
            val b1 = b ushr 32
            val b0 = b and low
            val t = a1 * b0 + (a0 * b0 ushr 32)
            return a1 * b1 + (t ushr 32) + ((t and low) + a0 * b1 ushr 32)
        }
    }
}
