-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.**

-keep,includedescriptorclasses class id.glcode.msync.**$$serializer { *; }
-keepclassmembers class id.glcode.msync.** {
    *** Companion;
}
-keepclasseswithmembers class id.glcode.msync.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Preserve JNA + UniFFI generated Rust FFI bindings (libmsync_uniffi.so)
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class uniffi.msync_uniffi.** { *; }
-dontwarn com.sun.jna.**
-dontwarn java.awt.**
