export function isCompanionAgent(name: string) {
  return name === "redmind" || name === "auto"
}

// Only for selection state. Never turn a pending Plan request into writable work.
export function companionSelection(name?: string) {
  return name === "auto" ? "auto" : "redmind"
}
