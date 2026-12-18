import { useState } from "react";
import {
  type AuthUser,
  type StoredAuth,
  changePassword,
  fetchSelf,
} from "../../../gate/api/auth.js";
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
  onUpdated: (user: AuthUser) => void;
  onClose: () => void;
};

export const AccountPasswordDialog = (props: Props) => {
  const t = useTranslate();
  const hasPassword = Boolean(props.profile?.has_password ?? props.auth.user?.has_password);
  const scope = hasPassword ? "account.password.change" : "account.password.set";
  const verification = useAccountVerificationMethod(props.auth, scope);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [code, setCode] = useState("");
  const [wechatCode, setWechatCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const newPasswordValid = newPassword.length >= 8 && newPassword.length <= 128;
  const verificationReady = isAccountVerificationReady(
    verification.method,
    currentPassword,
    code,
    wechatCode,
  );
  const verificationBlocked =
    verification.loading || Boolean(verification.error) || Boolean(verification.unavailableKey);
  const canSubmit =
    newPasswordValid &&
    (!hasPassword || Boolean(currentPassword)) &&
    verificationReady &&
    !verificationBlocked;

  const save = async () => {
    if (busy) return;
    if (!canSubmit) {
      setError(t("accountVerificationRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await changePassword(props.auth, currentPassword, newPassword, {
        hasPassword,
        code,
        wechatCode,
      });
      const updated = await fetchSelf(props.auth).catch(() => undefined);
      props.onUpdated(updated ?? { ...props.profile, has_password: true });
      showToast({ key: "accountPasswordUpdated" });
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t(hasPassword ? "accountPasswordDialogTitle" : "accountPasswordSetTitle")}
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
            disabled={busy || !canSubmit}
            onClick={() => void save()}
          >
            {t("accountSave")}
          </Button>
        </div>
      }
    >
      {hasPassword ? (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t("accountCurrentPasswordLabel")}</span>
          <input
            className={styles.input}
            type="password"
            name="current-password"
            autoComplete="current-password"
            value={currentPassword}
            placeholder={t("accountPasswordCurrentPlaceholder")}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
        </label>
      ) : null}

      {verification.loading ? <p className={styles.hint}>{t("accountVerifyLoading")}</p> : null}
      {verification.error ? <p className={styles.error}>{verification.error}</p> : null}
      {verification.unavailableKey ? (
        <p className={styles.error}>{t(verification.unavailableKey)}</p>
      ) : null}
      {verification.method === "password" ? null : (
        <AccountVerificationFields
          method={verification.method}
          password={currentPassword}
          code={code}
          wechatCode={wechatCode}
          onPasswordChange={setCurrentPassword}
          onCodeChange={setCode}
          onWechatCodeChange={setWechatCode}
        />
      )}

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t("accountNewPasswordLabel")}</span>
        <input
          className={styles.input}
          type="password"
          name="new-password"
          autoComplete="new-password"
          value={newPassword}
          placeholder={t("accountPasswordNewPlaceholder")}
          onChange={(event) => setNewPassword(event.target.value)}
        />
      </label>
      <p className={styles.hint}>{t("whalePasswordRule")}</p>
      {error ? <p className={styles.error}>{error}</p> : null}
    </Modal>
  );
};
