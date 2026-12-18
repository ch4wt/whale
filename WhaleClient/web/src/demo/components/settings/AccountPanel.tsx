import { useCallback, useEffect, useState } from "react";
import { type AuthUser, fetchSelf, loadAuth, updateAuthUser } from "../../../gate/api/auth.js";
import { readSession } from "../../../gate/session.js";
import { useTranslate } from "../../i18n/index.js";
import { Button } from "../base/Button.js";
import { AccountEmailDialog } from "./AccountEmailDialog.js";
import { AccountLogoutDialog } from "./AccountLogoutDialog.js";
import { AccountPasswordDialog } from "./AccountPasswordDialog.js";
import { AccountUsernameDialog } from "./AccountUsernameDialog.js";
import { AccountWeChatDialog } from "./AccountWeChatDialog.js";
import styles from "./AccountPanel.module.css";

type AccountDialog =
  | "username"
  | "emailBind"
  | "emailChange"
  | "wechat"
  | "password"
  | "logout"
  | null;

export const AccountPanel = () => {
  const t = useTranslate();
  const [auth] = useState(loadAuth);
  const [profile, setProfile] = useState<AuthUser | null>(() => auth?.user ?? null);
  const [profileError, setProfileError] = useState(false);
  const [dialog, setDialog] = useState<AccountDialog>(null);

  const applyProfile = useCallback((user: AuthUser) => {
    setProfile(user);
    updateAuthUser(user);
    window.dispatchEvent(new Event("whaleclient:user"));
  }, []);

  useEffect(() => {
    if (!auth || auth.keyOnly) return;
    let alive = true;
    fetchSelf(auth)
      .then((value) => {
        if (!alive || !value) return;
        applyProfile(value);
      })
      .catch(() => {
        if (alive) setProfileError(true);
      });
    return () => {
      alive = false;
    };
  }, [auth, applyProfile]);

  const session = readSession();
  const displayName = profile?.username || auth?.user?.username || session?.username || "-";
  const email = profile?.email || auth?.user?.email || "";
  const wechatBound = Boolean(profile?.wechat_openid || auth?.user?.wechat_openid);
  const hasPassword = Boolean(profile?.has_password ?? auth?.user?.has_password);
  const canEdit = Boolean(auth && !auth.keyOnly);

  const rows = [
    {
      key: "username",
      label: t("accountUsernameLabel"),
      value: displayName,
      action: t("accountModifyAction"),
      onClick: () => setDialog("username"),
    },
    {
      key: "email",
      label: t("accountSecurityEmail"),
      value: email || t("accountEmailUnbound"),
      action: email ? t("accountEdit") : t("accountBindAction"),
      onClick: () => setDialog(email ? "emailChange" : "emailBind"),
    },
    {
      key: "wechat",
      label: t("accountWeChatLabel"),
      value: wechatBound ? t("bindingBound") : t("bindingNone"),
      action: wechatBound ? t("accountUnbindAction") : t("accountBindAction"),
      onClick: () => setDialog("wechat"),
    },
    {
      key: "password",
      label: t("accountPasswordLabel"),
      value: hasPassword ? t("accountPasswordSet") : t("accountPasswordUnset"),
      action: hasPassword ? t("accountModifyAction") : t("accountSetAction"),
      onClick: () => setDialog("password"),
    },
  ];

  const notice = (
    <>
      {auth?.keyOnly ? <p className={styles.notice}>{t("accountKeyOnlyNotice")}</p> : null}
      {profileError ? <p className={styles.notice}>{t("accountProfileLoadFailed")}</p> : null}
    </>
  );

  const dialogs =
    auth && !auth.keyOnly ? (
      <>
        {dialog === "username" ? (
          <AccountUsernameDialog
            auth={auth}
            profile={profile}
            displayName={displayName}
            onUpdated={applyProfile}
            onClose={() => setDialog(null)}
          />
        ) : null}
        {dialog === "emailBind" ? (
          <AccountEmailDialog
            auth={auth}
            profile={profile}
            mode="bind"
            onUpdated={applyProfile}
            onClose={() => setDialog(null)}
          />
        ) : null}
        {dialog === "emailChange" ? (
          <AccountEmailDialog
            auth={auth}
            profile={profile}
            mode="change"
            onUpdated={applyProfile}
            onClose={() => setDialog(null)}
          />
        ) : null}
        {dialog === "wechat" ? (
          <AccountWeChatDialog
            auth={auth}
            profile={profile}
            bound={wechatBound}
            onUpdated={applyProfile}
            onClose={() => setDialog(null)}
          />
        ) : null}
        {dialog === "password" ? (
          <AccountPasswordDialog
            auth={auth}
            profile={profile}
            onUpdated={applyProfile}
            onClose={() => setDialog(null)}
          />
        ) : null}
        {dialog === "logout" ? <AccountLogoutDialog onClose={() => setDialog(null)} /> : null}
      </>
    ) : null;

  return (
    <div className={styles.panel}>
      {notice}
      <div className={styles.list}>
        {rows.map((row) => (
          <div key={row.key} className={styles.row}>
            <span className={styles.label}>{row.label}</span>
            <span className={styles.valueGroup}>
              <span className={styles.value}>{row.value}</span>
              {canEdit ? (
                <button type="button" className={styles.action} onClick={row.onClick}>
                  {row.action}
                </button>
              ) : null}
            </span>
          </div>
        ))}
        <div className={styles.row}>
          <span className={styles.label}>{t("accountSignOutLabel")}</span>
          <Button variant="dangerOutlined" size="m" onClick={() => setDialog("logout")}>
            {t("accountSignOutLabel")}
          </Button>
        </div>
      </div>
      {dialogs}
    </div>
  );
};
