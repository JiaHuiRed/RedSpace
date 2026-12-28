import { sentryVitePlugin } from "@sentry/vite-plugin"
import { fileURLToPath } from "node:url"
import { defineConfig, type UserConfig } from "vite"
import desktopPlugin from "./vite.js"

const sentry =
  process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT
    ? sentryVitePlugin({
        authToken: process.env.SENTRY_AUTH_TOKEN,
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        telemetry: false,
        release: {
          name: process.env.SENTRY_RELEASE ?? process.env.VITE_SENTRY_RELEASE,
        },
        sourcemaps: {
          assets: "./dist/**",
          filesToDeleteAfterUpload: "./dist/**/*.map",
        },
      })
    : false

export default defineConfig(({ mode }): UserConfig => {
  const mobile = mode === "mobile"
  return {
    plugins: [desktopPlugin, mobile ? false : sentry],
    publicDir: mobile ? false : undefined,
    server: { host: "0.0.0.0", allowedHosts: true, port: 3000 },
    build: {
      target: "esnext",
      sourcemap: !mobile,
      outDir: mobile ? "mobile-build/dist" : undefined,
      rolldownOptions: {
        // Android needs only the session relay and its dependency graph, not the desktop shell.
        input: mobile
          ? { mobile: fileURLToPath(new URL("./mobile.html", import.meta.url)) }
          : {
              main: fileURLToPath(new URL("./index.html", import.meta.url)),
              v2: fileURLToPath(new URL("./v2.html", import.meta.url)),
            },
      },
    },
  }
})
