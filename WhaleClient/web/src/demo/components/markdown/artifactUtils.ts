export type ArtifactKind = "html" | "svg";
export const ARTIFACT_ERROR_MARKER = "whale-artifact-runtime-v1";
export const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none';";

export function identifyArtifact(language: string, code: string): ArtifactKind | null {
  const lang = language.toLowerCase().trim();
  if (lang === "svg" || (lang === "xml" && /<svg\b/i.test(code))) return "svg";
  if (
    (lang === "html" || lang === "htm") &&
    (code.length >= 120 || /<!doctype\s+html\b|<(?:html|body|style|script|canvas)\b/i.test(code))
  )
    return "html";
  return null;
}

export function artifactTitle(code: string, kind: ArtifactKind): string {
  const title = code
    .match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return title
    ? Array.from(title).slice(0, 64).join("")
    : kind === "html"
      ? "HTML 交互预览"
      : "SVG 图形预览";
}

/** mdast's source span starts at the opening fence, including in lists/quotes. */
export function isFenceClosed(raw: string, value?: string): boolean {
  const lines = raw.split(/\r\n|\n|\r/);
  const opening = lines[0]?.match(/^(`{3,}|~{3,})/);
  if (!opening || lines.length < 2) return false;
  // A closing-looking line retained by mdast is still source (for example > ```).
  if (value && lines.length !== value.split(/\r\n|\n|\r/).length + 2) return false;
  const fence = opening[1];
  const last = lines.at(-1)?.replace(/^[\t >]*/, "") ?? "";
  return new RegExp(`^${fence[0]}{${fence.length},}[\\t ]*$`).test(last);
}

// Installed before all generated markup. Each iframe document gets fresh storage.
const runtime = `<script>(() => {
  const report = (value) => {
    let message;
    try { message = value instanceof Error ? value.message : String(value); }
    catch { message = 'Unknown runtime error'; }
    window.parent.postMessage({ artifactRuntime: '${ARTIFACT_ERROR_MARKER}', message: message.slice(0, 2000) }, '*');
  };
  window.addEventListener('error', (event) => report(event.message || 'Resource error'));
  window.addEventListener('unhandledrejection', (event) => report(event.reason));
  for (const name of ['localStorage', 'sessionStorage']) {
    const values = new Map();
    const storage = new Proxy({
      get length() { return values.size; },
      key(index) { return Array.from(values.keys())[Number(index)] ?? null; },
      getItem(key) { return values.get(String(key)) ?? null; },
      setItem(key, value) { values.set(String(key), String(value)); },
      removeItem(key) { values.delete(String(key)); },
      clear() { values.clear(); }
    }, {
      get(target, key) { return key in target ? Reflect.get(target, key) : values.get(String(key)); },
      set(_target, key, value) { values.set(String(key), String(value)); return true; },
      deleteProperty(_target, key) { values.delete(String(key)); return true; }
    });
    try { Object.defineProperty(window, name, { value: storage, configurable: true }); }
    catch (error) { report(error); }
  }
})();</script>`;

export function buildSandboxedHtml(code: string, kind: ArtifactKind, dark: boolean): string {
  const colors = dark
    ? "background:#151517;color:#f9fafb;color-scheme:dark"
    : "background:#fff;color:#0f1115;color-scheme:light";
  const svgStyle =
    kind === "svg"
      ? "body{margin:0;padding:16px;box-sizing:border-box;min-height:100vh;display:grid;place-items:center}svg{max-width:100%;max-height:calc(100vh - 32px);height:auto}"
      : "";
  // Always put trusted head first, even if source starts with a script, comment or malformed head.
  // Function replacers preserve literal $&, $' and $` in generated source.
  const shell = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html{${colors}}${svgStyle}</style>${runtime}</head><body>`;
  return code.replace(/^/, () => shell) + "</body></html>";
}

export function readArtifactError(
  event: MessageEvent,
  frame: Window | null | undefined,
): string | null {
  if (!frame || event.source !== frame) return null;
  const data: unknown = event.data;
  if (
    !data ||
    typeof data !== "object" ||
    !("artifactRuntime" in data) ||
    data.artifactRuntime !== ARTIFACT_ERROR_MARKER ||
    !("message" in data) ||
    typeof data.message !== "string"
  )
    return null;
  return data.message.slice(0, 2000);
}
