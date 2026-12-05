-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.**

-keep,includedescriptorclasses class id.glcode.msync.**$$serializer { *; }
-keepclassmembers class id.glcode.msync.** {
    *** Companion;
}
-keepclasseswithmembers class id.glcode.msync.** {
    kotlinx.serialization.KSerializer serializer(...);
}
