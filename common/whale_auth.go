package common

import "time"

type AuthCapabilities struct {
	EmailRegister  bool   `json:"email_register_enabled"`
	SMS            bool   `json:"sms_enabled"`
	ForcePhone     bool   `json:"force_phone_binding"`
	WeChatProvider string `json:"wechat_provider"`
	WeChat         string `json:"wechat_mode"`
	Captcha        bool   `json:"captcha_enabled"`
	Turnstile      bool   `json:"turnstile_check"`
	SiteKey        string `json:"turnstile_site_key"`
}

func Authentication() AuthCapabilities {
	mode := "coming_soon"
	if GetEnvOrDefaultBool("ENABLE_WECHAT_LOGIN", false) && GetEnvOrDefaultString("WECHAT_OPEN_APP_ID", "") != "" && GetEnvOrDefaultString("WECHAT_OPEN_APP_SECRET", "") != "" && GetEnvOrDefaultString("WECHAT_OPEN_REDIRECT_URI", "") != "" {
		mode = "enabled"
	}
	return AuthCapabilities{
		EmailRegister: GetEnvOrDefaultBool("AUTH_EMAIL_REGISTER_ENABLED", true) && RegisterEnabled && PasswordRegisterEnabled && PasswordLoginEnabled,
		SMS:           GetEnvOrDefaultBool("ENABLE_SMS_AUTH", false),
		ForcePhone:    GetEnvOrDefaultBool("ENABLE_SMS_AUTH", false) && GetEnvOrDefaultBool("AUTH_FORCE_PHONE_BINDING", false),
		WeChat:        mode, WeChatProvider: "direct", Captcha: GetEnvOrDefaultBool("AUTH_CAPTCHA_ENABLED", true),
		Turnstile: TurnstileCheckEnabled, SiteKey: TurnstileSiteKey,
	}
}

func UsernameCooldown() time.Duration {
	return time.Duration(min(36500, max(0, GetEnvOrDefault("AUTH_USERNAME_COOLDOWN_DAYS", 30)))) * 24 * time.Hour
}
