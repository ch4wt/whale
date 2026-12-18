package controller

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/auth"
	"github.com/gin-gonic/gin"
)

func Capabilities(c *gin.Context) {
	capabilities := common.Authentication()
	if !auth.WeChatEnabledForHost(c.Request.Host) {
		capabilities.WeChat = "coming_soon"
	}
	common.ApiSuccess(c, capabilities)
}

func featureDisabled(c *gin.Context) {
	common.ApiErrorStatus(c, 501, common.NewMessage("This verification method is currently unavailable."), gin.H{"code": "FEATURE_DISABLED"})
	c.Abort()
}

func authUnavailable(c *gin.Context) {
	common.ApiErrorStatus(c, 503, common.NewMessage("Please try again later."))
}

func Captcha(c *gin.Context) {
	if !common.Authentication().Captcha {
		featureDisabled(c)
		return
	}
	image, err := auth.NewCaptcha(c.Request.Context())
	if err != nil {
		authUnavailable(c)
		return
	}
	common.ApiSuccess(c, image)
}

type captchaInput struct {
	CaptchaID   string `json:"captcha_id"`
	CaptchaCode string `json:"captcha_code"`
}

func captchaRequired(c *gin.Context) {
	common.ApiErrorStatus(c, http.StatusOK, common.NewMessage("Enter a new image verification code"), gin.H{"code": "CAPTCHA_REQUIRED", "captcha_required": true})
}

func reserveEmail(c *gin.Context, email string, proof captchaInput) bool {
	if !auth.ConsumeCaptcha(c.Request.Context(), proof.CaptchaID, proof.CaptchaCode) {
		captchaRequired(c)
		return false
	}
	err := auth.ReserveDelivery(c.Request.Context(), "email", email, c.ClientIP())
	if errors.Is(err, auth.ErrLimited) {
		common.ApiErrorStatus(c, 429, common.NewMessage("Please try again later."))
		return false
	}
	if err != nil {
		authUnavailable(c)
		return false
	}
	return true
}

func EmailCode(c *gin.Context) {
	var req struct {
		captchaInput
		Email string `json:"email"`
		Scene string `json:"scene"`
	}
	if common.DecodeJson(c.Request.Body, &req) != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if req.Scene == "bind" || req.Scene == "bind_email" {
		startEmailBinding(c, emailBindRequest{Email: req.Email, captchaInput: req.captchaInput})
		return
	}
	if req.Scene != "register" && req.Scene != "reset_password" && req.Scene != "login" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if req.Scene == "register" && !common.Authentication().EmailRegister {
		featureDisabled(c)
		return
	}
	email := model.NormalizeEmail(req.Email)
	if common.Validate.Var(email, "required,email,max=50") != nil || strings.ContainsAny(email, ";\r\n") {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if !reserveEmail(c, email, req.captchaInput) {
		return
	}
	sendEmailCode(c, req.Scene, email)
}

func resetScene(u *model.User) string {
	return fmt.Sprintf("reset_password:%d:%d", u.Id, u.AuthVersion)
}

func sendEmailCode(c *gin.Context, scene, email string) {

	if scene == "register" {
		if _, err := service.ValidateAccountEmail(email); err != nil {
			writeSecurityOperationError(c, err)
			return
		}
		free, err := model.IsEmailAvailable(email, 0)
		if err != nil {
			authUnavailable(c)
			return
		}
		if !free {
			common.ApiErrorT(c, "Email address is already in use")
			return
		}
	} else if scene == "reset_password" {
		user, err := model.GetUniqueUserByEmail(email)
		if err != nil || user.Status != common.UserStatusEnabled {
			scene = "reset_password:unknown"
		} else {
			scene = resetScene(user)
		}
	}
	err := auth.DeliverCode(c.Request.Context(), "email", scene, email, func(code string) error {
		return (auth.DirectMailEmail{}).Send(c.Request.Context(), email, scene, code)
	})
	if err != nil {
		authUnavailable(c)
		return
	}
	common.ApiSuccess(c, nil)
}

func validWhalePassword(p string) bool {
	return common.ValidateNewAccountPassword(p) == nil
}

func ResetEmailPassword(c *gin.Context) {
	var req struct {
		Email    string `json:"email"`
		Code     string `json:"email_code"`
		Password string `json:"new_password"`
	}
	if common.DecodeJson(c.Request.Body, &req) != nil || !validWhalePassword(req.Password) {
		common.ApiErrorT(c, "Password must contain between 8 and 128 characters.")
		return
	}
	email := model.NormalizeEmail(req.Email)
	u, err := model.GetUniqueUserByEmail(email)
	// Only a CAPTCHA-protected send can issue a reset proof. Do not redeem the same CAPTCHA twice.
	if err != nil || !auth.ConsumeCode(c.Request.Context(), "email", resetScene(u), email, req.Code) {
		common.ApiErrorT(c, "Verification code is incorrect or has expired")
		return
	}
	if err := model.ResetAccountPassword(u, req.Password); err != nil {
		authUnavailable(c)
		return
	}
	c.Set("role", u.Role)
	recordUserSecurityAudit(c, u.Id, "user.password_reset", map[string]any{"success": true})
	_ = service.NotifyAccountSecurityChange(service.AccountMailLanguage(c, u.Id), email, i18n.MsgSecurityEventPasswordUpdated)
	common.ApiSuccess(c, nil)
}

func compliance(u *model.User) gin.H {
	verified := u.PhoneVerifiedAt != nil
	return gin.H{"email_verified": u.Email != "", "phone_verified": verified, "requires_phone_binding": common.Authentication().ForcePhone && !verified}
}

func authenticatePassword(c *gin.Context, identifier, password string, proof captchaInput) {
	var user model.User
	err := user.LookupLogin(identifier)
	if errors.Is(err, model.ErrDatabase) {
		authUnavailable(c)
		return
	}
	key := "unknown:" + strings.ToLower(identifier)
	if err == nil {
		key = strconv.Itoa(user.Id)
	}
	ctx := c.Request.Context()
	needed, storeErr := auth.LoginFailures(ctx, key, c.ClientIP(), "check")
	if storeErr != nil {
		authUnavailable(c)
		return
	}
	if (needed || proof.CaptchaID != "") && !auth.ConsumeCaptcha(ctx, proof.CaptchaID, proof.CaptchaCode) {
		captchaRequired(c)
		return
	}
	valid := false
	if err == nil && user.HasLocalPassword() {
		valid = common.ValidatePasswordAndHash(password, user.Password)
	} else {
		// Match the default Argon2id work factor for unknown accounts.
		common.ValidatePasswordAndHash(password, "$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
	}
	if !valid {
		common.SysLog(common.LogText("Password login failed for user %d from %s", user.Id, c.ClientIP()))
		needed, storeErr = auth.LoginFailures(ctx, key, c.ClientIP(), "fail")
		if storeErr != nil {
			authUnavailable(c)
			return
		}
		if needed {
			captchaRequired(c)
			return
		}
		common.ApiErrorT(c, "Username or password is incorrect, or user has been banned")
		return
	}
	if user.Status != common.UserStatusEnabled {
		common.ApiErrorT(c, "User has been banned")
		return
	}
	if _, err := auth.LoginFailures(ctx, key, c.ClientIP(), "reset"); err != nil {
		authUnavailable(c)
		return
	}
	c.Set("login_method", "password")
	setupLogin(&user, nil, c)
}

// EmailCodeLogin is a primary login factor; enrolled MFA is still applied.
func EmailCodeLogin(c *gin.Context) {
	var req struct {
		Email string `json:"email"`
		Code  string `json:"email_code"`
	}
	if common.DecodeJson(c.Request.Body, &req) != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	email := model.NormalizeEmail(req.Email)
	if !auth.ConsumeCode(c.Request.Context(), "email", "login", email, req.Code) {
		common.ApiErrorT(c, "Verification code is incorrect or has expired")
		return
	}
	user, err := model.GetUniqueUserByEmail(email)
	if err != nil || user.Status != common.UserStatusEnabled {
		common.ApiErrorT(c, "Username or password is incorrect, or user has been banned")
		return
	}
	c.Set("login_method", "email_code")
	setupLogin(user, nil, c)
}
