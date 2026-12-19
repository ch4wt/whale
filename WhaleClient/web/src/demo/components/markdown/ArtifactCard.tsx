import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslate } from "../../i18n/index.js";
import { useTheme } from "../../app/theme.js";
import { sanitizeExportBasename, triggerBlobDownload } from "../../features/conv-share/filename.js";
import { Button } from "../base/Button.js";
import { Modal } from "../base/Modal.js";
import { CopyButton } from "../messages/CopyButton.js";
import {
  artifactTitle,
  buildSandboxedHtml,
  readArtifactError,
  type ArtifactKind,
} from "./artifactUtils.js";
import "./artifact.css";

type ArtifactProps = { code: string; kind: ArtifactKind; ready: boolean; source: ReactNode };

export function ArtifactCard(props: ArtifactProps) {
  const t = useTranslate();
  const [mode, setMode] = useState<"preview" | "code" | null>(null);
  let title = artifactTitle(props.code, props.kind);
  if (title === "HTML 交互预览") title = t("artifactHtmlTitle");
  if (title === "SVG 图形预览") title = t("artifactSvgTitle");
  return (
    <div className="whale-artifact-card">
      <div className="whale-artifact-heading">
        <strong>{title}</strong>
        <span>{props.kind.toUpperCase()}</span>
      </div>
      <div className="whale-artifact-actions">
        <span role="status">{t(props.ready ? "artifactReady" : "artifactGenerating")}</span>
        <Button
          size="s"
          variant="primary"
          disabled={!props.ready}
          onClick={() => setMode("preview")}
        >
          {t("artifactPreview")}
        </Button>
        <Button size="s" variant="primary" onClick={() => setMode("code")}>
          {t("artifactCode")}
        </Button>
      </div>
      {mode && (
        <ArtifactPanel {...props} title={title} initialMode={mode} onClose={() => setMode(null)} />
      )}
    </div>
  );
}

function ArtifactPanel(
  props: ArtifactProps & { title: string; initialMode: "preview" | "code"; onClose: () => void },
) {
  const t = useTranslate();
  const theme = useTheme();
  const [mode, setMode] = useState(props.initialMode);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const sandboxedHtml = useMemo(
    () => buildSandboxedHtml(props.code, props.kind, theme === "dark"),
    [props.code, props.kind, theme],
  );
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const message = readArtifactError(event, iframeRef.current?.contentWindow);
      if (message !== null) setError(message);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  useEffect(() => {
    const body = document.body;
    const root = document.documentElement;
    const saved = ["position", "top", "left", "width", "overflow"].map((key) => [
      key,
      body.style.getPropertyValue(key),
      body.style.getPropertyPriority(key),
    ]);
    const rootOverflow = root.style.overflow;
    const x = window.scrollX;
    const y = window.scrollY;
    const previousFocus = document.activeElement;
    Object.assign(body.style, {
      position: "fixed",
      top: `-${y}px`,
      left: `-${x}px`,
      width: "100%",
      overflow: "hidden",
    });
    root.style.overflow = "hidden";
    const dialog = panelRef.current?.closest('[role="dialog"]');
    const controls = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), iframe, [tabindex="0"]') ??
          [],
      );
    controls()[0]?.focus();
    const trapFocus = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = controls();
      const first = items[0];
      const last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", trapFocus);
    return () => {
      document.removeEventListener("keydown", trapFocus);
      for (const [key, value, priority] of saved) body.style.setProperty(key, value, priority);
      root.style.overflow = rootOverflow;
      window.scrollTo(x, y);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
    };
  }, []);
  return (
    <Modal
      title={props.title}
      closable
      onClose={props.onClose}
      className="whale-artifact-panel"
      mainClassName="whale-artifact-main"
    >
      <div ref={panelRef} className="whale-artifact-body">
        <div className="whale-artifact-toolbar">
          <Button
            size="s"
            variant="outlined"
            aria-pressed={mode === "preview"}
            disabled={!props.ready}
            onClick={() => setMode("preview")}
          >
            {t("artifactPreview")}
          </Button>
          <Button
            size="s"
            variant="outlined"
            aria-pressed={mode === "code"}
            onClick={() => setMode("code")}
          >
            {t("artifactCode")}
          </Button>
          <Button
            size="s"
            variant="outlined"
            disabled={!props.ready}
            onClick={() => {
              setError(null);
              setRevision((value) => value + 1);
            }}
          >
            {t("artifactRefresh")}
          </Button>
          <CopyButton text={props.code} />
          <Button
            size="s"
            variant="outlined"
            onClick={() =>
              triggerBlobDownload(
                new Blob([props.code], {
                  type:
                    props.kind === "svg"
                      ? "image/svg+xml;charset=utf-8"
                      : "text/html;charset=utf-8",
                }),
                `${sanitizeExportBasename(props.title, "preview")}.${props.kind}`,
              )
            }
          >
            {t("artifactDownload")}
          </Button>
        </div>
        {error !== null && (
          <div role="alert" className="whale-artifact-error">
            {error}
          </div>
        )}
        {!props.ready && <div role="status">{t("artifactGenerating")}</div>}
        {mode === "preview" && props.ready ? (
          <iframe
            key={revision}
            ref={iframeRef}
            title={props.title}
            srcDoc={sandboxedHtml}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            className="whale-artifact-frame"
          />
        ) : (
          <div className="whale-artifact-source" tabIndex={0}>
            {props.source}
          </div>
        )}
      </div>
    </Modal>
  );
}
