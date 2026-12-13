// Package auth validates external identities and resolves them to local accounts.
package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

type VerifiedIdentity struct {
	Provider, AuthingSub, Phone, WeChatOpenID, WeChatUnionID, Nickname, Avatar string
}

type IdentityProvider interface {
	Verify(context.Context, string, string) (VerifiedIdentity, error)
}

var (
	ErrInvalid         = errors.New("invalid external authentication")
	ErrPhone           = errors.New("verified phone required")
	mainlandPhone      = regexp.MustCompile(`^(?:\+?86)?(1[3-9][0-9]{9})$`)
	internationalPhone = regexp.MustCompile(`^\+[1-9][0-9]{7,14}$`)
	externalID         = regexp.MustCompile(`^[a-zA-Z0-9_.:@-]+$`)
)

func NormalizePhone(raw string) (string, error) {
	phone := strings.TrimSpace(raw)
	if phone == "" {
		return "", nil
	}
	if match := mainlandPhone.FindStringSubmatch(phone); match != nil {
		return "+86" + match[1], nil
	}
	if strings.HasPrefix(phone, "+86") || !internationalPhone.MatchString(phone) {
		return "", ErrPhone
	}
	return phone, nil
}

func ValidExternalID(value string, maxLen int) bool {
	return value != "" && len(value) <= maxLen && externalID.MatchString(value)
}

func Enabled() bool { return common.GetEnvOrDefaultBool("AUTHING_ENABLED", false) }
func AdminPasswordOnly() bool {
	return Enabled() && common.GetEnvOrDefaultBool("AUTHING_ADMIN_PASSWORD_ONLY", false)
}

// AuthorizationCodeProvider adds the browser challenge for redirect-based providers.
type AuthorizationCodeProvider interface {
	IdentityProvider
	Origin() string
	Authorization(secret string) (state, endpoint string)
	ValidState(secret, state string) bool
}

type AuthingProvider struct {
	client oauth2.Config
	host   string
}

func NewAuthingProvider(chat bool) (AuthorizationCodeProvider, error) {
	host := strings.TrimSuffix(os.Getenv("AUTHING_HOST"), "/")
	redirect := os.Getenv("AUTHING_REDIRECT_URI")
	if chat {
		redirect = os.Getenv("AUTHING_CHAT_REDIRECT_URI")
	}
	appID, secret := os.Getenv("AUTHING_APP_ID"), os.Getenv("AUTHING_APP_SECRET")
	if !Enabled() || appID == "" || secret == "" {
		return nil, ErrInvalid
	}
	for _, raw := range []string{host, redirect} {
		u, err := url.Parse(raw)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (raw == host && u.Path != "") {
			return nil, ErrInvalid
		}
	}
	return &AuthingProvider{host: host, client: oauth2.Config{ClientID: appID, ClientSecret: secret, RedirectURL: redirect,
		Scopes:   []string{"openid", "profile", "phone"},
		Endpoint: oauth2.Endpoint{AuthURL: host + "/oidc/auth", TokenURL: host + "/oidc/token", AuthStyle: oauth2.AuthStyleInHeader}}}, nil
}

func (p *AuthingProvider) Origin() string {
	u, _ := url.Parse(p.client.RedirectURL)
	return u.Scheme + "://" + u.Host
}

// The browser holds a random flow secret in sessionStorage. Only independent
// HMACs travel through the redirect. The server stores only its auth-flow hash.
func (p *AuthingProvider) derive(secret, purpose string) string {
	return common.GenerateHMACWithKey([]byte(p.client.ClientSecret), purpose+"\x00"+p.host+"\x00"+p.client.ClientID+"\x00"+p.client.RedirectURL+"\x00"+secret)
}

func (p *AuthingProvider) Authorization(secret string) (string, string) {
	state := "authing." + p.derive(secret, "state")
	return state, p.client.AuthCodeURL(state, oauth2.S256ChallengeOption(p.derive(secret, "pkce")), oidc.Nonce(p.derive(secret, "nonce")), oauth2.SetAuthURLParam("prompt", "login"), oauth2.SetAuthURLParam("max_age", "0"))
}

func (p *AuthingProvider) ValidState(secret, state string) bool {
	return len(secret) == 43 && subtle.ConstantTimeCompare([]byte(state), []byte("authing."+p.derive(secret, "state"))) == 1
}

func (p *AuthingProvider) Verify(ctx context.Context, code, secret string) (VerifiedIdentity, error) {
	var empty VerifiedIdentity
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ctx = oidc.ClientContext(ctx, client)
	token, err := p.client.Exchange(ctx, code, oauth2.VerifierOption(p.derive(secret, "pkce")))
	if err != nil || !token.Valid() || !strings.EqualFold(token.Type(), "Bearer") {
		return empty, ErrInvalid
	}
	raw, _ := token.Extra("id_token").(string)
	issuer := p.host + "/oidc"
	keys := oidc.NewRemoteKeySet(ctx, issuer+"/.well-known/jwks.json")
	id, err := oidc.NewVerifier(issuer, keys, &oidc.Config{ClientID: p.client.ClientID, SupportedSigningAlgs: []string{oidc.RS256}}).Verify(ctx, raw)
	if err != nil || id.Nonce != p.derive(secret, "nonce") || id.Subject == "" || len(id.Audience) != 1 || id.IssuedAt.Before(time.Now().Add(-10*time.Minute)) || id.IssuedAt.After(time.Now().Add(time.Minute)) {
		return empty, ErrInvalid
	}
	var claims struct {
		AuthorizedParty string `json:"azp"`
		AuthTime        int64  `json:"auth_time"`
	}
	if id.Claims(&claims) != nil || (claims.AuthorizedParty != "" && claims.AuthorizedParty != p.client.ClientID) || claims.AuthTime < time.Now().Add(-10*time.Minute).Unix() || claims.AuthTime > time.Now().Add(time.Minute).Unix() {
		return empty, ErrInvalid
	}
	if id.AccessTokenHash != "" && id.VerifyAccessToken(token.AccessToken) != nil {
		return empty, ErrInvalid
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, issuer+"/me", nil)
	if err != nil {
		return empty, ErrInvalid
	}
	token.SetAuthHeader(req)
	resp, err := client.Do(req)
	if err != nil {
		return empty, ErrInvalid
	}
	defer resp.Body.Close()
	var info struct {
		Sub      string `json:"sub"`
		Phone    string `json:"phone_number"`
		Verified bool   `json:"phone_number_verified"`
		UnionID  string `json:"unionid"`
		OpenID   string `json:"openid"`
		Nickname string `json:"nickname"`
		Picture  string `json:"picture"`
	}
	if resp.StatusCode != http.StatusOK || common.DecodeJson(io.LimitReader(resp.Body, 1<<16), &info) != nil || info.Sub != id.Subject {
		return empty, ErrInvalid
	}
	if info.Phone != "" && !info.Verified {
		return empty, ErrPhone
	}
	return VerifiedIdentity{Provider: "authing", AuthingSub: info.Sub, Phone: info.Phone, WeChatUnionID: info.UnionID, WeChatOpenID: info.OpenID, Nickname: info.Nickname, Avatar: info.Picture}, nil
}
