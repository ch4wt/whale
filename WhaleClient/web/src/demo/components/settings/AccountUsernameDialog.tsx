import { useState } from "react";
import { type AuthUser, type StoredAuth, updateUsername } from "../../../gate/api/auth.js";
import { rememberUser } from "../../../gate/session.js";
import { useTranslate } from "../../i18n/index.js";
import { Button } from "../base/Button.js";
import { Modal } from "../base/Modal.js";
import { showToast } from "../base/toastState.js";
import styles from "./AccountPanel.module.css";

type Props = {
  auth: StoredAuth;
  profile: AuthUser | null;
  displayName: string;
  onUpdated: (user: AuthUser) => void;
  onClose: () => void;
};

export const AccountUsernameDialog = (props: Props) => {
  const t = useTranslate();
  const [name, setName] = useState(props.displayName === "-" ? "" : props.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const nextRename = props.profile?.username_next_change_at
    ? new Date(props.profile.username_next_change_at)
    : null;
  const renameLocked = Boolean(nextRename && nextRename.getTime() > Date.now());
  const hint =
    renameLocked && nextRename
      ? t("whaleNext", { date: nextRename.toLocaleString() })
      : t("whaleRule");

  const save = async () => {
    if (busy || renameLocked) return;
    const nextName = name.trim();
    if (!nextName) {
      setError(t("whaleRule"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const updated = await updateUsername(props.auth, nextName);
      rememberUser(updated.username || nextName);
      props.onUpdated(updated);
      showToast({ key: "accountUsernameUpdated" });
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("whaleRename")}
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
            disabled={busy || renameLocked || !name.trim() || name.trim() === props.displayName}
            onClick={() => void save()}
          >
            {t("accountSave")}
          </Button>
        </div>
      }
    >
      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t("accountUsernameLabel")}</span>
        <input
          className={styles.input}
          name="new-username"
          autoComplete="off"
          value={name}
          placeholder={t("accountUsernamePlaceholder")}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <p className={styles.hint}>{hint}</p>
      {error ? <p className={styles.error}>{error}</p> : null}
    </Modal>
  );
};
