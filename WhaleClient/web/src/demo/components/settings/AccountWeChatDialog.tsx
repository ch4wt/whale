import { useState } from "react";
import {
  type AuthUser,
  type StoredAuth,
  bindWeChat,
  fetchSelf,
  unbindLocalIdentity,
  verifyAccountOperation,
} from "../../../gate/api/auth.js";
import { signOut } from "../../../gate/session.js";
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
  bound: boolean;
  onUpdated: (user: AuthUser) => void;
  onClose: () => void;
};

export const AccountWeChatDialog = (props: Props) => {
  const t = useTranslate();
  const scope = props.bound ? "account.binding.local_unbind" : "account.binding.bind";
  const verification = useAccountVerificationMethod(props.auth, scope);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [wechatCode, setWechatCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = isAccountVerificationReady(verification.method, password, code, wechatCode);
  const blocked =
    verification.loading || Boolean(verification.error) || Boolean(verification.unavailableKey);

  const submit = async () => {
    if (busy) return;
    if (blocked || !ready) {
      setError(t("accountVerificationRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const proof = await verifyAccountOperation(
        props.auth,
        scope,
        { provider: "wechat" },
        password,
        code,
        wechatCode,
      );
      if (props.bound) {
        await unbindLocalIdentity(props.auth, "wechat", proof);
        await signOut();
        return;
      }
      await bindWeChat(props.auth, proof);
      const updated = await fetchSelf(props.auth).catch(() => undefined);
      const base = props.profile ?? props.auth.user;
      if (updated) {
        props.onUpdated(updated);
      } else if (base) {
        props.onUpdated({ ...base, wechat_openid: "linked" });
      }
      showToast({ key: "bindingDone" });
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t(props.bound ? "bindingUnlinkWeChat" : "bindingWeChat")}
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
            disabled={busy || blocked || !ready}
            onClick={() => void submit()}
          >
            {t(props.bound ? "accountUnbindAction" : "accountBindAction")}
          </Button>
        </div>
      }
    >
      <p className={styles.dialogText}>
        {t(props.bound ? "accountWeChatUnbindHint" : "accountWeChatBindHint")}
      </p>
      {verification.loading ? <p className={styles.hint}>{t("accountVerifyLoading")}</p> : null}
      {verification.error ? <p className={styles.error}>{verification.error}</p> : null}
      {verification.unavailableKey ? (
        <p className={styles.error}>{t(verification.unavailableKey)}</p>
      ) : null}
      <AccountVerificationFields
        method={verification.method}
        password={password}
        code={code}
        wechatCode={wechatCode}
        showPassword
        onPasswordChange={setPassword}
        onCodeChange={setCode}
        onWechatCodeChange={setWechatCode}
      />
      {error ? <p className={styles.error}>{error}</p> : null}
    </Modal>
  );
};
