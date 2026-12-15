package model

import (
	"time"
)

const (
	GiftStatusActive    = "active"
	GiftStatusExhausted = "exhausted"
	GiftStatusExpired   = "expired"
	GiftStatusRevoked   = "revoked"

	GiftSourceSignup          = "signup"
	GiftSourceInvitee         = "invitee"
	GiftSourceCheckin         = "checkin"
	GiftSourceAffTransfer     = "aff_transfer"
	GiftSourceRedemption      = "redemption"
	GiftSourceManualGift      = "manual_gift"
	GiftSourceErrorCorrection = "error_correction"
	GiftSourceMigration       = "migration"
)

// GiftRecord 赠金发放记录（含有效期与批次消耗追踪）
type GiftRecord struct {
	Id             int    `json:"id" gorm:"primaryKey"`
	UserId         int    `json:"user_id" gorm:"index;index:idx_gift_user_status_exp,priority:1"`
	Amount         int    `json:"amount" gorm:"type:bigint;not null;default:0"` // 原始发放额度（quota 单位）
	RemainingQuota int    `json:"remaining_quota" gorm:"type:bigint;not null;default:0"`
	UsedQuota      int    `json:"used_quota" gorm:"type:bigint;not null;default:0"`
	ReclaimedQuota int    `json:"reclaimed_quota" gorm:"type:bigint;not null;default:0"`
	RevokedQuota   int    `json:"revoked_quota" gorm:"type:bigint;not null;default:0"`
	Source         string `json:"source" gorm:"type:varchar(32);not null;default:''"`
	Note           string `json:"note" gorm:"type:varchar(128)"`
	CreatedAt      int64  `json:"created_at"`
	ExpiresAt      int64  `json:"expires_at" gorm:"index:idx_gift_user_status_exp,priority:3"`
	Status         string `json:"status" gorm:"type:varchar(16);default:'active';index:idx_gift_user_status_exp,priority:2"`
	UpdatedAt      int64  `json:"updated_at" gorm:"type:bigint;not null;default:0"`
}

func (GiftRecord) TableName() string { return "user_gift_records" }

// AddGiftRecord 发放赠金并记录有效期（默认 7 天）。
// Deprecated: 新代码应调用 CreditGiftQuotaTx / CreditGiftQuota 以保证双钱包原子性。
func AddGiftRecord(userId, amount int, note string) error {
	if userId <= 0 || amount <= 0 {
		return nil
	}
	now := time.Now().Unix()
	return DB.Create(&GiftRecord{
		UserId:         userId,
		Amount:         amount,
		RemainingQuota: amount,
		Source:         GiftSourceManualGift,
		Note:           truncateRunes(note, 128),
		CreatedAt:      now,
		ExpiresAt:      now + 7*24*3600,
		Status:         GiftStatusActive,
		UpdatedAt:      now,
	}).Error
}
