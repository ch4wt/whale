package auth

import (
	"crypto/rand"
	"errors"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"gorm.io/gorm"
)

var (
	ErrConflict     = errors.New("identity conflict")
	ErrRegistration = errors.New("registration disabled")
)

// ResolveLogin only provisions accounts with a verified phone. Existing users
// must complete local MFA before a new credential becomes usable.
func ResolveLogin(v VerifiedIdentity) (*model.User, error) {
	var user *model.User
	var created bool
	err := model.DB.Transaction(func(tx *gorm.DB) error {
		var err error
		user, created, err = resolve(tx, v, nil, 0, 0)
		return err
	})
	if err != nil {
		return nil, err
	}
	if created {
		user.FinishInsert(0)
	}
	return user, nil
}

func Bind(v VerifiedIdentity, session model.AuthSessionIdentity) (*model.User, error) {
	var user *model.User
	err := model.DB.Transaction(func(tx *gorm.DB) error {
		var err error
		user, _, err = resolve(tx, v, &session, session.UserID, session.UserAuthVersion)
		return err
	})
	return user, err
}

func SyncLoginWithTx(tx *gorm.DB, v VerifiedIdentity, id int, version int64) error {
	if id <= 0 || version <= 0 {
		return ErrInvalid
	}
	_, _, err := resolve(tx, v, nil, id, version)
	return err
}

func resolve(tx *gorm.DB, v VerifiedIdentity, session *model.AuthSessionIdentity, id int, version int64) (*model.User, bool, error) {
	if v.Provider == "" || (v.Provider == "authing" && v.AuthingSub == "") || len(v.AuthingSub) > 128 || len(v.WeChatUnionID) > 64 || len(v.WeChatOpenID) > 64 {
		return nil, false, ErrInvalid
	}
	if v.Phone != "" {
		normalizedPhone, err := NormalizePhone(v.Phone)
		if err != nil {
			return nil, false, err
		}
		v.Phone = normalizedPhone
	}
	fields := []struct{ column, value string }{
		{"authing_id", v.AuthingSub}, {"wechat_unionid", v.WeChatUnionID}, {"wechat_id", v.WeChatOpenID}, {"phone", v.Phone},
	}
	var keys []string
	for _, f := range fields {
		if f.value == "" {
			continue
		}
		if f.column != "phone" && !ValidExternalID(f.value, 128) {
			return nil, false, ErrInvalid
		}
		keys = append(keys, f.column+":"+f.value)
	}
	if len(keys) == 0 {
		return nil, false, ErrInvalid
	}
	if err := model.LockIdentityKeys(tx, keys); err != nil {
		return nil, false, err
	}
	var owner *model.User
	if session != nil {
		if err := model.ValidateAuthSessionWithTx(tx, *session); err != nil {
			return nil, false, err
		}
		owner = &model.User{}
		if err := tx.First(owner, id).Error; err != nil {
			return nil, false, err
		}
	}
	// Keep looking after the first match: any second owner (even soft-deleted)
	// reserves the key. Never silently replace a different identifier.
	for _, f := range fields {
		if f.value == "" {
			continue
		}
		matches, err := model.IdentityOwners(tx, f.column, f.value)
		if err != nil {
			return nil, false, err
		}
		if len(matches) == 0 {
			continue
		}
		candidate := &matches[0]
		if len(matches) > 1 || candidate.DeletedAt.Valid || (owner != nil && owner.Id != candidate.Id) {
			return nil, false, ErrConflict
		}
		owner = candidate
	}
	if id != 0 && (owner == nil || owner.Id != id || owner.AuthVersion != version) {
		return nil, false, model.ErrUserSessionInactive
	}
	if owner == nil {
		if !common.RegisterEnabled {
			return nil, false, ErrRegistration
		}
		if v.Phone == "" {
			return nil, false, ErrPhone
		}
		username := "u_" + strings.ToLower(rand.Text()[:18])
		now := time.Now().UTC()
		owner = &model.User{PhoneVerifiedAt: &now, AuthProvider: v.Provider,
			Username: username, DisplayName: username, Password: rand.Text() + rand.Text(),
			Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AuthVersion: 1,
			Phone: &v.Phone, WeChatId: v.WeChatOpenID,
		}
		if v.AuthingSub != "" {
			owner.AuthingId = &v.AuthingSub
		}
		if v.WeChatUnionID != "" {
			owner.WeChatUnionId = &v.WeChatUnionID
		}
		return owner, true, owner.InsertWithTx(tx, 0)
	}
	if owner.Status != common.UserStatusEnabled || owner.AuthVersion <= 0 {
		return nil, false, model.ErrUserSessionInactive
	}
	// A case-insensitive database collation must never turn an opaque subject
	// into a match. Compare the actual values before accepting any owner.
	stored := map[string]*string{
		"authing_id": owner.AuthingId, "wechat_unionid": owner.WeChatUnionId,
		"wechat_id": &owner.WeChatId, "phone": owner.Phone,
	}
	changes := map[string]any{}
	if v.Phone != "" && owner.PhoneVerifiedAt == nil {
		changes["phone_verified_at"] = time.Now().UTC()
	}
	for _, f := range fields {
		if f.value == "" {
			continue
		}
		previous := stored[f.column]
		if previous == nil || *previous == "" {
			changes[f.column] = f.value
			continue
		}
		if *previous != f.value {
			return nil, false, ErrConflict
		}
	}
	if v.Provider == "authing" && v.Phone == "" && owner.Phone == nil {
		return nil, false, ErrPhone
	}
	if id != 0 && len(changes) > 0 {
		if err := tx.Model(&model.User{}).Where("id = ?", id).Updates(changes).Error; err != nil {
			return nil, false, err
		}
	}
	return owner, false, nil
}
