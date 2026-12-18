// Package auth validates external identities and resolves them to local accounts.
package auth

import (
	"context"
	"errors"
	"regexp"
	"strings"
)

type VerifiedIdentity struct {
	Provider, Phone, WeChatOpenID, WeChatUnionID, Nickname, Avatar string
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

// AuthorizationCodeProvider describes the official website OAuth exchange.
type AuthorizationCodeProvider interface {
	IdentityProvider
	Origin() string
	Authorization(secret string) (state, endpoint string)
	ValidState(secret, state string) bool
}
