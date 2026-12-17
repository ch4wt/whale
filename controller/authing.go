package controller

import (
	"errors"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/auth"
	"github.com/gin-gonic/gin"
)

func AuthingConfig(c *gin.Context) {
	data := gin.H{"enabled": auth.Enabled(), "mode": "hosted", "adminPasswordOnly": auth.AdminPasswordOnly()}
	if p, err := auth.NewAuthingProvider(false); err == nil {
		data["appId"] = os.Getenv("AUTHING_APP_ID")
		data["host"] = os.Getenv("AUTHING_HOST")
		data["securityUrl"] = p.Origin() + "/security"
	}
	common.ApiSuccess(c, data)
}

var authingBindOperation = service.VerificationOperation{Scope: service.VerificationScopeAccountBind, Context: []byte(`{"provider":"authing"}`)}

func StartAuthing(c *gin.Context) {
	var req oauthStateRequest
	if common.DecodeJson(c.Request.Body, &req) != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	startAuthingFlow(c, req)
}

func startAuthingFlow(c *gin.Context, req oauthStateRequest) {
	chat := c.Query("client") == "chat"
	provider, err := auth.NewAuthingProvider(chat)
	origin := c.GetHeader("Origin")
	// A same-origin GET often carries only Referer. Never relax POST origin checks.
	if origin == "" && c.Request.Method == http.MethodGet && c.GetHeader("Sec-Fetch-Site") == "same-origin" {
		if ref, parseErr := url.Parse(c.Request.Referer()); parseErr == nil && ref.User == nil {
			origin = ref.Scheme + "://" + ref.Host
		}
	}
	if err != nil || origin != provider.Origin() || (chat && req.Intent == model.AuthFlowIntentBind) {
		writeAccountStatusError(c, http.StatusForbidden, "OAuth failed")
		return
	}
	input := model.AuthFlowCreate{Purpose: "authing", Provider: "authing", Intent: req.Intent, ExpiresAt: time.Now().Add(oauthAuthFlowTTL)}
	var payload oauthFlowPayload
	switch req.Intent {
	case model.AuthFlowIntentLogin:
	case model.AuthFlowIntentBind, model.AuthFlowIntentVerify:
		identity, ok := middleware.GetSessionAuthIdentity(c)
		if !ok {
			writeSecurityOperationError(c, service.ErrAuthTokenInvalid)
			return
		}
		input.UserId, input.SessionId = identity.UserID, identity.SessionID
		if req.Intent == model.AuthFlowIntentBind {
			payload.Authorization = middleware.RequireSecurityProof(c, authingBindOperation)
			if payload.Authorization == nil {
				return
			}
		} else {
			payload.Verification, err = service.StartOAuthVerification(identity, service.VerificationOperation{Scope: req.Scope, Context: req.Context}, "authing")
			if err != nil {
				writeSecurityOperationError(c, err)
				return
			}
		}
	default:
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	encoded, err := common.Marshal(payload)
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	input.Payload = string(encoded)
	secret, _, err := model.CreateAuthFlow(input)
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	state, endpoint := provider.Authorization(secret)
	common.ApiSuccess(c, gin.H{"flow_token": state, "browser_secret": secret, "authorization_url": endpoint})
}

func AuthingCallback(intent string) gin.HandlerFunc {
	return func(c *gin.Context) {
		var req struct {
			Code  string `json:"code"`
			State string `json:"state"`
		}
		secret := c.GetHeader("X-Authing-Flow")
		match := model.AuthFlowMatch{Purpose: "authing", Provider: "authing", Intent: intent}
		var identity service.AuthIdentity
		success := false
		stage := "state"
		defer func() {
			recordUserSecurityAudit(c, match.UserId, "user.authing_"+intent, map[string]any{"provider": "authing", "stage": stage, "success": success})
		}()
		provider, err := auth.NewAuthingProvider(c.Query("client") == "chat")
		if err != nil || c.GetHeader("Origin") != provider.Origin() || common.DecodeJson(c.Request.Body, &req) != nil || !provider.ValidState(secret, req.State) || req.Code == "" || len(req.Code) > 4096 {
			writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
			return
		}
		if intent != model.AuthFlowIntentLogin {
			var ok bool
			identity, ok = middleware.GetSessionAuthIdentity(c)
			if !ok {
				writeSecurityOperationError(c, service.ErrAuthTokenInvalid)
				return
			}
			match.UserId, match.SessionId = identity.UserID, identity.SessionID
		}
		flow, err := model.ConsumeAuthFlow(secret, match)
		var payload oauthFlowPayload
		if err != nil || common.UnmarshalJsonStr(flow.Payload, &payload) != nil {
			writeAccountStatusError(c, http.StatusForbidden, "State parameter is empty or mismatched")
			return
		}
		stage = "exchange"
		verified, err := provider.Verify(c.Request.Context(), req.Code, secret)
		if err != nil || !flow.ExpiresAt.After(time.Now()) {
			writeAuthingError(c, err)
			return
		}
		stage = "account"
		switch intent {
		case model.AuthFlowIntentVerify:
			proof, err := service.FinishOAuthVerification(identity, "authing", verified.AuthingSub, payload.Verification)
			if err != nil {
				writeSecurityOperationError(c, err)
				return
			}
			success = true
			common.ApiSuccess(c, proof)
		case model.AuthFlowIntentBind:
			if err := service.ValidateFlowAuthorization(identity, authingBindOperation, payload.Authorization); err != nil {
				writeSecurityOperationError(c, err)
				return
			}
			user, err := auth.Bind(verified, identity)
			if err != nil {
				writeAuthingError(c, err)
				return
			}
			success = true
			warning := service.NotifyAccountSecurityChange(service.AccountMailLanguage(c, user.Id), user.Email, i18n.MsgSecurityEventLoginLinked, map[string]any{"Provider": "Authing"}) != nil
			common.ApiSuccessT(c, "Binding successful", gin.H{"action": "bind", "notification_warning": warning})
		case model.AuthFlowIntentLogin:
			user, err := auth.ResolveLogin(verified)
			if err != nil {
				writeAuthingError(c, err)
				return
			}
			match.UserId = user.Id
			c.Set("login_method", "oauth:authing")
			challenge, err := service.StartIdentityVerification(user, verified)
			if err != nil {
				writeAuthingError(c, err)
				return
			}
			stage = "primary"
			success = true
			if challenge != nil {
				common.ApiSuccess(c, challenge)
				return
			}
			setupLoginAtAuthVersion(user, user.AuthVersion, c)
		}
	}
}

func writeAuthingError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, auth.ErrConflict):
		common.ApiErrorT(c, "These sign-in details conflict with another account. Contact support to verify ownership.")
	case errors.Is(err, auth.ErrPhone):
		common.ApiErrorT(c, "Verify your phone number in Authing before continuing.")
	case errors.Is(err, auth.ErrRegistration):
		common.ApiErrorT(c, "New user registration has been disabled by administrator")
	default:
		common.ApiErrorT(c, "OAuth failed")
	}
}
