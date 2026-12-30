package net.painetwork.device

import com.goterl.lazysodium.Sodium
import com.goterl.lazysodium.SodiumJava

/** libsodium, from the library file inside the lazysodium-java package. */
internal fun loadSodium(): Sodium = SodiumJava()
