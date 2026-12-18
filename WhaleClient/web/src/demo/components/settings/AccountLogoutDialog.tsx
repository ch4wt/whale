import { signOut } from "../../../gate/session.js";
import { useTranslate } from "../../i18n/index.js";
import { Button } from "../base/Button.js";
import { Modal } from "../base/Modal.js";
import styles from "./AccountPanel.module.css";

export const AccountLogoutDialog = (props: { onClose: () => void }) => {
  const t = useTranslate();
  return (
    <Modal
      title={t("accountLogoutConfirmTitle")}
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
            variant="danger"
            size="m"
            className={styles.confirmButton}
            onClick={() => {
              props.onClose();
              void signOut();
            }}
          >
            {t("accountSignOutLabel")}
          </Button>
        </div>
      }
    >
      <p className={styles.dialogText}>{t("accountLogoutConfirmText")}</p>
    </Modal>
  );
};
