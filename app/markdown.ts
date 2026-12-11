import { TextView, type MarkdownExtension } from "nsh/base";

/** Reports use the source verbatim; chat keeps single-line breaks (NSH's preserveLineBreaks, outside code and
 * tables). HTML is interpreted by TextView's native document parser, never a browser/WebView. */
export function parseHubMarkdown(text: string, report = false, extensions: MarkdownExtension[] = []) {
  return TextView.parse(text, { math: false, html: true, preserveLineBreaks: !report }, extensions);
}
