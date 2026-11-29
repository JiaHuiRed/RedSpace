const referencePrefix = "redcode-attachment:"

export function toolAttachmentReference(index: number) {
  return referencePrefix + index
}

export function toolAttachmentIndex(url: string) {
  if (!url.startsWith(referencePrefix)) return
  const index = Number(url.slice(referencePrefix.length))
  if (Number.isSafeInteger(index) && index >= 0 && toolAttachmentReference(index) === url) return index
}
