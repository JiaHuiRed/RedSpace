// Main and the bundled engine share a process-local installation profile.
// Child shells that start a source build must get their own development profile.
const key = Symbol.for("ai.redspace.desktop.bundledResources")
const processProfile = globalThis as typeof globalThis & { [key]?: string }

export function setBundledResources(directory?: string) {
  if (directory) processProfile[key] = directory
  else delete processProfile[key]
}

export function bundledResources() {
  return processProfile[key]
}

export function profileName() {
  return bundledResources() ? "redspace" : "redcode"
}

export function profileDirectory() {
  return `.${profileName()}`
}
