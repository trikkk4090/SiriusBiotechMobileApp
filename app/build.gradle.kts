import com.android.build.api.variant.BuildConfigField
import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val releaseApiBaseUrl = providers.gradleProperty("siriusReleaseApiBaseUrl")
val debugApiBaseUrl = providers.gradleProperty("siriusDebugApiBaseUrl").orElse(releaseApiBaseUrl)
val signingFile = providers.environmentVariable("SIRIUS_RELEASE_KEYSTORE").orNull
val signingAlias = providers.environmentVariable("SIRIUS_RELEASE_ALIAS").orNull
val signingStorePassword = providers.environmentVariable("SIRIUS_RELEASE_STORE_PASSWORD").orNull
val signingKeyPassword = providers.environmentVariable("SIRIUS_RELEASE_KEY_PASSWORD").orNull
val hasSigningKey = listOf(signingFile, signingAlias, signingStorePassword, signingKeyPassword).all { !it.isNullOrBlank() }

val sbsNavigator = rootProject.file(providers.gradleProperty("sbsNavigatorDir").get())
val sbsCore = sbsNavigator.resolve("src/main/java/com/gmcnav/navi/core")
val sbsMap = sbsNavigator.resolve("src/main/assets/map")
val sbsMapFiles = listOf("places.json", "stairs.json", "walked.json", "nav1.u16", "nav2.u16", "nav3.u16")
val sbsAssets = layout.buildDirectory.dir("generated/sbs-navigation-assets")

check(sbsCore.resolve("Planner.kt").isFile && sbsMapFiles.all { sbsMap.resolve(it).isFile }) {
    "sbsNavigatorDir must contain the navigator module and its complete routing assets: ${sbsNavigator.path}"
}

val stageSbsNavigation = tasks.register<Sync>("stageSbsNavigation") {
    from(sbsMap) {
        include(sbsMapFiles)
        into("sbs/map")
    }
    into(sbsAssets)
}
tasks.named("preBuild").configure { dependsOn(stageSbsNavigation) }

android {
    namespace = "ru.sirius.biotech"
    compileSdk = 35

    defaultConfig {
        applicationId = "ru.sirius.biotech"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    buildFeatures { compose = true; buildConfig = true }
    sourceSets.named("main") {
        java.srcDir("src/sbs/java")
        java.srcDir(sbsCore)
        assets.srcDir(sbsAssets)
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    signingConfigs {
        if (hasSigningKey) create("official") {
            storeFile = rootProject.file(signingFile!!)
            storePassword = signingStorePassword
            keyAlias = signingAlias
            keyPassword = signingKeyPassword
        }
    }
    buildTypes {
        release {
            if (hasSigningKey) signingConfig = signingConfigs.getByName("official")
        }
        create("vps") {
            initWith(getByName("release"))
            matchingFallbacks += "release"
            applicationIdSuffix = ".vps"
            signingConfig = signingConfigs.getByName("debug")
            isDebuggable = false
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        debug {
            isDebuggable = false
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        create("local") {
            initWith(getByName("debug"))
            matchingFallbacks += "debug"
            applicationIdSuffix = ".local"
            signingConfig = signingConfigs.getByName("debug")
            buildConfigField("String", "API_BASE_URL", "\"http://10.0.2.2:8080/\"")
        }
    }
}

val requireOfficialKey = tasks.register("requireOfficialKey") {
    doLast {
        check(hasSigningKey && !signingAlias.equals("androiddebugkey", ignoreCase = true) &&
            !rootProject.file(signingFile!!).name.equals("debug.keystore", ignoreCase = true)) {
            "Configure a separate SIRIUS_RELEASE_KEYSTORE, SIRIUS_RELEASE_ALIAS, SIRIUS_RELEASE_STORE_PASSWORD and SIRIUS_RELEASE_KEY_PASSWORD"
        }
    }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach { dependsOn(requireOfficialKey) }

androidComponents.onVariants { variant ->
    if (variant.buildType !in setOf("release", "vps", "debug")) return@onVariants
    val primary = variant.buildType == "debug"
    if (primary) variant.outputs.forEach {
        it.versionCode.set(3)
        it.versionName.set("0.1.2")
    }
    val apiBaseUrl = (if (primary) debugApiBaseUrl else releaseApiBaseUrl).orElse(providers.provider {
        throw GradleException("Set -PsiriusReleaseApiBaseUrl to the deployed HTTPS API base URL.")
    })
    variant.buildConfigFields.put("API_BASE_URL", apiBaseUrl.map { value ->
        val url = URI.create(value)
        require(url.scheme == "https" && url.host != null && url.port in -1..65535 && url.port != 0 &&
            url.userInfo == null && url.query == null && url.fragment == null) {
            "Expected an HTTPS API URL without credentials, query or fragment. For local HTTP use :app:assembleLocal."
        }
        BuildConfigField("String", "\"${url.toASCIIString()}\"", null)
    })
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}



// Lock the compile and runtime graphs for each APK variant.
configurations.configureEach {
    if (name.endsWith("CompileClasspath") || name.endsWith("RuntimeClasspath")) {
        resolutionStrategy.activateDependencyLocking()
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.activity:activity-compose:1.10.0")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.navigation:navigation-compose:2.8.5")
}
