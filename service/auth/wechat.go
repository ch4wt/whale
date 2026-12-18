package auth

import (
	"context"
	"crypto/subtle"
	"io"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/QuantumNous/new-api/common"
)

// A website application has its own OpenID namespace. Use an already linked
// identity and never infer ownership from a nickname or a profile image.
type weChatProvider struct {
	appID, secret string
	redirect      *url.URL
}

func NewWeChatProvider() (AuthorizationCodeProvider, error) {
	redirect, err := url.Parse(os.Getenv("WECHAT_OPEN_REDIRECT_URI"))
	appID, secret := os.Getenv("WECHAT_OPEN_APP_ID"), os.Getenv("WECHAT_OPEN_APP_SECRET")
	if err != nil || redirect.Scheme != "https" || redirect.Hostname() == "" || redirect.User != nil || redirect.RawQuery != "" || redirect.Fragment != "" || !ValidExternalID(appID, 64) || secret == "" {
		return nil, ErrInvalid
	}
	return &weChatProvider{appID, secret, redirect}, nil
}

// WeChatEnabledForHost keeps the browser-bound flow on the configured login
// origin. A dashboard on another hostname must not start an unusable flow.
func WeChatEnabledForHost(host string) bool {
	if common.Authentication().WeChat != "enabled" {
		return false
	}
	provider, err := NewWeChatProvider()
	return err == nil && provider.Origin() == "https://"+host
}

func (p *weChatProvider) Origin() string { return "https://" + p.redirect.Host }

func (p *weChatProvider) state(secret string) string {
	return common.GenerateHMACWithKey([]byte(p.secret), "wechat\x00"+p.appID+"\x00"+p.redirect.String()+"\x00"+secret)
}

func (p *weChatProvider) Authorization(secret string) (string, string) {
	state := p.state(secret)
	query := url.Values{"appid": {p.appID}, "redirect_uri": {p.redirect.String()}, "response_type": {"code"}, "scope": {"snsapi_login"}, "state": {state}}
	return state, "https://open.weixin.qq.com/connect/qrconnect?" + query.Encode() + "#wechat_redirect"
}

func (p *weChatProvider) ValidState(secret, state string) bool {
	return len(secret) == 43 && subtle.ConstantTimeCompare([]byte(state), []byte(p.state(secret))) == 1
}

func (p *weChatProvider) Verify(ctx context.Context, code, _ string) (VerifiedIdentity, error) {
	var empty VerifiedIdentity
	if !ValidExternalID(code, 512) {
		return empty, ErrInvalid
	}
	query := url.Values{"appid": {p.appID}, "secret": {p.secret}, "code": {code}, "grant_type": {"authorization_code"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.weixin.qq.com/sns/oauth2/access_token?"+query.Encode(), nil)
	if err != nil {
		return empty, ErrInvalid
	}
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return empty, ErrInvalid
	}
	defer response.Body.Close()
	var data struct {
		OpenID      string `json:"openid"`
		UnionID     string `json:"unionid"`
		AccessToken string `json:"access_token"`
		Error       int    `json:"errcode"`
	}
	if response.StatusCode != http.StatusOK || common.DecodeJson(io.LimitReader(response.Body, 65536), &data) != nil || data.Error != 0 || data.AccessToken == "" || !ValidExternalID(data.OpenID, 64) || (data.UnionID != "" && !ValidExternalID(data.UnionID, 64)) {
		return empty, ErrInvalid
	}
	return VerifiedIdentity{Provider: "wechat", WeChatOpenID: data.OpenID, WeChatUnionID: data.UnionID}, nil
}
