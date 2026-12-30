package net.painetwork.device

import com.goterl.lazysodium.Sodium
import com.goterl.lazysodium.SodiumAndroid

/** libsodium, from the library file inside the lazysodium-android package. */
internal fun loadSodium(): Sodium = SodiumAndroid()
