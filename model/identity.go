package model

import (
	"crypto/sha256"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// IdentityLock bounds the cross-process mutex table to 256 rows, without
// retaining any identifiers. Collisions only serialize unrelated sign-ins.
type IdentityLock struct {
	Bucket int `gorm:"primaryKey;autoIncrement:false"`
}

// LockIdentityKeys must run before any non-locking reads in the transaction.
// Upsert locks even a previously absent key until commit on all three engines.
func LockIdentityKeys(tx *gorm.DB, keys []string) error {
	buckets := make([]int, 0, len(keys))
	for _, key := range keys {
		buckets = append(buckets, int(sha256.Sum256([]byte(strings.ToLower(key)))[0]))
	}
	slices.Sort(buckets)
	for _, bucket := range slices.Compact(buckets) {
		if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "bucket"}}, DoUpdates: clause.AssignmentColumns([]string{"bucket"})}).Create(&IdentityLock{Bucket: bucket}).Error; err != nil {
			return err
		}
	}
	return nil
}

func IdentityOwners(tx *gorm.DB, column, value string) ([]User, error) {
	var users []User
	err := lockForUpdate(tx.Unscoped()).Where(clause.Eq{Column: clause.Column{Name: column}, Value: value}).Limit(2).Find(&users).Error
	return users, err
}

// Provisioned hashes cannot authenticate or count as an enrolled factor.
const provisionedPasswordPrefix = "!external!"
const hasPasswordSQL = "CASE WHEN password <> '' AND password NOT LIKE '" + provisionedPasswordPrefix + "%' THEN 1 ELSE 0 END AS has_password"

func (user *User) HasLocalPassword() bool {
	return user.Password != "" && !strings.HasPrefix(user.Password, provisionedPasswordPrefix)
}

type IdentityFieldPatch struct {
	Set   bool
	Value string
}

type UserIdentityPatch struct {
	Phone         IdentityFieldPatch
	AuthingId     IdentityFieldPatch
	WeChatUnionId IdentityFieldPatch
}

// ApplyIdentityPatchWithTx validates uniqueness across active and soft-deleted
// accounts under transaction-scoped identity locks and updates changed fields.
func ApplyIdentityPatchWithTx(tx *gorm.DB, userID int, patch UserIdentityPatch) (bool, error) {
	if userID <= 0 {
		return false, common.NewMessage("ID is empty!")
	}
	entries := []struct {
		column string
		patch  IdentityFieldPatch
	}{
		{column: "phone", patch: patch.Phone},
		{column: "authing_id", patch: patch.AuthingId},
		{column: "wechat_unionid", patch: patch.WeChatUnionId},
	}

	keys := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.patch.Set && entry.patch.Value != "" {
			keys = append(keys, entry.column+":"+entry.patch.Value)
		}
	}
	if len(keys) > 0 {
		if err := LockIdentityKeys(tx, keys); err != nil {
			return false, err
		}
	}

	var current User
	if err := lockForUpdate(tx).First(&current, userID).Error; err != nil {
		return false, err
	}

	existing := map[string]*string{
		"phone":          current.Phone,
		"authing_id":     current.AuthingId,
		"wechat_unionid": current.WeChatUnionId,
	}

	updates := map[string]any{}
	for _, entry := range entries {
		if !entry.patch.Set {
			continue
		}
		prev := ""
		if ptr := existing[entry.column]; ptr != nil {
			prev = *ptr
		}
		if prev == entry.patch.Value {
			continue
		}
		if entry.column == "phone" {
			updates["phone_verified_at"] = nil
		}
		if entry.patch.Value == "" {
			updates[entry.column] = nil
			continue
		}
		owners, err := IdentityOwners(tx, entry.column, entry.patch.Value)
		if err != nil {
			return false, err
		}
		for _, owner := range owners {
			if owner.Id != userID {
				return false, common.NewMessage("These sign-in details conflict with another account. Contact support to verify ownership.")
			}
		}
		updates[entry.column] = entry.patch.Value
	}

	if len(updates) == 0 {
		return false, nil
	}
	if err := tx.Model(&User{}).Where("id = ?", userID).Updates(updates).Error; err != nil {
		return false, err
	}
	if _, err := IncrementUserAuthVersionWithTx(tx, userID); err != nil {
		return false, err
	}
	return true, nil
}
