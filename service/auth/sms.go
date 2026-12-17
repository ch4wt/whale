package auth

import (
	"bytes"
	"context"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/QuantumNous/new-api/common"
)

// SMSProvider only delivers server-generated codes. The adapter never
// determines the local account, verification result or code lifetime.
type SMSProvider interface {
	Send(context.Context, string, string) error
}

// SMSGateway delegates provider-specific signing and template selection to
// the operator's Authing or Aliyun gateway. No client can choose its target.
type SMSGateway struct{}

func (SMSGateway) Send(ctx context.Context, phone, code string) error {
	provider := common.GetEnvOrDefaultString("AUTH_SMS_PROVIDER", "aliyun")
	endpoint, err := url.Parse(os.Getenv("AUTH_SMS_GATEWAY_URL"))
	token := os.Getenv("AUTH_SMS_GATEWAY_TOKEN")
	if err != nil || endpoint.Scheme != "https" || endpoint.Hostname() == "" || endpoint.User != nil || token == "" || (provider != "authing" && provider != "aliyun") {
		return ErrUnavailable
	}
	payload, err := common.Marshal(map[string]string{"provider": provider, "phone": phone, "code": code})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(payload))
	if err != nil {
		return ErrUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return ErrUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return ErrUnavailable
	}
	return nil
}
