package common

import "time"

type AuthCapabilities struct {
	EmailRegister     bool   `json:"email_register_enabled"`
	SMS               bool   `json:"sms_enabled"`
	ForcePhone        bool   `json:"force_phone_binding"`
	WeChatProvider    string `json:"wechat_provider"`
	WeChat            string `json:"wechat_mode"`
	Captcha           bool   `json:"captcha_enabled"`
	Authing           bool   `json:"authing_enabled"`
	AdminPasswordOnly bool   `json:"authing_admin_password_only"`
	Turnstile         bool   `json:"turnstile_check"`
	SiteKey           string `json:"turnstile_site_key"`
}

func Authentication() AuthCapabilities {
	mode := GetEnvOrDefaultString("AUTH_WECHAT_MODE", "coming_soon")
	if mode != "enabled" && mode != "coming_soon" {
		mode = "disabled"
	}
	authing := GetEnvOrDefaultBool("AUTHING_ENABLED", false)
	adminOnly := authing && GetEnvOrDefaultBool("AUTHING_ADMIN_PASSWORD_ONLY", false)
	return AuthCapabilities{
		EmailRegister:     GetEnvOrDefaultBool("AUTH_EMAIL_REGISTER_ENABLED", true) && RegisterEnabled && PasswordRegisterEnabled && PasswordLoginEnabled && !adminOnly,
		SMS:               GetEnvOrDefaultBool("AUTH_SMS_ENABLED", false),
		ForcePhone:        GetEnvOrDefaultBool("AUTH_FORCE_PHONE_BINDING", false),
		WeChat:            mode,
		WeChatProvider:    GetEnvOrDefaultString("AUTH_WECHAT_PROVIDER", "authing"),
		Captcha:           GetEnvOrDefaultBool("AUTH_CAPTCHA_ENABLED", true),
		Authing:           authing,
		AdminPasswordOnly: adminOnly,
		Turnstile:         TurnstileCheckEnabled,
		SiteKey:           TurnstileSiteKey,
	}
}

func UsernameCooldown() time.Duration {
	return time.Duration(min(36500, max(0, GetEnvOrDefault("AUTH_USERNAME_COOLDOWN_DAYS", 30)))) * 24 * time.Hour
}
