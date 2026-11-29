import { toolAttachmentReference } from "@redcode-ai/core/util/tool-attachment"
import type { MessageV2 } from "@/session/message-v2"

function dataOffset(url: string) {
  if (!url.startsWith("data:")) return
  const comma = url.indexOf(",")
  if (comma > 0 && url.slice(5, comma).endsWith(";base64")) return comma + 1
}

export function referenceToolAttachments(part: MessageV2.Part): MessageV2.Part {
  if (part.type !== "tool" || part.state.status !== "completed") return part
  const attachments = part.state.attachments
  if (!attachments?.some((file) => dataOffset(file.url) !== undefined)) return part
  return {
    ...part,
    state: {
      ...part.state,
      attachments: attachments.map((file, index) =>
        dataOffset(file.url) === undefined ? file : { ...file, url: toolAttachmentReference(index) },
      ),
    },
  }
}

export function readToolAttachment(part: MessageV2.Part, index: number, preview: boolean) {
  if (part.type !== "tool" || part.state.status !== "completed") return
  const file = part.state.attachments?.[index]
  if (!file || (preview && file.metadata?.trust === "untrusted")) return
  const offset = dataOffset(file.url)
  if (offset === undefined) return
  const bytes = Buffer.from(file.url.slice(offset), "base64")
  if (!bytes.byteLength) return
  return { mime: file.mime, bytes }
}
