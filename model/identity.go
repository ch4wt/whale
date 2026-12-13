package model

import (
	"crypto/sha256"
	"slices"
	"strings"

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
