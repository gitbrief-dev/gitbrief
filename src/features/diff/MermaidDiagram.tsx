/// <reference types="vite/client" />
import script from "mermaid/dist/mermaid.min.js?url";
import { useEffect, useState } from "react";

/** Keep repository content out of the app DOM, including during Mermaid's
 * temporary layout. The sandbox isolates the origin and blocks top-level navigation.
 * Pass the source as a message and display the result only as a static image. */
function createRenderer() {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;left:-10000px;width:1200px;visibility:hidden";
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const ready = new Promise<void>((resolve) => {
    frame.onload = () => resolve();
  });
  frame.srcdoc = `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'">
    <script nonce="${nonce}" src="${script}"></script>
    <script nonce="${nonce}">
      let id=0;
      const diagrams=new Map();
      window.onmessage=async ({source,data,ports})=>{
        if(source!==parent || !ports[0]) return;
        try {
          if (!diagrams.has(data)) diagrams.set(data,mermaid.render("diagram"+(++id),data));
          const {svg}=await diagrams.get(data);
          ports[0].postMessage(svg);
        } catch {
          ports[0].postMessage(null);
        }
      };
      mermaid.initialize({startOnLoad:false,securityLevel:"strict",theme:"dark",htmlLabels:false,
        suppressErrorRendering:true,secure:["secure","securityLevel","startOnLoad","htmlLabels",
          "flowchart","suppressErrorRendering","dompurifyConfig","maxTextSize","maxEdges"]});
    </script>`;
  document.body.append(frame);
  return { frame, ready, users: 0 };
}

let renderer: ReturnType<typeof createRenderer> | null = null;

/** Share a single runtime across both panes while diagrams are being drawn. */
function renderDiagram(source: string, receive: (url: string | null) => void) {
  renderer ??= createRenderer();
  const runtime = renderer;
  runtime.users++;
  const { port1, port2 } = new MessageChannel();
  let active = true;
  function release() {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    port1.close();
    if (--runtime.users === 0) {
      runtime.frame.remove();
      renderer = null;
    }
  }
  const timer = setTimeout(() => {
    release();
    receive(null);
  }, 15000);
  port1.onmessage = ({ data }) => {
    if (!active) return;
    release();
    receive(
      typeof data === "string"
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data)}`
        : null,
    );
  };
  void runtime.ready.then(() => {
    if (active) runtime.frame.contentWindow?.postMessage(source, "*", [port2]);
  });
  return release;
}

export function MermaidDiagram({ source, change }: { source: string; change?: string }) {
  const [expanded, setExpanded] = useState(false);
  // Undefined while drawing, null when the original text must be shown.
  const [url, setUrl] = useState<string | null>();
  useEffect(() => {
    if (!source.trim() || source.length > 50000) {
      setUrl(null);
      return;
    }
    return renderDiagram(source, setUrl);
  }, [source]);
  return (
    <figure className="gb-mermaid" data-markdown-change={change}>
      {url ? (
        <button
          type="button"
          aria-label="図を拡大"
          aria-pressed={expanded}
          title={expanded ? "元の大きさに戻す" : "図を拡大"}
          onClick={() => setExpanded((value) => !value)}
        >
          <img src={url} alt="Mermaid 図" onError={() => setUrl(null)} />
        </button>
      ) : url === null ? (
        <>
          <figcaption>
            図を描画できません。
            {source.length > 50000 ? "文字数が上限を超えています。" : "原文を表示します。"}
          </figcaption>
          <pre>
            <code>{source}</code>
          </pre>
        </>
      ) : (
        <span>図を描画しています…</span>
      )}
    </figure>
  );
}
