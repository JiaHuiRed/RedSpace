// An application-level file part, never a MIME type to send to a model provider.
export const DOCUMENT_REFERENCE_MIME = "application/x-redspace-document-reference"
export const DOCUMENT_REFERENCE_PATH_BYTES = 1024
export const DOCUMENT_REFERENCE_NAME_BYTES = 255

export function documentReferenceKind(path: string): "xlsx" | "docx" | "pptx" | "pdf" | "markdown" | undefined {
  if (/\.docx$/i.test(path)) return "docx"
  if (/\.pptx$/i.test(path)) return "pptx"
  if (/\.pdf$/i.test(path)) return "pdf"
  if (/\.xlsx$/i.test(path)) return "xlsx"
  if (/\.(?:md|markdown)$/i.test(path)) return "markdown"
}
