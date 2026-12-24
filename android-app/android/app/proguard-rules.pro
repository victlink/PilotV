# kotlinx.serialization 的 DTO 通过注解生成序列化器，不需要额外规则。
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**

# OkHttp 在 Android 上的可选依赖，缺失时的告警不必保留
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# ZXing 用反射读取部分配置
-keep class com.google.zxing.** { *; }

# @JavascriptInterface 方法通过反射暴露给 WebView，release 混淆必须保留
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
