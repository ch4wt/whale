import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { normalizeServer, request } from "../../../gate/api/http.js";
import { loadAuth } from "../../../gate/api/auth.js";
import { useIsMobile, usePreventPageScroll } from "../../app/viewport.js";
import { useTranslate } from "../../i18n/index.js";
import { detectDeviceEnv, isAndroidAppWebView } from "../../utils/deviceEnv.js";
import { Button } from "../../components/base/Button.js";
import { Modal } from "../../components/base/Modal.js";
import "./legal.css";
import "../../components/markdown/markdown.css";

const Markdown = lazy(() =>
  import("../../components/markdown/Markdown.js").then((module) => ({ default: module.Markdown })),
);

export type LegalKind = "user-agreement" | "privacy-policy";

export const getLegalServer = (): string =>
  normalizeServer(loadAuth()?.server ?? localStorage.getItem("whaleclient:server") ?? "");

/** Open synchronously in the click handler so desktop browsers allow the new tab. */
export function useLegalDocument(server: string) {
  const mobile = useIsMobile();
  const [document, setDocument] = useState<LegalKind | null>(null);
  const open = (kind: LegalKind) => {
    if (mobile || detectDeviceEnv() !== "desktop" || isAndroidAppWebView()) {
      setDocument(kind);
      return;
    }
    const url = new URL(location.href);
    url.search = "";
    url.hash = `legal/${kind}?server=${encodeURIComponent(server)}`;
    window.open(url.href, "_blank", "noopener,noreferrer");
  };
  return { document, open, close: () => setDocument(null) };
}

export function LegalDocumentDialog(props: {
  kind: LegalKind;
  server: string;
  onClose: () => void;
}) {
  const t = useTranslate();
  const body = useRef<HTMLDivElement>(null);
  usePreventPageScroll(true);
  useEffect(() => {
    const previous = document.activeElement;
    const dialog = body.current?.closest<HTMLElement>('[role="dialog"]');
    const controls = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex="0"]') ??
          [],
      );
    controls()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = controls();
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) return;
      if (
        event.shiftKey &&
        (document.activeElement === first || !dialog?.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last || !dialog?.contains(document.activeElement))
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      document.removeEventListener("keydown", trap);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <Modal
      title={t(props.kind === "user-agreement" ? "legalUserAgreement" : "legalPrivacyPolicy")}
      closable
      onClose={props.onClose}
      className="whale-legal-dialog"
      mainClassName="whale-legal-scroll"
    >
      <div ref={body}>
        <LegalDocumentBody kind={props.kind} server={props.server} />
      </div>
    </Modal>
  );
}

export function LegalDocumentPage(props: { kind: LegalKind; server: string }) {
  const t = useTranslate();
  const title = t(props.kind === "user-agreement" ? "legalUserAgreement" : "legalPrivacyPolicy");
  useEffect(() => {
    document.title = `${title} - 小虎鲸`;
  }, [title]);
  return (
    <main className="whale-legal-page">
      <LegalDocumentBody kind={props.kind} server={props.server} />
    </main>
  );
}

function LegalDocumentBody(props: { kind: LegalKind; server: string }) {
  const t = useTranslate();
  const [state, setState] = useState<{ content?: string; error?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    // Revalidate on every opening; never reuse a previously opened document.
    request<unknown>(props.server, `/api/${props.kind}`, {
      signal: controller.signal,
      cache: "no-cache",
    })
      .then((content) => {
        if (!controller.signal.aborted)
          setState({ content: typeof content === "string" ? content : "" });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ error: true });
      });
    return () => controller.abort();
  }, [props.kind, props.server, attempt]);
  if (state.error)
    return (
      <div role="alert" className="whale-legal-status">
        <p>{t("legalLoadError")}</p>
        <Button variant="outlined" onClick={() => setAttempt((value) => value + 1)}>
          {t("legalRetry")}
        </Button>
      </div>
    );
  if (state.content === undefined)
    return (
      <p role="status" className="whale-legal-status">
        {t("legalLoading")}
      </p>
    );
  if (!state.content.trim()) return <p className="whale-legal-status">{t("legalEmpty")}</p>;
  // Reuse the chat AST renderer: raw HTML is escaped and links remain text in legal documents.
  return (
    <article
      className="whale-legal-content"
      aria-label={t(props.kind === "user-agreement" ? "legalUserAgreement" : "legalPrivacyPolicy")}
    >
      <Suspense fallback={<p role="status">{t("legalLoading")}</p>}>
        <Markdown content={state.content} loading={false} cacheKey={props.kind} disableLink />
      </Suspense>
    </article>
  );
}
