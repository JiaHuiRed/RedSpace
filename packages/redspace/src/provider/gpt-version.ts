// Model admission and prompt placement use the same wire ID grammar but different floors.
// Compare components separately: 6.10 is newer than 6.2.
export function gptAtLeast(apiID: string, major: number, minor = 0) {
  const version = /(?:^|\/)gpt-(\d+)(?:\.(\d+))?(?:[.-]|$)/.exec(apiID)
  if (!version) return false
  const actual = Number(version[1])
  return actual > major || (actual === major && Number(version[2] ?? 0) >= minor)
}
