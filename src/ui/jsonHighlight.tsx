import React from 'react';

const JSON_TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;

function highlightLine(line: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of line.matchAll(JSON_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(line.slice(lastIndex, idx));
    }
    const token = match[0];
    let cls = 'tok-num';
    if (token.startsWith('"')) {
      cls = token.endsWith(':') ? 'tok-key' : 'tok-str';
    } else if (token === 'true' || token === 'false') {
      cls = 'tok-bool';
    } else if (token === 'null') {
      cls = 'tok-null';
    }
    if (cls === 'tok-key') {
      const colonIdx = token.lastIndexOf(':');
      nodes.push(
        <span key={key++} className="tok-key">
          {token.slice(0, colonIdx)}
        </span>,
      );
      nodes.push(token.slice(colonIdx));
    } else {
      nodes.push(
        <span key={key++} className={cls}>
          {token}
        </span>,
      );
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes.length ? nodes : line || ' ';
}

export function CodeViewer({ text, forceJson = false }: { text: string; forceJson?: boolean }) {
  let formatted = text;
  let isJson = forceJson;
  const trimmed = text.trim();
  if (
    forceJson ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      formatted = JSON.stringify(JSON.parse(trimmed), null, 2);
      isJson = true;
    } catch {
      // keep raw
    }
  }

  const lines = formatted.split('\n');
  return (
    <div className="code-lines">
      {lines.map((line, i) => (
        <div key={i} className="code-line">
          <span className="code-ln">{i + 1}</span>
          <span className="code-txt">{isJson ? highlightLine(line) : line || ' '}</span>
        </div>
      ))}
    </div>
  );
}
