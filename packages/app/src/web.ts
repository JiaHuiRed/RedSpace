// V2 is the only web entry. The legacy /v1 shell and its one-release fallback are gone:
// /v1 no longer resolves, and old session links are handled by V2 itself.
const csp = document.createElement("meta")
csp.httpEquiv = "Content-Security-Policy"
csp.content = "frame-src about:; object-src 'none'"
document.head.append(csp)
void import("./v2")
