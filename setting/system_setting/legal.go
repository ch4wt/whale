package system_setting

import (
	_ "embed"

	"github.com/QuantumNous/new-api/setting/config"
)

type LegalSettings struct {
	UserAgreement string `json:"user_agreement"`
	PrivacyPolicy string `json:"privacy_policy"`
}

// Initial documents are defaults only; persisted administrator settings take precedence.
//
//go:embed user-agreement.md
var initialUserAgreement string

//go:embed privacy-policy.md
var initialPrivacyPolicy string

var defaultLegalSettings = LegalSettings{
	UserAgreement: initialUserAgreement,
	PrivacyPolicy: initialPrivacyPolicy,
}

func init() {
	config.GlobalConfig.Register("legal", &defaultLegalSettings)
}

func GetLegalSettings() *LegalSettings {
	return &defaultLegalSettings
}
