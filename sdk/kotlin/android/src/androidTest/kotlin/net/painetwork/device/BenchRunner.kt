package net.painetwork.device

import android.os.Bundle
import androidx.test.runner.AndroidJUnitRunner
import java.io.File

/** Gives the interoperability tests the settings of the bench, which test-on-device.mjs puts into a file of this app. */
class BenchRunner : AndroidJUnitRunner() {
    override fun onCreate(arguments: Bundle) {
        val settings = File(targetContext.filesDir, "bench.json")
        if (settings.exists()) System.setProperty("pai.bench", settings.readText())
        if (arguments.getString("requireInterop") == "1") System.setProperty("pai.requireInterop", "1")
        super.onCreate(arguments)
    }
}
