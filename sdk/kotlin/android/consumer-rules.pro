# Applied to every app that uses this package. JNA finds classes, fields and methods by their names, from native code.
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class com.goterl.lazysodium.Sodium { *; }
-keep class com.goterl.lazysodium.SodiumAndroid { *; }
# Parts of JNA that are for desktop systems.
-dontwarn java.awt.**
