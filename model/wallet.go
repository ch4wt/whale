package model

import (
	"errors"
	"maps"
	"math"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/shopspring/decimal"
	"gorm.io/gorm"
)

const (
	WalletAdjustOfflineTopup    = "offline_topup"    // +paid_quota (cash inflow)
	WalletAdjustCashRefund      = "cash_refund"      // -paid_quota (must <= paid_quota; cash outflow)
	WalletAdjustManualGift      = "manual_gift"      // +gift_quota + GiftRecord
	WalletAdjustRevokeGift      = "revoke_gift"      // -gift_quota (must <= gift_quota) + FEFO revoke GiftRecords
	WalletAdjustErrorCorrection = "error_correction" // signed delta on explicit wallet_target ("paid"|"gift")
	WalletAdjustInternalGrant   = "internal_grant"   // signed delta on paid_quota, target.Role >= RoleAdminUser ONLY
)

const (
	WalletTargetPaid = "paid"
	WalletTargetGift = "gift"
)

type WalletAdjustment struct {
	Id             int     `json:"id" gorm:"primaryKey"`
	UserId         int     `json:"user_id" gorm:"not null;index"`
	OperatorId     int     `json:"operator_id" gorm:"not null;index"`
	AdjustType     string  `json:"adjust_type" gorm:"type:varchar(32);not null;index"`
	WalletTarget   string  `json:"wallet_target" gorm:"type:varchar(16);not null"` // "paid" | "gift"
	DeltaQuota     int     `json:"delta_quota" gorm:"type:bigint;not null"`
	AmountCNY      float64 `json:"amount_cny" gorm:"type:decimal(14,4);not null;default:0"`
	PaidBefore     int     `json:"paid_before" gorm:"type:bigint;not null;default:0"`
	PaidAfter      int     `json:"paid_after" gorm:"type:bigint;not null;default:0"`
	GiftBefore     int     `json:"gift_before" gorm:"type:bigint;not null;default:0"`
	GiftAfter      int     `json:"gift_after" gorm:"type:bigint;not null;default:0"`
	GiftExpireDays int     `json:"gift_expire_days" gorm:"type:int;not null;default:0"`
	GiftRecordId   int     `json:"gift_record_id" gorm:"not null;default:0"`
	Note           string  `json:"note" gorm:"type:varchar(512);not null"`
	RequestIp      string  `json:"request_ip" gorm:"type:varchar(64);not null;default:''"`
	CreatedAt      int64   `json:"created_at" gorm:"type:bigint;not null;default:0;index"`
}

func (WalletAdjustment) TableName() string { return "wallet_adjustments" }

type GiftBatchDeduction struct {
	GiftRecordId int `json:"gift_record_id"`
	Amount       int `json:"amount"`
}

type WalletDeduction struct {
	PaidDeducted int                  `json:"paid_deducted"`
	GiftDeducted int                  `json:"gift_deducted"`
	Batches      []GiftBatchDeduction `json:"batches,omitempty"`
}

func (d *WalletDeduction) Total() int {
	if d == nil {
		return 0
	}
	return d.PaidDeducted + d.GiftDeducted
}

func (d *WalletDeduction) Merge(other WalletDeduction) {
	if d == nil {
		return
	}
	d.PaidDeducted += other.PaidDeducted
	d.GiftDeducted += other.GiftDeducted
	for _, b := range other.Batches {
		if b.Amount == 0 {
			continue
		}
		merged := false
		for i := range d.Batches {
			if d.Batches[i].GiftRecordId == b.GiftRecordId {
				d.Batches[i].Amount += b.Amount
				merged = true
				break
			}
		}
		if !merged {
			d.Batches = append(d.Batches, b)
		}
	}
}

type WalletAdjustmentRequest struct {
	UserId         int
	OperatorId     int
	OperatorRole   int
	AdjustType     string // WalletAdjust* constants
	WalletTarget   string // required for error_correction ("paid" | "gift")
	DeltaQuota     int    // positive magnitude for offline_topup/cash_refund/manual_gift/revoke_gift; signed for error_correction/internal_grant
	GiftExpireDays int    // optional for manual_gift / positive error_correction:gift (default 7 when omitted via API; 0 = never expires)
	Note           string // mandatory, trimmed len 1..500
	RequestIp      string
}

var (
	ErrInsufficientWalletBalance = errors.New("insufficient wallet balance")
	ErrInsufficientPaidQuota     = errors.New("insufficient paid quota for cash refund")
	ErrInsufficientGiftQuota     = errors.New("insufficient gift quota")
	ErrInvalidWalletAdjustment   = errors.New("invalid wallet adjustment")
	ErrInternalGrantRoleRequired = errors.New("internal_grant only allowed for admin/root users")
	ErrRawQuotaOverwriteBanned   = errors.New("raw quota overwrite is forbidden; use /api/user/wallet/adjust")
)

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes])
}

func reclaimExpiredGiftBatchesLockedTx(tx *gorm.DB, user *User, now int64) (int, error) {
	if user == nil || user.Id <= 0 || user.GiftQuota <= 0 {
		return 0, nil
	}
	if !tx.Migrator().HasTable(&GiftRecord{}) {
		return 0, nil
	}
	if now <= 0 {
		now = common.GetTimestamp()
	}
	var expired []GiftRecord
	if err := lockForUpdate(tx).
		Where("user_id = ? AND status = ? AND expires_at > 0 AND expires_at <= ?", user.Id, GiftStatusActive, now).
		Order("expires_at ASC, id ASC").
		Find(&expired).Error; err != nil {
		return 0, err
	}
	if len(expired) == 0 {
		return 0, nil
	}

	reclaimedTotal := 0
	for i := range expired {
		batch := &expired[i]
		rem := max(batch.RemainingQuota, 0)
		reclaimedTotal += rem
		if err := tx.Model(&GiftRecord{}).Where("id = ?", batch.Id).Updates(map[string]any{
			"remaining_quota": 0,
			"reclaimed_quota": batch.ReclaimedQuota + rem,
			"status":          GiftStatusExpired,
			"updated_at":      now,
		}).Error; err != nil {
			return 0, err
		}
	}

	deduct := min(reclaimedTotal, max(user.GiftQuota, 0))
	if deduct > 0 {
		if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(map[string]any{
			"gift_quota": gorm.Expr("gift_quota - ?", deduct),
			"quota":      gorm.Expr("quota - ?", deduct),
		}).Error; err != nil {
			return 0, err
		}
		user.GiftQuota -= deduct
		user.Quota -= deduct
	}
	return deduct, nil
}

// ReclaimExpiredGiftBatchesTx locks the user row and all expired active gift
// batches inside tx, transitioning them to status='expired' and moving
// remaining_quota to reclaimed_quota.
func ReclaimExpiredGiftBatchesTx(tx *gorm.DB, userId int, now int64) (reclaimedQuota int, err error) {
	if userId <= 0 {
		return 0, nil
	}
	var user User
	if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
		return 0, err
	}
	return reclaimExpiredGiftBatchesLockedTx(tx, &user, now)
}

func ReclaimExpiredGiftBatches(userId int) (reclaimedQuota int, err error) {
	if userId <= 0 {
		return 0, nil
	}
	if !DB.Migrator().HasTable(&GiftRecord{}) {
		return 0, nil
	}
	now := common.GetTimestamp()
	var count int64
	if err := DB.Model(&GiftRecord{}).
		Where("user_id = ? AND status = ? AND expires_at > 0 AND expires_at <= ?", userId, GiftStatusActive, now).
		Count(&count).Error; err != nil {
		return 0, err
	}
	if count == 0 {
		return 0, nil
	}
	err = DB.Transaction(func(tx *gorm.DB) error {
		var txErr error
		reclaimedQuota, txErr = ReclaimExpiredGiftBatchesTx(tx, userId, now)
		return txErr
	})
	if err != nil {
		return 0, err
	}
	if reclaimedQuota > 0 {
		if cacheErr := cacheDecrUserQuota(userId, int64(reclaimedQuota)); cacheErr != nil {
			common.SysLog(common.LogText("failed to sync expired gift reclaim to user quota cache: %s", cacheErr.Error()))
		}
	}
	return reclaimedQuota, nil
}

func ReclaimAllExpiredGiftBatches(limit int) (reclaimedUsers int, reclaimedQuota int, err error) {
	if limit <= 0 {
		limit = 200
	}
	now := common.GetTimestamp()
	var userIds []int
	if err := DB.Model(&GiftRecord{}).
		Distinct("user_id").
		Where("status = ? AND expires_at > 0 AND expires_at <= ?", GiftStatusActive, now).
		Order("user_id ASC").
		Limit(limit).
		Pluck("user_id", &userIds).Error; err != nil {
		return 0, 0, err
	}
	for _, uid := range userIds {
		var userReclaimed int
		txErr := DB.Transaction(func(tx *gorm.DB) error {
			var e error
			userReclaimed, e = ReclaimExpiredGiftBatchesTx(tx, uid, now)
			return e
		})
		if txErr != nil {
			common.SysError(common.LogText("failed to reclaim expired gift batches for user %d: %s", uid, txErr.Error()))
			continue
		}
		reclaimedUsers++
		reclaimedQuota += userReclaimed
		if userReclaimed > 0 {
			if cacheErr := cacheDecrUserQuota(uid, int64(userReclaimed)); cacheErr != nil {
				common.SysLog(common.LogText("failed to sync expired gift reclaim to user quota cache: %s", cacheErr.Error()))
			}
		}
	}
	return reclaimedUsers, reclaimedQuota, nil
}

func consumeWalletQuotaLockedTx(tx *gorm.DB, user *User, amount int, allowOverdraft bool, now int64) (WalletDeduction, error) {
	if amount < 0 {
		return WalletDeduction{}, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return WalletDeduction{}, nil
	}
	if !allowOverdraft && user.PaidQuota+user.GiftQuota < amount {
		return WalletDeduction{}, ErrInsufficientWalletBalance
	}

	remaining := amount
	var deduction WalletDeduction

	if user.GiftQuota > 0 && remaining > 0 {
		if tx.Migrator().HasTable(&GiftRecord{}) {
			var batches []GiftRecord
			if err := lockForUpdate(tx).
				Where("user_id = ? AND status = ? AND remaining_quota > 0 AND (expires_at = 0 OR expires_at > ?)", user.Id, GiftStatusActive, now).
				Order("CASE WHEN expires_at > 0 THEN 0 ELSE 1 END ASC, expires_at ASC, id ASC").
				Find(&batches).Error; err != nil {
				return WalletDeduction{}, err
			}
			for i := range batches {
				if remaining <= 0 || deduction.GiftDeducted >= user.GiftQuota {
					break
				}
				b := &batches[i]
				availGift := user.GiftQuota - deduction.GiftDeducted
				take := min(remaining, b.RemainingQuota, availGift)
				if take <= 0 {
					continue
				}
				newRem := b.RemainingQuota - take
				newUsed := b.UsedQuota + take
				newStatus := b.Status
				if newRem == 0 {
					newStatus = GiftStatusExhausted
				}
				if err := tx.Model(&GiftRecord{}).Where("id = ?", b.Id).Updates(map[string]any{
					"remaining_quota": newRem,
					"used_quota":      newUsed,
					"status":          newStatus,
					"updated_at":      now,
				}).Error; err != nil {
					return WalletDeduction{}, err
				}
				deduction.GiftDeducted += take
				deduction.Batches = append(deduction.Batches, GiftBatchDeduction{
					GiftRecordId: b.Id,
					Amount:       take,
				})
				remaining -= take
			}
		}
		// Fallback only if user.GiftQuota exceeds backed batches (synthetic fixtures).
		if remaining > 0 && deduction.GiftDeducted < user.GiftQuota {
			extraGift := min(remaining, user.GiftQuota-deduction.GiftDeducted)
			deduction.GiftDeducted += extraGift
			remaining -= extraGift
		}
	}

	if remaining > 0 {
		deduction.PaidDeducted = remaining
	}

	if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(map[string]any{
		"paid_quota": gorm.Expr("paid_quota - ?", deduction.PaidDeducted),
		"gift_quota": gorm.Expr("gift_quota - ?", deduction.GiftDeducted),
		"quota":      gorm.Expr("quota - ?", deduction.Total()),
	}).Error; err != nil {
		return WalletDeduction{}, err
	}
	user.PaidQuota -= deduction.PaidDeducted
	user.GiftQuota -= deduction.GiftDeducted
	user.Quota -= deduction.Total()

	return deduction, nil
}

// ConsumeWalletQuotaTx reclaims expired gift batches first, then consumes gift
// quota in FEFO order before consuming paid quota.
func ConsumeWalletQuotaTx(tx *gorm.DB, userId int, amount int, allowOverdraft bool) (WalletDeduction, error) {
	if amount < 0 {
		return WalletDeduction{}, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return WalletDeduction{}, nil
	}
	now := common.GetTimestamp()
	var user User
	if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
		return WalletDeduction{}, err
	}
	if _, err := reclaimExpiredGiftBatchesLockedTx(tx, &user, now); err != nil {
		return WalletDeduction{}, err
	}
	return consumeWalletQuotaLockedTx(tx, &user, amount, allowOverdraft, now)
}

// ReserveWalletQuota atomically reserves wallet quota in FEFO order without
// overdraft. Any expired gift batches encountered are reclaimed and committed
// even when remaining balance is insufficient.
func ReserveWalletQuota(userId int, amount int) (WalletDeduction, bool, error) {
	if amount < 0 {
		return WalletDeduction{}, false, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return WalletDeduction{}, true, nil
	}
	var (
		deduction        WalletDeduction
		expiredReclaimed int
		reserved         bool
	)
	now := common.GetTimestamp()
	err := DB.Transaction(func(tx *gorm.DB) error {
		var user User
		if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
			return err
		}
		var reclaimErr error
		expiredReclaimed, reclaimErr = reclaimExpiredGiftBatchesLockedTx(tx, &user, now)
		if reclaimErr != nil {
			return reclaimErr
		}
		if user.PaidQuota+user.GiftQuota < amount {
			reserved = false
			return nil
		}
		d, err := consumeWalletQuotaLockedTx(tx, &user, amount, false, now)
		if err != nil {
			return err
		}
		deduction = d
		reserved = true
		return nil
	})
	if err != nil {
		return WalletDeduction{}, false, err
	}
	totalDecr := deduction.Total() + expiredReclaimed
	if totalDecr > 0 {
		if cacheErr := cacheDecrUserQuota(userId, int64(totalDecr)); cacheErr != nil {
			common.SysLog(common.LogText("failed to sync wallet reserve to user quota cache: %s", cacheErr.Error()))
		}
	}
	return deduction, reserved, nil
}

// ConsumeWalletQuotaForce consumes wallet quota in FEFO order, keeping
// gift_quota >= 0 and placing any overdraft exclusively onto paid_quota.
func ConsumeWalletQuotaForce(userId int, amount int) (WalletDeduction, error) {
	if amount < 0 {
		return WalletDeduction{}, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return WalletDeduction{}, nil
	}
	var (
		deduction        WalletDeduction
		expiredReclaimed int
	)
	now := common.GetTimestamp()
	err := DB.Transaction(func(tx *gorm.DB) error {
		var user User
		if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
			return err
		}
		var reclaimErr error
		expiredReclaimed, reclaimErr = reclaimExpiredGiftBatchesLockedTx(tx, &user, now)
		if reclaimErr != nil {
			return reclaimErr
		}
		d, err := consumeWalletQuotaLockedTx(tx, &user, amount, true, now)
		if err != nil {
			return err
		}
		deduction = d
		return nil
	})
	if err != nil {
		return WalletDeduction{}, err
	}
	totalDecr := deduction.Total() + expiredReclaimed
	if totalDecr > 0 {
		if cacheErr := cacheDecrUserQuota(userId, int64(totalDecr)); cacheErr != nil {
			common.SysLog(common.LogText("failed to sync wallet consume to user quota cache: %s", cacheErr.Error()))
		}
	}
	return deduction, nil
}

// RefundWalletQuota performs anti-laundering original-source refund.
// It refunds paid portion FIRST up to ledger.PaidDeducted, then remaining ONLY
// to gift_quota up to ledger.GiftDeducted (restoring batches in reverse order;
// if a batch already expired before refund, moves its restored quota to
// reclaimed_quota & status='expired', NEVER crediting paid_quota or
// resurrecting expired gift). Mutates ledger in place on commit.
func RefundWalletQuota(userId int, refundAmount int, ledger *WalletDeduction) (paidRefunded int, giftRefunded int, expiredReclaimed int, err error) {
	if refundAmount <= 0 || ledger == nil || ledger.Total() <= 0 {
		return 0, 0, 0, nil
	}
	paidTarget := min(refundAmount, max(ledger.PaidDeducted, 0))
	remAfterPaid := refundAmount - paidTarget
	giftTarget := min(remAfterPaid, max(ledger.GiftDeducted, 0))
	if paidTarget == 0 && giftTarget == 0 {
		return 0, 0, 0, nil
	}

	var (
		nextPaidDeducted int
		nextGiftDeducted int
		nextBatches      []GiftBatchDeduction
		preReclaimed     int
	)
	now := common.GetTimestamp()
	err = DB.Transaction(func(tx *gorm.DB) error {
		var user User
		if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
			return err
		}
		var reclaimErr error
		preReclaimed, reclaimErr = reclaimExpiredGiftBatchesLockedTx(tx, &user, now)
		if reclaimErr != nil {
			return reclaimErr
		}

		paidRefunded = paidTarget
		giftRefunded = 0
		expiredReclaimed = 0
		nextPaidDeducted = ledger.PaidDeducted - paidTarget
		nextGiftDeducted = ledger.GiftDeducted - giftTarget
		nextBatches = slices.Clone(ledger.Batches)

		giftLeft := giftTarget
		for i := len(nextBatches) - 1; i >= 0 && giftLeft > 0; i-- {
			b := &nextBatches[i]
			if b.Amount <= 0 {
				continue
			}
			restore := min(giftLeft, b.Amount)
			var gr GiftRecord
			findErr := lockForUpdate(tx).First(&gr, b.GiftRecordId).Error
			if errors.Is(findErr, gorm.ErrRecordNotFound) {
				expiredReclaimed += restore
				b.Amount -= restore
				giftLeft -= restore
				continue
			}
			if findErr != nil {
				return findErr
			}

			isExpired := gr.Status == GiftStatusExpired || (gr.ExpiresAt > 0 && gr.ExpiresAt <= now)
			isRevoked := gr.Status == GiftStatusRevoked
			switch {
			case isExpired:
				newUsed := max(gr.UsedQuota-restore, 0)
				if err := tx.Model(&GiftRecord{}).Where("id = ?", gr.Id).Updates(map[string]any{
					"remaining_quota": 0,
					"used_quota":      newUsed,
					"reclaimed_quota": gr.ReclaimedQuota + restore,
					"status":          GiftStatusExpired,
					"updated_at":      now,
				}).Error; err != nil {
					return err
				}
				expiredReclaimed += restore
			case isRevoked:
				newUsed := max(gr.UsedQuota-restore, 0)
				if err := tx.Model(&GiftRecord{}).Where("id = ?", gr.Id).Updates(map[string]any{
					"used_quota":    newUsed,
					"revoked_quota": gr.RevokedQuota + restore,
					"status":        GiftStatusRevoked,
					"updated_at":    now,
				}).Error; err != nil {
					return err
				}
				expiredReclaimed += restore
			default:
				newUsed := max(gr.UsedQuota-restore, 0)
				if err := tx.Model(&GiftRecord{}).Where("id = ?", gr.Id).Updates(map[string]any{
					"remaining_quota": gr.RemainingQuota + restore,
					"used_quota":      newUsed,
					"status":          GiftStatusActive,
					"updated_at":      now,
				}).Error; err != nil {
					return err
				}
				giftRefunded += restore
			}
			b.Amount -= restore
			giftLeft -= restore
		}
		if giftLeft > 0 {
			giftRefunded += giftLeft
		}

		totalCredit := paidRefunded + giftRefunded
		if totalCredit > 0 {
			if user.Quota > common.MaxWalletQuota-totalCredit {
				return ErrWalletQuotaLimitExceeded
			}
			if err := tx.Model(&User{}).Where("id = ?", userId).Updates(map[string]any{
				"paid_quota": gorm.Expr("paid_quota + ?", paidRefunded),
				"gift_quota": gorm.Expr("gift_quota + ?", giftRefunded),
				"quota":      gorm.Expr("quota + ?", totalCredit),
			}).Error; err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, 0, 0, err
	}

	filtered := make([]GiftBatchDeduction, 0, len(nextBatches))
	for _, b := range nextBatches {
		if b.Amount > 0 {
			filtered = append(filtered, b)
		}
	}
	ledger.PaidDeducted = nextPaidDeducted
	ledger.GiftDeducted = nextGiftDeducted
	ledger.Batches = filtered

	netDelta := int64(paidRefunded + giftRefunded - preReclaimed)
	if netDelta != 0 {
		if cacheErr := cacheIncrUserQuota(userId, netDelta); cacheErr != nil {
			common.SysLog(common.LogText("failed to sync wallet refund to user quota cache: %s", cacheErr.Error()))
		}
	}
	return paidRefunded, giftRefunded, expiredReclaimed, nil
}

func CreditPaidQuotaTx(tx *gorm.DB, userId int, amount int, extraUserUpdates map[string]any) error {
	if userId <= 0 {
		return common.NewMessage("ID is empty!")
	}
	if amount < 0 {
		return errors.New("quota cannot be negative")
	}
	if amount == 0 && len(extraUserUpdates) == 0 {
		return nil
	}
	if err := common.ValidateWalletQuota(amount); err != nil {
		return ErrWalletQuotaLimitExceeded
	}
	var user User
	if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
		return err
	}
	if amount > 0 && user.Quota > common.MaxWalletQuota-amount {
		return ErrWalletQuotaLimitExceeded
	}
	updates := make(map[string]any, len(extraUserUpdates)+2)
	maps.Copy(updates, extraUserUpdates)
	if amount > 0 {
		updates["paid_quota"] = gorm.Expr("paid_quota + ?", amount)
		updates["quota"] = gorm.Expr("quota + ?", amount)
	}
	return tx.Model(&User{}).Where("id = ?", userId).Updates(updates).Error
}

func CreditPaidQuota(userId int, amount int) error {
	if amount < 0 {
		return errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return nil
	}
	err := DB.Transaction(func(tx *gorm.DB) error {
		return CreditPaidQuotaTx(tx, userId, amount, nil)
	})
	if err != nil {
		return err
	}
	syncCreditUserQuotaCache(userId, amount, "credit_paid")
	return nil
}

func CreditGiftQuotaTx(tx *gorm.DB, userId int, amount int, expireDays int, source string, note string) (*GiftRecord, error) {
	if userId <= 0 {
		return nil, common.NewMessage("ID is empty!")
	}
	if amount < 0 {
		return nil, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return nil, nil
	}
	if expireDays < 0 || expireDays > 3650 {
		return nil, ErrInvalidWalletAdjustment
	}
	if err := common.ValidateWalletQuota(amount); err != nil {
		return nil, ErrWalletQuotaLimitExceeded
	}
	var user User
	if err := lockForUpdate(tx).First(&user, userId).Error; err != nil {
		return nil, err
	}
	if user.Quota > common.MaxWalletQuota-amount {
		return nil, ErrWalletQuotaLimitExceeded
	}
	if err := tx.Model(&User{}).Where("id = ?", userId).Updates(map[string]any{
		"gift_quota": gorm.Expr("gift_quota + ?", amount),
		"quota":      gorm.Expr("quota + ?", amount),
	}).Error; err != nil {
		return nil, err
	}
	now := common.GetTimestamp()
	var expiresAt int64
	if expireDays > 0 {
		expiresAt = now + int64(expireDays)*86400
	}
	record := &GiftRecord{
		UserId:         userId,
		Amount:         amount,
		RemainingQuota: amount,
		Source:         source,
		Note:           truncateRunes(strings.TrimSpace(note), 128),
		CreatedAt:      now,
		ExpiresAt:      expiresAt,
		Status:         GiftStatusActive,
		UpdatedAt:      now,
	}
	if err := tx.Create(record).Error; err != nil {
		return nil, err
	}
	return record, nil
}

func CreditGiftQuota(userId int, amount int, expireDays int, source string, note string) (*GiftRecord, error) {
	if amount < 0 {
		return nil, errors.New("quota cannot be negative")
	}
	if amount == 0 {
		return nil, nil
	}
	var record *GiftRecord
	err := DB.Transaction(func(tx *gorm.DB) error {
		var txErr error
		record, txErr = CreditGiftQuotaTx(tx, userId, amount, expireDays, source, note)
		return txErr
	})
	if err != nil {
		return nil, err
	}
	syncCreditUserQuotaCache(userId, amount, "credit_gift")
	return record, nil
}

func ApplyWalletAdjustment(req WalletAdjustmentRequest) (*WalletAdjustment, error) {
	adj, _, err := applyWalletAdjustmentWithUsername(req)
	return adj, err
}

func applyWalletAdjustmentWithUsername(req WalletAdjustmentRequest) (*WalletAdjustment, string, error) {
	if req.UserId <= 0 || req.DeltaQuota == 0 {
		return nil, "", ErrInvalidWalletAdjustment
	}
	note := strings.TrimSpace(req.Note)
	if note == "" || utf8.RuneCountInString(note) > 500 {
		return nil, "", ErrInvalidWalletAdjustment
	}
	if req.GiftExpireDays < 0 || req.GiftExpireDays > 3650 {
		return nil, "", ErrInvalidWalletAdjustment
	}

	var (
		walletTarget string
		signedDelta  int
	)
	switch req.AdjustType {
	case WalletAdjustOfflineTopup:
		if req.DeltaQuota <= 0 {
			return nil, "", ErrInvalidWalletAdjustment
		}
		walletTarget = WalletTargetPaid
		signedDelta = req.DeltaQuota
	case WalletAdjustCashRefund:
		if req.DeltaQuota <= 0 {
			return nil, "", ErrInvalidWalletAdjustment
		}
		walletTarget = WalletTargetPaid
		signedDelta = -req.DeltaQuota
	case WalletAdjustManualGift:
		if req.DeltaQuota <= 0 {
			return nil, "", ErrInvalidWalletAdjustment
		}
		walletTarget = WalletTargetGift
		signedDelta = req.DeltaQuota
	case WalletAdjustRevokeGift:
		if req.DeltaQuota <= 0 {
			return nil, "", ErrInvalidWalletAdjustment
		}
		walletTarget = WalletTargetGift
		signedDelta = -req.DeltaQuota
	case WalletAdjustErrorCorrection:
		walletTarget = strings.TrimSpace(req.WalletTarget)
		if walletTarget != WalletTargetPaid && walletTarget != WalletTargetGift {
			return nil, "", ErrInvalidWalletAdjustment
		}
		signedDelta = req.DeltaQuota
	case WalletAdjustInternalGrant:
		walletTarget = WalletTargetPaid
		signedDelta = req.DeltaQuota
	default:
		return nil, "", ErrInvalidWalletAdjustment
	}

	if signedDelta > common.MaxWalletQuota || signedDelta < -common.MaxWalletQuota {
		return nil, "", ErrWalletQuotaLimitExceeded
	}

	var (
		adjustment   *WalletAdjustment
		username     string
		preReclaimed int
	)
	now := common.GetTimestamp()
	err := DB.Transaction(func(tx *gorm.DB) error {
		var user User
		if err := lockForUpdate(tx).First(&user, req.UserId).Error; err != nil {
			return err
		}
		username = user.Username
		if req.OperatorRole > 0 && req.OperatorRole != common.RoleRootUser && req.OperatorRole <= user.Role {
			return ErrUserQuotaPermission
		}
		if req.AdjustType == WalletAdjustInternalGrant && user.Role < common.RoleAdminUser {
			return ErrInternalGrantRoleRequired
		}

		var reclaimErr error
		preReclaimed, reclaimErr = reclaimExpiredGiftBatchesLockedTx(tx, &user, now)
		if reclaimErr != nil {
			return reclaimErr
		}

		paidBefore := user.PaidQuota
		giftBefore := user.GiftQuota
		paidAfter := paidBefore
		giftAfter := giftBefore
		giftRecordId := 0

		switch walletTarget {
		case WalletTargetPaid:
			if req.AdjustType == WalletAdjustCashRefund && user.PaidQuota < req.DeltaQuota {
				return ErrInsufficientPaidQuota
			}
			if signedDelta > 0 && user.Quota > common.MaxWalletQuota-signedDelta {
				return ErrWalletQuotaLimitExceeded
			}
			if signedDelta < 0 && user.Quota < -common.MaxWalletQuota-signedDelta {
				return ErrWalletQuotaLimitExceeded
			}
			if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(map[string]any{
				"paid_quota": gorm.Expr("paid_quota + ?", signedDelta),
				"quota":      gorm.Expr("quota + ?", signedDelta),
			}).Error; err != nil {
				return err
			}
			paidAfter = paidBefore + signedDelta

		case WalletTargetGift:
			if signedDelta > 0 {
				source := GiftSourceManualGift
				if req.AdjustType == WalletAdjustErrorCorrection {
					source = GiftSourceErrorCorrection
				}
				gr, err := CreditGiftQuotaTx(tx, user.Id, signedDelta, req.GiftExpireDays, source, note)
				if err != nil {
					return err
				}
				if gr != nil {
					giftRecordId = gr.Id
				}
				giftAfter = giftBefore + signedDelta
			} else {
				revokeAmt := -signedDelta
				if user.GiftQuota < revokeAmt {
					return ErrInsufficientGiftQuota
				}
				var batches []GiftRecord
				if err := lockForUpdate(tx).
					Where("user_id = ? AND status = ? AND remaining_quota > 0 AND (expires_at = 0 OR expires_at > ?)", user.Id, GiftStatusActive, now).
					Order("CASE WHEN expires_at > 0 THEN 0 ELSE 1 END ASC, expires_at ASC, id ASC").
					Find(&batches).Error; err != nil {
					return err
				}
				remToRevoke := revokeAmt
				for i := range batches {
					if remToRevoke <= 0 {
						break
					}
					b := &batches[i]
					take := min(remToRevoke, b.RemainingQuota)
					newRem := b.RemainingQuota - take
					newStatus := b.Status
					if newRem == 0 {
						newStatus = GiftStatusRevoked
					}
					if err := tx.Model(&GiftRecord{}).Where("id = ?", b.Id).Updates(map[string]any{
						"remaining_quota": newRem,
						"revoked_quota":   b.RevokedQuota + take,
						"status":          newStatus,
						"updated_at":      now,
					}).Error; err != nil {
						return err
					}
					remToRevoke -= take
				}
				if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(map[string]any{
					"gift_quota": gorm.Expr("gift_quota - ?", revokeAmt),
					"quota":      gorm.Expr("quota - ?", revokeAmt),
				}).Error; err != nil {
					return err
				}
				giftAfter = giftBefore - revokeAmt
			}
		}

		amountCNY := decimal.NewFromInt(int64(signedDelta)).
			Div(decimal.NewFromFloat(common.QuotaPerUnit)).
			Round(4).
			InexactFloat64()

		adj := &WalletAdjustment{
			UserId:         req.UserId,
			OperatorId:     req.OperatorId,
			AdjustType:     req.AdjustType,
			WalletTarget:   walletTarget,
			DeltaQuota:     signedDelta,
			AmountCNY:      amountCNY,
			PaidBefore:     paidBefore,
			PaidAfter:      paidAfter,
			GiftBefore:     giftBefore,
			GiftAfter:      giftAfter,
			GiftExpireDays: req.GiftExpireDays,
			GiftRecordId:   giftRecordId,
			Note:           note,
			RequestIp:      truncateRunes(strings.TrimSpace(req.RequestIp), 64),
			CreatedAt:      now,
		}
		if err := tx.Create(adj).Error; err != nil {
			return err
		}
		adjustment = adj
		return nil
	})
	if err != nil {
		return nil, "", err
	}

	netDelta := int64(signedDelta - preReclaimed)
	if netDelta != 0 {
		if cacheErr := cacheIncrUserQuota(req.UserId, netDelta); cacheErr != nil {
			common.SysLog(common.LogText("failed to sync wallet adjustment to user quota cache: %s", cacheErr.Error()))
		}
	}
	return adjustment, username, nil
}

func ListWalletAdjustments(userId int, adjustType string, startIdx int, limit int) ([]WalletAdjustment, int64, error) {
	if startIdx < 0 {
		startIdx = 0
	}
	if limit <= 0 {
		limit = 20
	}
	query := DB.Model(&WalletAdjustment{})
	if userId > 0 {
		query = query.Where("user_id = ?", userId)
	}
	if adjustType != "" {
		query = query.Where("adjust_type = ?", adjustType)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var items []WalletAdjustment
	if err := query.Order("id DESC").Offset(startIdx).Limit(limit).Find(&items).Error; err != nil {
		return nil, 0, err
	}
	return items, total, nil
}

// ComputeActualCostQuota computes the upstream actual cost quota from a
// pre-group base quota and channel cost ratio using centralized saturation math.
func ComputeActualCostQuota(baseQuota int, costRatio float64) int {
	if baseQuota == 0 {
		return 0
	}
	if math.IsNaN(costRatio) || math.IsInf(costRatio, 0) || costRatio < 0 {
		costRatio = 1.0
	}
	if costRatio == 0 {
		return 0
	}
	if costRatio == 1.0 {
		return baseQuota
	}
	return common.QuotaRound(float64(baseQuota) * costRatio)
}
