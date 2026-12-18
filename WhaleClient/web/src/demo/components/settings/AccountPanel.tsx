import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { type AuthUser, fetchSelf, loadAuth, updateAuthUser } from "../../../gate/api/auth.js";
import { readSession } from "../../../gate/session.js";
import { usePreventPageScroll, useMobileViewport } from "../../app/viewport.js";
import { useTranslate } from "../../i18n/index.js";
import { Button } from "../base/Button.js";
import { IconButton } from "../base/IconButton.js";
import { IconChevronRightOutline14, IconCloseOutline16 } from "../base/icons.js";
import { AccountEmailDialog } from "./AccountEmailDialog.js";
import { AccountLogoutDialog } from "./AccountLogoutDialog.js";
import { AccountPasswordDialog } from "./AccountPasswordDialog.js";
import { AccountUsernameDialog } from "./AccountUsernameDialog.js";
import { AccountWeChatDialog } from "./AccountWeChatDialog.js";
import { closeSettings } from "./settingsDialogState.js";
import styles from "./AccountPanel.module.css";

type AccountDialog =
  | "username"
  | "emailBind"
  | "emailChange"
  | "wechat"
  | "password"
  | "logout"
  | null;

type Props = {
  variant?: "desktop" | "mobile";
  onBack?: () => void;
  onClose?: () => void;
};

export const AccountPanel = (props: Props) => {
  const t = useTranslate();
  const mobile = props.variant === "mobile";
  const frame = useMobileViewport(mobile);
  usePreventPageScroll(mobile);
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
  const closeMobile = props.onClose ?? closeSettings;
  const backMobile = props.onBack ?? closeSettings;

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

  if (mobile) {
    if (typeof document === "undefined") return null;
    return createPortal(
      <div ref={frame} className={styles.mobilePage}>
        <header className={styles.mobileHeader}>
          <IconButton
            size="xl"
            className={styles.mobileHeaderButton}
            icon={
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M12.5 4.5 7 10l5.5 5.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            }
            aria-label={t("accountMobileBack")}
            onClick={backMobile}
          />
          <h1 className={styles.mobileTitle}>{t("settingDialogAsideAccountOptionLabel")}</h1>
          <IconButton
            size="xl"
            className={styles.mobileHeaderButton}
            icon={<IconCloseOutline16 />}
            aria-label={t("close")}
            onClick={closeMobile}
          />
        </header>
        <div className={styles.mobileContent}>
          {notice}
          <div className={styles.mobileCard}>
            {rows.map((row) => (
              <button
                key={row.key}
                type="button"
                className={styles.mobileRow}
                disabled={!canEdit}
                onClick={row.onClick}
              >
                <span className={styles.mobileRowLabel}>{row.label}</span>
                <span className={styles.mobileRowRight}>
                  <span className={styles.mobileRowValue}>{row.value}</span>
                  {canEdit ? <span className={styles.mobileRowAction}>{row.action}</span> : null}
                  {canEdit ? (
                    <span className={styles.mobileChevron} aria-hidden="true">
                      <IconChevronRightOutline14 />
                    </span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
          <div className={styles.mobileLogoutCard}>
            <button
              type="button"
              className={styles.mobileLogoutButton}
              onClick={() => setDialog("logout")}
            >
              {t("accountSignOutLabel")}
            </button>
          </div>
          {dialogs}
        </div>
      </div>,
      document.body,
    );
  }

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
