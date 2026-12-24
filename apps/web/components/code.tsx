"use client";
import { useState } from "react";

const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?/g;

function highlight(json: string) {
  const parts = [];
  let last = 0;
  for (const match of json.matchAll(TOKEN)) {
    parts.push(json.slice(last, match.index));
    const [text, quoted, colon] = match;
    parts.push(<span key={match.index} className={colon ? "k" : quoted ? "s" : "n"}>{text}</span>);
    last = match.index + text.length;
  }
  return [...parts, json.slice(last)];
}

export function Code({ text, json = false, label = "code" }: { text: string; json?: boolean; label?: string }) {
  const [state, setState] = useState("Copy");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("Copied");
    } catch {
      setState("Copy failed");
    }
    setTimeout(() => setState("Copy"), 1600);
  };
  return (
    <div className={json ? "code light" : "code"}>
      <button type="button" className="copy" onClick={copy} aria-label={`Copy ${label}`} aria-live="polite">{state}</button>
      {/* Focusable, so keyboard users can scroll it. */}
      <pre tabIndex={0}>{json && text.length < 200_000 ? highlight(text) : text}</pre>
    </div>
  );
}
