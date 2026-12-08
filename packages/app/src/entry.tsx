// @refresh reload

import * as Sentry from "@sentry/solid"
import { Router, type BaseRouterProps } from "@solidjs/router"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { type Platform, PlatformProvider } from "@/context/platform"
import { dict as en } from "@/i18n/en"
import { dict as zh } from "@/i18n/zh"
import { handleNotificationClick } from "@/utils/notification-click"
import { readDefaultServerUrl, resolveBrowserConnection, writeDefaultServerUrl } from "@/utils/browser-server"
import { WEB_V1_BASE } from "@/utils/web-paths"
import pkg from "../package.json"
import { ServerConnection } from "./context/server"

const getLocale = () => {
  if (typeof navigator !== "object") return "en" as const
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const language of languages) {
    if (!language) continue
    if (language.toLowerCase().startsWith("zh")) return "zh" as const
  }
  return "en" as const
}

const getRootNotFoundError = () => {
  const key = "error.dev.rootNotFound" as const
  const locale = getLocale()
  return locale === "zh" ? (zh[key] ?? en[key]) : en[key]
}

const notify: Platform["notify"] = async (title, description, href) => {
  if (!("Notification" in window)) return false

  const permission =
    Notification.permission === "default"
      ? await Notification.requestPermission().catch(() => "denied")
      : Notification.permission

  if (permission !== "granted") return false

  const inView = document.visibilityState === "visible" && document.hasFocus()
  if (inView) return false

  const notification = new Notification(title, {
    body: description ?? "",
    // 260902 cc 原来写死 https://redcode.dev/...，而那个域名不解析（desktop 那条通知路径
    // 260801 就为此改成本地图标了，注释还在，web 这条漏了）——结果是 web 版通知一直没图标。
    icon: new URL("favicon-96x96-v4.png", document.baseURI).href,
  })

  notification.onclick = () => {
    handleNotificationClick(href)
    notification.close()
  }
  return true
}

const openLink: Platform["openLink"] = (url) => {
  window.open(url, "_blank")
}

const back: Platform["back"] = () => {
  window.history.back()
}

const forward: Platform["forward"] = () => {
  window.history.forward()
}

const restart: Platform["restart"] = async () => {
  window.location.reload()
}

const root = document.getElementById("root")
if (!(root instanceof HTMLElement) && import.meta.env.DEV) {
  throw new Error(getRootNotFoundError())
}

const WebV1Router = (props: BaseRouterProps) => <Router {...props} base={WEB_V1_BASE} />

const platform: Platform = {
  platform: "web",
  mobileCompanion: navigator.userAgent.includes("RedCodeMobileCompanion/"),
  version: pkg.version,
  openLink,
  back,
  forward,
  restart,
  notify,
  getDefaultServer: async () => {
    const stored = readDefaultServerUrl()
    return stored ? ServerConnection.Key.make(stored) : null
  },
  setDefaultServer: writeDefaultServerUrl,
}

if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE ?? `web@${pkg.version}`,
    initialScope: {
      tags: {
        platform: "web",
      },
    },
    integrations: (integrations) => {
      return integrations.filter(
        (i) => i.name !== "Breadcrumbs" && !(import.meta.env.REDCODE_CHANNEL === "prod" && i.name === "GlobalHandlers"),
      )
    },
  })
}

if (root instanceof HTMLElement) {
  const { page, defaultUrl } = resolveBrowserConnection()
  render(
    () => (
      <PlatformProvider value={platform}>
        <AppBaseProviders>
          <AppInterface
            defaultServer={ServerConnection.Key.make(defaultUrl)}
            servers={[page]}
            router={WebV1Router}
            disableHealthCheck
          />
        </AppBaseProviders>
      </PlatformProvider>
    ),
    root,
  )
}
