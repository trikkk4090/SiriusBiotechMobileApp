import com.android.build.api.variant.BuildConfigField
import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val debugApiBaseUrl = providers.gradleProperty("siriusDebugApiBaseUrl").orElse("http://10.0.2.2:8080/")
val releaseApiBaseUrl = providers.gradleProperty("siriusReleaseApiBaseUrl")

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
    buildTypes {
        debug {
            isDebuggable = false
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))

            val url = URI.create(debugApiBaseUrl.get())
            require(url.scheme in setOf("http", "https") && url.host != null && url.userInfo == null && url.query == null && url.fragment == null) {
                "siriusDebugApiBaseUrl must be an HTTP(S) URL without credentials, query, or fragment"
            }
            buildConfigField("String", "API_BASE_URL", "\"${url.toASCIIString()}\"")
        }
        create("expert") {
            initWith(getByName("debug"))
            matchingFallbacks += "debug"
            applicationIdSuffix = ".expert"
            signingConfig = signingConfigs.getByName("debug")
            buildConfigField("String", "API_BASE_URL", "\"http://10.0.2.2:18080/\"")
        }
    }
}

androidComponents.onVariants(androidComponents.selector().withBuildType("release")) { variant ->
    val apiBaseUrl = releaseApiBaseUrl.orElse(providers.provider {
        throw GradleException("Set -PsiriusReleaseApiBaseUrl to the deployed HTTPS API base URL.")
    })
    variant.buildConfigFields.put("API_BASE_URL", apiBaseUrl.map { value ->
        val url = URI.create(value)
        require(url.scheme == "https" && url.host != null && url.userInfo == null && url.query == null && url.fragment == null) {
            "siriusReleaseApiBaseUrl must be an HTTPS URL without credentials, query, or fragment"
        }
        BuildConfigField("String", "\"${url.toASCIIString()}\"", null)
    })
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}



dependencies {
    testImplementation(libs.junit)
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.activity:activity-compose:1.10.0")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.navigation:navigation-compose:2.8.5")
}
