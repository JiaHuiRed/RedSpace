import org.gradle.api.tasks.Sync
import org.gradle.api.tasks.Exec

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
}

val webApp = rootProject.projectDir.resolve("../../packages/app").canonicalFile
val relayWebAssets = webApp.resolve("mobile-build/dist")
val bundledWebAssets = layout.buildDirectory.dir("generated/assets/web")

val buildWebApp by tasks.registering(Exec::class) {
  workingDir(webApp)
  commandLine("bun", "run", "build", "--mode", "mobile")
  inputs.files(
    fileTree(webApp) {
      include("mobile.html", "vite.config.ts", "vite.js", "package.json", "src/**")
    },
  )
  inputs.files(
    fileTree(rootProject.projectDir.resolve("../../packages/sdk/js")) { include("src/**") },
    fileTree(rootProject.projectDir.resolve("../../packages/core")) { include("src/**") },
  )
  outputs.dir(relayWebAssets)
}

val copyWebAssets by tasks.registering(Sync::class) {
  dependsOn(buildWebApp)
  from(relayWebAssets)
  into(bundledWebAssets)
}

android {
  namespace = "ai.redcode.mobile"
  compileSdk = 36

  defaultConfig {
    applicationId = "ai.redcode.mobile"
    minSdk = 26
    targetSdk = 36
    versionCode = 2
    versionName = "0.1.0-lan"
  }

  sourceSets.getByName("main").assets.srcDir(bundledWebAssets)

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  kotlinOptions {
    jvmTarget = "17"
  }
}

tasks.named("preBuild").configure {
  dependsOn(copyWebAssets)
}

dependencies {
  implementation("com.journeyapps:zxing-android-embedded:4.3.0")
  implementation("androidx.webkit:webkit:1.14.0")
  testImplementation("junit:junit:4.13.2")
  testImplementation("org.json:json:20240303")
}
