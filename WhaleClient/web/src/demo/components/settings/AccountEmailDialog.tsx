import { useEffect, useState } from "react";
import {
  type AccountEmailBinding,
  type AuthUser,
  type StoredAuth,
  finishEmailBinding,
  fetchSelf,
  resendEmailBinding,
  startEmailBinding,
} from "../../../gate/api/auth.js";
import { ApiError } from "../../../gate/api/http.js";
import { useTranslate } from "../../i18n/index.js";
import { Button } from "../base/Button.js";
import { Modal } from "../base/Modal.js";
import { showToast } from "../base/toastState.js";
import {
  AccountVerificationFields,
  isAccountVerificationReady,
  useAccountVerificationMethod,
} from "./AccountVerificationFields.js";
import styles from "./AccountPanel.module.css";

type Props = {
  auth: StoredAuth;
  profile: AuthUser | null;
  mode: "bind" | "change";
  onUpdated: (user: AuthUser) => void;
  onClose: () => void;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const AccountEmailDialog = (props: Props) => {
  const t = useTranslate();
  const isChange = props.mode === "change";
  const currentEmail = props.profile?.email || props.auth.user?.email || "";
  const skipProof =
    props.mode === "bind" &&
    Boolean(
      props.profile?.initial_wechat_email_binding &&
      !props.profile?.has_password &&
      !props.profile?.email &&
      props.profile?.wechat_openid &&
      !props.profile?.phone,
    );
  const [step, setStep] = useState<"confirm" | "form">(isChange ? "confirm" : "form");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [wechatCode, setWechatCode] = useState("");
  const [flow, setFlow] = useState<AccountEmailBinding | null>(null);
  const [newCode, setNewCode] = useState("");
  const [oldCode, setOldCode] = useState("");
  const [resendIn, setResendIn] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const verification = useAccountVerificationMethod(
    props.auth,
    "account.binding.bind",
    step === "form" && !skipProof,
  );

  const counting = resendIn > 0;
  useEffect(() => {
    if (!counting) return;
    const timer = window.setInterval(() => {
      setResendIn((value) => Math.max(0, value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [counting]);

  const verificationReady =
    skipProof || isAccountVerificationReady(verification.method, password, code, wechatCode);
  const verificationBlocked =
    !skipProof &&
    (verification.loading || Boolean(verification.error) || Boolean(verification.unavailableKey));
  const sendDisabled =
    busy || resendIn > 0 || (!flow && (verificationBlocked || !verificationReady));
  const sendLabel =
    resendIn > 0
      ? t("accountEmailResendIn", { seconds: resendIn })
      : flow
        ? t("accountEmailResendAction")
        : t("accountEmailSendAction");

  const send = async () => {
    if (busy || resendIn > 0) return;
    setError("");
    const address = email.trim();
    if (!flow) {
      if (!EMAIL_PATTERN.test(address)) {
        setError(t("whaleInvalid"));
        return;
      }
      if (verificationBlocked || !verificationReady) {
        setError(t("accountVerificationRequired"));
        return;
      }
    }
    setBusy(true);
    try {
      const next = flow
        ? await resendEmailBinding(props.auth, flow.flow_token)
        : await startEmailBinding(
            props.auth,
            address,
            skipProof ? { skipProof: true } : { password, code, wechatCode },
          );
      setFlow(next);
      setResendIn(Math.max(0, next.resend_at - Math.floor(Date.now() / 1000)));
      showToast({ key: "accountEmailCodeSentTo", params: { email: next.email || address } });
    } catch (err) {
      setError((err as Error).message);
      if (err instanceof ApiError && err.retryAfter) {
        setResendIn(err.retryAfter);
      }
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    if (busy || !flow) return;
    if (!newCode.trim() || (flow.old_email_required && !oldCode.trim())) {
      setError(t("accountCodeRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await finishEmailBinding(
        props.auth,
        flow.flow_token,
        newCode.trim(),
        oldCode.trim(),
      );
      const updated = await fetchSelf(props.auth).catch(() => undefined);
      props.onUpdated({
        ...props.profile,
        email: flow.email,
        initial_wechat_email_binding: false,
        ...updated,
      });
      if (result.notification_warning) {
        showToast({ key: "accountEmailUpdatedWarning", type: "error" });
      } else {
        showToast({ key: "accountEmailUpdated" });
      }
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (isChange && step === "confirm") {
    return (
      <Modal
        title={t("accountEmailChangeConfirmTitle")}
        closable
        className={styles.dialog}
        mainClassName={styles.formMain}
        onClose={props.onClose}
        footer={
          <div className={styles.footerActions}>
            <Button
              variant="outlined"
              size="m"
              className={styles.confirmButton}
              onClick={props.onClose}
            >
              {t("accountCancel")}
            </Button>
            <Button
              variant="primary"
              size="m"
              className={styles.confirmButton}
              onClick={() => setStep("form")}
            >
              {t("accountEmailChangeConfirmAction")}
            </Button>
          </div>
        }
      >
        <p className={styles.dialogText}>
          {t("accountEmailChangeConfirmText1", { email: currentEmail })}
        </p>
        <p className={styles.dialogText}>
          <strong className={styles.dialogStrong}>{t("accountEmailChangeConfirmText2")}</strong>{" "}
          {t("accountEmailChangeConfirmText3")}
        </p>
      </Modal>
    );
  }

  const emailLabel = isChange ? t("accountEmailNewLabel") : t("accountEmailLabel");
  const emailPlaceholder = isChange
    ? t("accountEmailNewPlaceholder")
    : t("accountEmailPlaceholder");
  const confirmLabel = isChange ? t("accountEmailConfirmChangeAction") : t("bindingConfirm");

  return (
    <Modal
      title={t(isChange ? "accountEmailChangeTitle" : "accountEmailBindTitle")}
      closable
      className={styles.formDialog}
      mainClassName={styles.formMain}
      onClose={props.onClose}
      footer={
        <div className={styles.footerActions}>
          <Button
            variant="outlined"
            size="m"
            className={styles.confirmButton}
            disabled={busy}
            onClick={props.onClose}
          >
            {t("accountCancel")}
          </Button>
          <Button
            variant="primary"
            size="m"
            className={styles.confirmButton}
            disabled={
              busy ||
              !flow ||
              !newCode.trim() ||
              (Boolean(flow?.old_email_required) && !oldCode.trim())
            }
            onClick={() => void finish()}
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <label className={styles.field}>
        <span className={styles.fieldLabel}>{emailLabel}</span>
        <div className={styles.inputRow}>
          <input
            className={styles.input}
            type="email"
            name="security-email"
            autoComplete="email"
            value={email}
            disabled={Boolean(flow) || busy}
            placeholder={emailPlaceholder}
            onChange={(event) => setEmail(event.target.value)}
          />
          <Button
            variant="outlined"
            size="m"
            className={styles.sendButton}
            disabled={sendDisabled}
            onClick={() => void send()}
          >
            {sendLabel}
          </Button>
        </div>
      </label>

      {!flow && !skipProof ? (
        <>
          {verification.loading ? <p className={styles.hint}>{t("accountVerifyLoading")}</p> : null}
          {verification.error ? <p className={styles.error}>{verification.error}</p> : null}
          {verification.unavailableKey ? (
            <p className={styles.error}>{t(verification.unavailableKey)}</p>
          ) : null}
          {verification.method === "password" ? (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t("accountCurrentPasswordLabel")}</span>
              <input
                className={styles.input}
                type="password"
                name="account-verification-password"
                autoComplete="current-password"
                value={password}
                placeholder={t("accountPasswordCurrentPlaceholder")}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
          ) : (
            <AccountVerificationFields
              method={verification.method}
              password={password}
              code={code}
              wechatCode={wechatCode}
              onPasswordChange={setPassword}
              onCodeChange={setCode}
              onWechatCodeChange={setWechatCode}
            />
          )}
        </>
      ) : null}

      {flow ? (
        <>
          <p className={styles.hint}>
            {t("accountEmailCodeSentTo", { email: flow.email || email.trim() })}
          </p>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t("accountEmailNewCodeLabel")}</span>
            <input
              className={styles.input}
              name="new-email-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={newCode}
              placeholder={t("accountEmailNewCodePlaceholder")}
              onChange={(event) => setNewCode(event.target.value)}
            />
          </label>
          {flow.old_email_required ? (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t("accountEmailOldCodeLabel")}</span>
              <input
                className={styles.input}
                name="old-email-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={oldCode}
                placeholder={t("accountEmailOldCodePlaceholder")}
                onChange={(event) => setOldCode(event.target.value)}
              />
            </label>
          ) : null}
        </>
      ) : null}

      {error ? <p className={styles.error}>{error}</p> : null}
    </Modal>
  );
};
