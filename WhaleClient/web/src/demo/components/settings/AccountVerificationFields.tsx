import { useEffect, useState } from "react";
import {
  fetchVerificationRequirements,
  pickAccountVerificationMethod,
  type AccountVerificationMethod,
  type StoredAuth,
} from "../../../gate/api/auth.js";
import { useTranslate, type TranslationKey } from "../../i18n/index.js";
import styles from "./AccountPanel.module.css";

type VerificationState = {
  method: AccountVerificationMethod | null;
  loading: boolean;
  error: string;
  unavailableKey: TranslationKey | null;
};

/** 查询当前账号在该操作下可用的安全验证方式 */
export const useAccountVerificationMethod = (
  auth: StoredAuth | null,
  scope: string,
  enabled = true,
): VerificationState => {
  const [state, setState] = useState<VerificationState>({
    method: null,
    loading: enabled && Boolean(auth),
    error: "",
    unavailableKey: null,
  });

  useEffect(() => {
    if (!auth || !enabled) {
      setState({ method: null, loading: false, error: "", unavailableKey: null });
      return;
    }
    let alive = true;
    setState({ method: null, loading: true, error: "", unavailableKey: null });
    void fetchVerificationRequirements(auth, scope)
      .then((requirements) => {
        if (!alive) return;
        const method = pickAccountVerificationMethod(auth, requirements);
        if (method) {
          setState({ method, loading: false, error: "", unavailableKey: null });
          return;
        }
        const passkeyOnly = requirements.methods.some(
          (item) => item.available && item.method === "passkey",
        );
        setState({
          method: null,
          loading: false,
          error: "",
          unavailableKey: passkeyOnly
            ? "accountVerificationPasskeyUnsupported"
            : "accountVerificationUnavailable",
        });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setState({
          method: null,
          loading: false,
          error: (error as Error).message,
          unavailableKey: null,
        });
      });
    return () => {
      alive = false;
    };
  }, [auth, enabled, scope]);

  return state;
};

export const isAccountVerificationReady = (
  method: AccountVerificationMethod | null,
  password: string,
  code: string,
  wechatCode: string,
): boolean => {
  if (method === "2fa") return Boolean(code.trim());
  if (method === "wechat") return Boolean(wechatCode.trim());
  if (method === "password") return Boolean(password);
  return method === "oauth";
};

/** 按服务端要求的方法渲染验证输入 */
export const AccountVerificationFields = (props: {
  method: AccountVerificationMethod | null;
  password: string;
  code: string;
  wechatCode: string;
  showPassword?: boolean;
  onPasswordChange: (value: string) => void;
  onCodeChange: (value: string) => void;
  onWechatCodeChange: (value: string) => void;
}) => {
  const t = useTranslate();
  if (props.method === "password" && props.showPassword) {
    return (
      <div className={styles.verification}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t("accountCurrentPasswordLabel")}</span>
          <input
            className={styles.input}
            type="password"
            name="account-verification-password"
            autoComplete="current-password"
            placeholder={t("accountPasswordCurrentPlaceholder")}
            value={props.password}
            onChange={(event) => props.onPasswordChange(event.target.value)}
          />
        </label>
      </div>
    );
  }
  if (props.method === "2fa") {
    return (
      <div className={styles.verification}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t("accountVerify2faLabel")}</span>
          <input
            className={styles.input}
            type="text"
            name="account-verification-2fa"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={t("accountVerify2faPlaceholder")}
            value={props.code}
            onChange={(event) => props.onCodeChange(event.target.value)}
          />
        </label>
      </div>
    );
  }
  if (props.method === "wechat") {
    return (
      <div className={styles.verification}>
        <p className={styles.hint}>{t("accountVerifyWechatHint")}</p>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t("accountVerifyWechatLabel")}</span>
          <input
            className={styles.input}
            type="text"
            name="account-verification-wechat"
            autoComplete="one-time-code"
            placeholder={t("accountVerifyWechatPlaceholder")}
            value={props.wechatCode}
            onChange={(event) => props.onWechatCodeChange(event.target.value)}
          />
        </label>
      </div>
    );
  }
  if (props.method === "oauth") {
    return <p className={styles.hint}>{t("accountVerifyOAuthHint")}</p>;
  }
  return null;
};
