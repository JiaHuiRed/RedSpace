import { isWebV1 } from "./utils/web-paths"

if (isWebV1(location.pathname)) {
  document.documentElement.style.backgroundColor = "var(--background-base)"
  document.body.className = "antialiased overscroll-none text-12-regular overflow-hidden"
  const root = document.getElementById("root")
  if (root) root.className = "flex flex-col h-dvh p-px"
  void import("./entry")
} else {
  // Match /v2.html without applying the preview policy to the legacy fallback.
  const csp = document.createElement("meta")
  csp.httpEquiv = "Content-Security-Policy"
  csp.content = "frame-src about:; object-src 'none'"
  document.head.append(csp)
  void import("./v2")
}
