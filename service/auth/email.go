package auth

import (
	"context"
	"fmt"
	"github.com/QuantumNous/new-api/common"
)

type EmailProvider interface {
	Send(context.Context, string, string, string) error
}

// DirectMailEmail uses the configured Aliyun DirectMail SMTP transport.
type DirectMailEmail struct{}

func (DirectMailEmail) Send(ctx context.Context, address, scene, code string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return common.SendEmail("小虎鲸邮箱验证码", address, fmt.Sprintf("<p>您的验证码为 <strong>%s</strong>，10 分钟内有效，仅可使用一次。请勿向他人透露。</p>", code))
}
