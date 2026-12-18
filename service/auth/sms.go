package auth

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
)

type SMSProvider interface {
	Send(context.Context, string, string) error
}

// AliyunSMS uses the official SendSms RPC API. No external gateway is required.
type AliyunSMS struct{}

func (AliyunSMS) Send(ctx context.Context, phone, code string) error {
	id, secret := os.Getenv("ALIYUN_SMS_ACCESS_KEY_ID"), os.Getenv("ALIYUN_SMS_ACCESS_KEY_SECRET")
	sign, template := os.Getenv("ALIYUN_SMS_SIGN_NAME"), os.Getenv("ALIYUN_SMS_TEMPLATE_CODE")
	if !common.Authentication().SMS || id == "" || secret == "" || sign == "" || template == "" {
		return ErrUnavailable
	}
	params, err := common.Marshal(map[string]string{"code": code})
	if err != nil {
		return err
	}
	values := url.Values{
		"Action": {"SendSms"}, "Version": {"2017-05-25"}, "Format": {"JSON"},
		"AccessKeyId": {id}, "SignatureMethod": {"HMAC-SHA1"}, "SignatureVersion": {"1.0"},
		"SignatureNonce": {RandomString("abcdefghijklmnopqrstuvwxyz0123456789", 32)},
		"Timestamp":      {time.Now().UTC().Format("2006-01-02T15:04:05Z")},
		"RegionId":       {common.GetEnvOrDefaultString("ALIYUN_SMS_REGION_ID", "cn-hangzhou")},
		"PhoneNumbers":   {strings.TrimPrefix(phone, "+86")}, "SignName": {sign}, "TemplateCode": {template}, "TemplateParam": {string(params)},
	}
	canonical := strings.ReplaceAll(values.Encode(), "+", "%20")
	canonical = strings.ReplaceAll(url.QueryEscape(canonical), "+", "%20")
	mac := hmac.New(sha1.New, []byte(secret+"&"))
	mac.Write([]byte("GET&%2F&" + canonical))
	values.Set("Signature", base64.StdEncoding.EncodeToString(mac.Sum(nil)))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://dysmsapi.aliyuncs.com/?"+values.Encode(), nil)
	if err != nil {
		return ErrUnavailable
	}
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return ErrUnavailable
	}
	defer response.Body.Close()
	var result struct{ Code string }
	if response.StatusCode != http.StatusOK || common.DecodeJson(io.LimitReader(response.Body, 65536), &result) != nil || result.Code != "OK" {
		return ErrUnavailable
	}
	return nil
}
