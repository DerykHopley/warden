// Warden's answer in the Ask Warden panel, its Markdown subset (`chatMarkdown`) built as React elements, never set as
// HTML (#1213; docs/design.md's Chat message row): a paragraph each, a list each, bold, code spans, and http(s) links
// opening in a new tab, as the Fix PR link does.
import type { ReactNode } from "react";
import { chatMarkdown, type Inline } from "./chat-markdown.ts";

function inlineNodes(inlines: Inline[]): ReactNode[] {
  return inlines.map((inline, i) => {
    switch (inline.kind) {
      case "text":
        return inline.text;
      case "strong":
        return <strong key={i}>{inlineNodes(inline.children)}</strong>;
      case "code":
        return <code key={i}>{inline.text}</code>;
      case "link":
        return (
          <a key={i} href={inline.href} target="_blank" rel="noopener noreferrer">
            {inlineNodes(inline.children)}
          </a>
        );
    }
  });
}

/**
 * `text`, Warden's answer, as its paragraphs and lists. An empty answer renders nothing. While it's `streaming`, a bare
 * address at the end of the text so far stays text, as the rest of it may be on its way.
 */
export function ChatAnswer({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return chatMarkdown(text, streaming).map((block, i) => {
    if (block.kind === "paragraph") return <p key={i}>{inlineNodes(block.children)}</p>;
    const items = block.items.map((item, j) => <li key={j}>{inlineNodes(item)}</li>);
    return block.ordered ? (
      <ol key={i} start={block.start === 1 ? undefined : block.start}>
        {items}
      </ol>
    ) : (
      <ul key={i}>{items}</ul>
    );
  });
}
