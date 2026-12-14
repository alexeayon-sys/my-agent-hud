import { useState } from "react";
import { Check, Copy } from "lucide-react";

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="msg-code-block">
      <div className="msg-code-head">
        <span>{lang || "code"}</span>
        <button type="button" className="icon-btn" style={{ width: 22, height: 22 }} onClick={() => void copy()} title="Copy code">
          {copied ? <Check size={12} color="#4ade80" /> : <Copy size={12} />}
        </button>
      </div>
      <pre className="msg-code-pre">{code}</pre>
    </div>
  );
}

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code key={i} className="msg-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

export function MarkdownLite({ text }: { text: string }) {
  const segments = text.split(/(```[^\n]*\n[\s\S]*?```)/g);
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.startsWith("```") && seg.endsWith("```")) {
          const firstNewline = seg.indexOf("\n");
          if (firstNewline !== -1) {
            const lang = seg.slice(3, firstNewline).trim();
            const code = seg.slice(firstNewline + 1, -3).replace(/\n$/, "");
            return <CodeBlock key={idx} lang={lang} code={code} />;
          }
        }
        return <span key={idx}>{renderInlineCode(seg)}</span>;
      })}
    </>
  );
}
