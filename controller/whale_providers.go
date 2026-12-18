package controller

import (
	"errors"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/auth"
	"github.com/gin-gonic/gin"
)

func RequireSMS(c *gin.Context) {
	if !common.Authentication().SMS {
		featureDisabled(c)
		return
	}
	c.Next()
}

type phoneRequest struct {
	captchaInput
	Scene string `json:"scene"`
	Phone string `json:"phone"`
	Code  string `json:"sms_code"`
}

func phoneChallenge(c *gin.Context) (model.AuthSessionIdentity, phoneRequest, bool) {
	identity, ok := middleware.GetSessionAuthIdentity(c)
	var req phoneRequest
	if !ok || common.DecodeJson(c.Request.Body, &req) != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return identity, req, false
	}
	session, err := model.GetUserSessionBySID(identity.SessionID)
	if err != nil || session.UserID != identity.UserID || session.CreatedAt < time.Now().Add(-10*time.Minute).Unix() {
		common.ApiErrorStatus(c, 403, common.NewMessage("Sign in again to verify your phone"))
		return identity, req, false
	}
	req.Phone, err = auth.NormalizePhone(req.Phone)
	if err != nil || req.Phone == "" {
		common.ApiErrorT(c, "Invalid parameters")
		return identity, req, false
	}
	return identity, req, true
}

func PhoneCode(c *gin.Context) {
	var req phoneRequest
	if common.DecodeJson(c.Request.Body, &req) != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	phone, err := auth.NormalizePhone(req.Phone)
	if err != nil || phone == "" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	scene := req.Scene
	if scene == "" {
		scene = "bind"
	}
	if scene != "register" && scene != "login" && scene != "bind" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if !auth.ConsumeCaptcha(c.Request.Context(), req.CaptchaID, req.CaptchaCode) {
		captchaRequired(c)
		return
	}
	if scene == "bind" {
		identity, ok := middleware.GetSessionAuthIdentity(c)
		if !ok {
			writeSecurityOperationError(c, service.ErrAuthTokenInvalid)
			return
		}
		scene += ":" + identity.SessionID
	}
	err = auth.ReserveDelivery(c.Request.Context(), "sms", phone, c.ClientIP())
	if errors.Is(err, auth.ErrLimited) {
		common.ApiErrorStatus(c, 429, common.NewMessage("Please try again later."))
		return
	}
	if err != nil {
		authUnavailable(c)
		return
	}
	err = auth.DeliverCode(c.Request.Context(), "sms", scene, phone, func(code string) error { return (auth.AliyunSMS{}).Send(c.Request.Context(), phone, code) })
	if err != nil {
		authUnavailable(c)
		return
	}
	common.ApiSuccess(c, nil)
}

func SMSLogin(c *gin.Context) {
	var req struct {
		Phone string `json:"phone"`
		Code  string `json:"sms_code"`
		Scene string `json:"scene"`
		Terms bool   `json:"agreed_terms"`
	}
	if common.DecodeJson(c.Request.Body, &req) != nil || (req.Scene != "login" && req.Scene != "register") {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	phone, err := auth.NormalizePhone(req.Phone)
	if err != nil || phone == "" || !auth.ConsumeCode(c.Request.Context(), "sms", req.Scene, phone, req.Code) {
		common.ApiErrorT(c, "Verification code is incorrect or has expired")
		return
	}
	var existing int64
	if err := model.DB.Unscoped().Model(&model.User{}).Where("phone = ?", phone).Count(&existing).Error; err != nil {
		authUnavailable(c)
		return
	}
	if existing == 0 && !req.Terms {
		common.ApiErrorT(c, "Please agree to the legal terms first")
		return
	}
	verified := auth.VerifiedIdentity{Provider: "sms", Phone: phone}
	user, err := auth.ResolveLogin(verified)
	if err != nil {
		common.ApiErrorT(c, "OAuth failed")
		return
	}
	challenge, err := service.StartIdentityVerification(user, verified)
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	if challenge != nil {
		common.ApiSuccess(c, challenge)
		return
	}
	c.Set("login_method", "sms")
	setupLoginAtAuthVersion(user, user.AuthVersion, c)
}

func BindPhone(c *gin.Context) {
	identity, req, ok := phoneChallenge(c)
	if !ok {
		return
	}
	context := []byte(`{"provider":"phone"}`)
	if middleware.RequireSecurityProof(c, service.VerificationOperation{Scope: service.VerificationScopeAccountBind, Context: context}) == nil {
		return
	}
	if !auth.ConsumeCode(c.Request.Context(), "sms", "bind:"+identity.SessionID, req.Phone, req.Code) {
		common.ApiErrorT(c, "Verification code is incorrect or has expired")
		return
	}
	_, err := auth.Bind(auth.VerifiedIdentity{Provider: "sms", Phone: req.Phone}, identity)
	recordUserSecurityAudit(c, identity.UserID, "user.phone_bind", map[string]any{"success": err == nil})
	if err != nil {
		common.ApiErrorT(c, "Verification failed. Please try again.")
		return
	}
	GetSelf(c)
}

// The Redis record binds OAuth to the initiating browser and session. Only the
// official provider's code crosses the callback page; tokens stay on the server.
type weChatFlow struct {
	Identity      model.AuthSessionIdentity      `json:"identity"`
	Authorization *model.AuthFlowAuthorization   `json:"authorization,omitempty"`
	Verification  *service.OAuthVerificationFlow `json:"verification,omitempty"`
}

var weChatBindOperation = service.VerificationOperation{Scope: service.VerificationScopeAccountBind, Context: []byte(`{"provider":"wechat"}`)}

func WeChatURL(c *gin.Context) {
	provider, err := auth.NewWeChatProvider()
	if !auth.WeChatEnabledForHost(c.Request.Host) || err != nil {
		common.ApiSuccess(c, gin.H{"available": false})
		return
	}
	if common.RDB == nil {
		authUnavailable(c)
		return
	}
	// Starting a binding from another site must never affect the active account.
	if c.GetHeader("Origin") != provider.Origin() && c.GetHeader("Sec-Fetch-Site") != "same-origin" {
		writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
		return
	}
	flow := weChatFlow{}
	if identity, ok := middleware.GetSessionAuthIdentity(c); ok {
		flow.Identity = identity
		if c.Query("intent") == "verify" {
			flow.Verification, err = service.StartOAuthVerification(identity, service.VerificationOperation{Scope: c.Query("scope"), Context: []byte(c.Query("context"))}, "wechat")
			if err != nil {
				writeSecurityOperationError(c, err)
				return
			}
		} else {
			flow.Authorization = middleware.RequireSecurityProof(c, weChatBindOperation)
			if flow.Authorization == nil {
				return
			}
		}
	}
	secret := auth.RandomString("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-", 43)
	state, endpoint := provider.Authorization(secret)
	encoded, err := common.Marshal(flow)
	if err != nil {
		authUnavailable(c)
		return
	}
	if err := common.RDB.Set(c.Request.Context(), "auth:wechat:"+state, encoded, 10*time.Minute).Err(); err != nil {
		authUnavailable(c)
		return
	}
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie("__Host-wechat-flow", secret, 600, "/", "", true, true)
	common.ApiSuccess(c, gin.H{"available": true, "provider": "direct", "flow_token": state, "authorization_url": endpoint})
}

func WeChatCallback(c *gin.Context) {
	provider, err := auth.NewWeChatProvider()
	if common.Authentication().WeChat != "enabled" || err != nil || common.RDB == nil {
		featureDisabled(c)
		return
	}
	secret, cookieErr := c.Cookie("__Host-wechat-flow")
	state := c.Query("state")
	if cookieErr != nil || !provider.ValidState(secret, state) {
		writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
		return
	}
	// Lua consumption is atomic, including expiry. A replay cannot exchange code.
	encoded, err := common.RDB.Eval(c.Request.Context(), `local v=redis.call('GET',KEYS[1]); redis.call('DEL',KEYS[1]); return v`, []string{"auth:wechat:" + state}).Text()
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie("__Host-wechat-flow", "", -1, "/", "", true, true)
	var flow weChatFlow
	if err != nil || common.UnmarshalJsonStr(encoded, &flow) != nil {
		writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
		return
	}
	verified, err := provider.Verify(c.Request.Context(), c.Query("code"), secret)
	if err != nil {
		common.ApiErrorT(c, "OAuth failed")
		return
	}
	if flow.Identity.UserID != 0 {
		if flow.Verification != nil {
			actualID := verified.WeChatUnionID
			if actualID == "" {
				actualID = verified.WeChatOpenID
			}
			proof, err := service.FinishOAuthVerification(flow.Identity, "wechat", actualID, flow.Verification)
			if err != nil {
				writeSecurityOperationError(c, err)
				return
			}
			common.ApiSuccess(c, proof)
			return
		}
		if err := service.ValidateFlowAuthorization(flow.Identity, weChatBindOperation, flow.Authorization); err != nil {
			writeSecurityOperationError(c, err)
			return
		}
		_, err = auth.Bind(verified, flow.Identity)
		recordUserSecurityAudit(c, flow.Identity.UserID, "user.wechat_bind", map[string]any{"success": err == nil})
		if err != nil {
			common.ApiErrorT(c, "OAuth failed")
			return
		}
		common.ApiSuccess(c, nil)
		return
	}
	user, err := auth.ResolveLogin(verified)
	if err != nil {
		common.ApiErrorT(c, "OAuth failed")
		return
	}
	c.Set("login_method", "oauth:wechat")
	challenge, err := service.StartIdentityVerification(user, verified)
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	if challenge != nil {
		common.ApiSuccess(c, challenge)
		return
	}
	setupLoginAtAuthVersion(user, user.AuthVersion, c)
}

func UnbindLocalIdentity(c *gin.Context) {
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		writeSecurityOperationError(c, service.ErrAuthTokenInvalid)
		return
	}
	provider := c.Param("provider")
	if provider != "email" && provider != "wechat" && provider != "phone" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if provider == "email" {
		writeSecurityOperationError(c, service.ErrEmailUnbindNotAllowed)
		return
	}
	if provider == "phone" && !common.Authentication().SMS {
		featureDisabled(c)
		return
	}
	context, err := common.Marshal(service.AccountBindingContext{Provider: provider})
	if err != nil {
		authUnavailable(c)
		return
	}
	authorization := middleware.RequireSecurityProof(c, service.VerificationOperation{Scope: service.VerificationScopeLocalUnbind, Context: context})
	if authorization == nil {
		return
	}
	user := model.User{Id: identity.UserID}
	err = user.ClearBinding(provider)
	recordUserSecurityAudit(c, identity.UserID, "user.binding_unbind", map[string]any{"provider": provider, "success": err == nil})
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, nil)
}
