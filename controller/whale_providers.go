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
	identity, req, ok := phoneChallenge(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	err := auth.ReserveDelivery(ctx, "sms", req.Phone, c.ClientIP())
	if errors.Is(err, auth.ErrLimited) {
		common.ApiErrorStatus(c, 429, common.NewMessage("Please try again later."))
		return
	}
	if err != nil {
		authUnavailable(c)
		return
	}
	var provider auth.SMSProvider = auth.SMSGateway{}
	err = auth.DeliverCode(ctx, "phone:"+identity.SessionID, req.Phone, func(code string) error { return provider.Send(ctx, req.Phone, code) })
	if err != nil {
		authUnavailable(c)
		return
	}
	common.ApiSuccess(c, nil)
}

func BindPhone(c *gin.Context) {
	identity, req, ok := phoneChallenge(c)
	if !ok {
		return
	}
	if !auth.ConsumeCode(c.Request.Context(), "phone:"+identity.SessionID, req.Phone, req.Code) {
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

func WeChatURL(c *gin.Context) {
	if common.Authentication().WeChat != "enabled" {
		featureDisabled(c)
		return
	}
	switch common.Authentication().WeChatProvider {
	case "authing":
		// Reuse the OIDC state, browser secret, PKCE and registered redirect.
		c.Request.URL.RawQuery = "client=chat"
		startAuthingFlow(c, oauthStateRequest{Intent: model.AuthFlowIntentLogin})
	case "direct":
		provider, err := auth.NewWeChatProvider()
		if err != nil {
			authUnavailable(c)
			return
		}
		secret, _, err := model.CreateAuthFlow(model.AuthFlowCreate{Purpose: "wechat", Provider: "wechat", Intent: model.AuthFlowIntentLogin, ExpiresAt: time.Now().Add(oauthAuthFlowTTL)})
		if err != nil {
			authUnavailable(c)
			return
		}
		state, endpoint := provider.Authorization(secret)
		common.ApiSuccess(c, gin.H{"provider": "direct", "flow_token": state, "browser_secret": secret, "authorization_url": endpoint})
	case "official_account":
		// The legacy direct adapter exchanges an official-account code, not an OAuth authorization code.
		if !common.WeChatAuthEnabled {
			authUnavailable(c)
			return
		}
		common.ApiSuccess(c, gin.H{"provider": "official_account", "qr_code": common.WeChatAccountQRCodeImageURL})
	default:
		authUnavailable(c)
	}
}

func WeChatCallback(c *gin.Context) {
	if common.Authentication().WeChat != "enabled" {
		featureDisabled(c)
		return
	}
	switch common.Authentication().WeChatProvider {
	case "direct":
		provider, err := auth.NewWeChatProvider()
		secret := c.GetHeader("X-Authing-Flow")
		if err != nil || !provider.ValidState(secret, c.Query("state")) || (c.GetHeader("Origin") != provider.Origin() && c.GetHeader("Sec-Fetch-Site") != "same-origin") {
			writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
			return
		}
		flow, err := model.ConsumeAuthFlow(secret, model.AuthFlowMatch{Purpose: "wechat", Provider: "wechat", Intent: model.AuthFlowIntentLogin})
		if err != nil {
			writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
			return
		}
		identity, err := provider.Verify(c.Request.Context(), c.Query("code"), secret)
		if err != nil || !flow.ExpiresAt.After(time.Now()) {
			common.ApiErrorT(c, "OAuth failed")
			return
		}
		user, err := auth.ResolveLogin(identity)
		if err != nil {
			common.ApiErrorT(c, "OAuth failed")
			return
		}
		c.Set("login_method", "oauth:wechat")
		challenge, err := service.StartIdentityVerification(user, identity)
		if err != nil {
			writeSecurityOperationError(c, err)
			return
		}
		if challenge != nil {
			common.ApiSuccess(c, challenge)
			return
		}
		setupLoginAtAuthVersion(user, user.AuthVersion, c)
		return
	case "official_account":
		c.Set("login_method", "wechat")
		WeChatAuth(c)
		return
	}
	// The Authing redirect page posts the code and browser secret to the
	// existing callback. Never accept an unbound GET as an OIDC response.
	common.ApiErrorT(c, "OAuth failed")
}
