package model

import (
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/shopspring/decimal"

	"gorm.io/gorm"
)

const (
	RedemptionFundTypePaid  = "paid"
	RedemptionFundTypeMixed = "mixed"
	RedemptionFundTypeGift  = "gift"
)

type Redemption struct {
	Id             int            `json:"id"`
	UserId         int            `json:"user_id"`
	Key            string         `json:"key" gorm:"type:char(32);uniqueIndex"`
	Status         int            `json:"status" gorm:"default:1"`
	Name           string         `json:"name" gorm:"index"`
	Quota          int            `json:"quota" gorm:"default:100"`
	CreatedTime    int64          `json:"created_time" gorm:"bigint"`
	RedeemedTime   int64          `json:"redeemed_time" gorm:"bigint"`
	Count          int            `json:"count" gorm:"-:all"` // only for api request
	UsedUserId     int            `json:"used_user_id"`
	DeletedAt      gorm.DeletedAt `gorm:"index"`
	ExpiredTime    int64          `json:"expired_time" gorm:"bigint"` // 过期时间，0 表示不过期
	FundType       string         `json:"fund_type" gorm:"type:varchar(16);not null;default:'paid'"`
	PaidAmountCNY  float64        `json:"paid_amount_cny" gorm:"type:decimal(14,4);not null;default:0"`
	GiftExpireDays int            `json:"gift_expire_days" gorm:"type:int;not null;default:0"`
}

// NormalizeAndValidateFund validates and normalizes fund_type, paid_amount_cny,
// and gift_expire_days against the redemption's quota.
func (redemption *Redemption) NormalizeAndValidateFund() error {
	if redemption.Quota <= 0 {
		return errors.New("redemption quota must be positive")
	}
	if err := common.ValidateWalletQuota(redemption.Quota); err != nil {
		return err
	}
	if redemption.GiftExpireDays < 0 || redemption.GiftExpireDays > 3650 {
		return errors.New("gift_expire_days must be between 0 and 3650")
	}
	if math.IsNaN(redemption.PaidAmountCNY) || math.IsInf(redemption.PaidAmountCNY, 0) {
		return errors.New("invalid paid_amount_cny")
	}

	ft := strings.ToLower(strings.TrimSpace(redemption.FundType))
	if ft == "" {
		ft = RedemptionFundTypePaid
	}
	quotaCNY := 0.0
	if common.QuotaPerUnit > 0 {
		quotaCNY = math.Round(float64(redemption.Quota)/common.QuotaPerUnit*1e4) / 1e4
	}

	switch ft {
	case RedemptionFundTypePaid:
		redemption.FundType = RedemptionFundTypePaid
		redemption.PaidAmountCNY = quotaCNY
		redemption.GiftExpireDays = 0
	case RedemptionFundTypeGift:
		redemption.FundType = RedemptionFundTypeGift
		redemption.PaidAmountCNY = 0
	case RedemptionFundTypeMixed:
		if redemption.PaidAmountCNY <= 0 {
			return errors.New("paid_amount_cny must be positive when fund_type is mixed")
		}
		paidQuota, err := common.WalletQuotaFromDecimalStrict(
			decimal.NewFromFloat(redemption.PaidAmountCNY).Mul(decimal.NewFromFloat(common.QuotaPerUnit)),
		)
		if err != nil || paidQuota <= 0 || paidQuota >= redemption.Quota {
			return errors.New("paid_amount_cny must be strictly between 0 and total quota amount when fund_type is mixed")
		}
		redemption.FundType = RedemptionFundTypeMixed
		redemption.PaidAmountCNY = math.Round(redemption.PaidAmountCNY*1e4) / 1e4
	default:
		return errors.New("fund_type must be paid, mixed, or gift")
	}
	return nil
}

func GetAllRedemptions(startIdx int, num int) (redemptions []*Redemption, total int64, err error) {
	// 开始事务
	tx := DB.Begin()
	if tx.Error != nil {
		return nil, 0, tx.Error
	}
	defer func() {
		if r := recover(); r != nil {
			tx.Rollback()
		}
	}()

	// 获取总数
	err = tx.Model(&Redemption{}).Count(&total).Error
	if err != nil {
		tx.Rollback()
		return nil, 0, err
	}

	// 获取分页数据
	err = tx.Order("id desc").Limit(num).Offset(startIdx).Find(&redemptions).Error
	if err != nil {
		tx.Rollback()
		return nil, 0, err
	}

	// 提交事务
	if err = tx.Commit().Error; err != nil {
		return nil, 0, err
	}

	return redemptions, total, nil
}

func SearchRedemptions(keyword string, status string, startIdx int, num int) (redemptions []*Redemption, total int64, err error) {
	tx := DB.Begin()
	if tx.Error != nil {
		return nil, 0, tx.Error
	}
	defer func() {
		if r := recover(); r != nil {
			tx.Rollback()
		}
	}()

	query := tx.Model(&Redemption{})

	if keyword != "" {
		if id, err := strconv.Atoi(keyword); err == nil {
			query = query.Where("id = ? OR name LIKE ?", id, keyword+"%")
		} else {
			query = query.Where("name LIKE ?", keyword+"%")
		}
	}

	if status != "" {
		now := common.GetTimestamp()
		switch status {
		case "expired":
			query = query.Where(
				"status = ? AND expired_time != 0 AND expired_time < ?",
				common.RedemptionCodeStatusEnabled,
				now,
			)
		case strconv.Itoa(common.RedemptionCodeStatusEnabled):
			query = query.Where(
				"status = ? AND (expired_time = 0 OR expired_time >= ?)",
				common.RedemptionCodeStatusEnabled,
				now,
			)
		case strconv.Itoa(common.RedemptionCodeStatusDisabled):
			query = query.Where("status = ?", common.RedemptionCodeStatusDisabled)
		case strconv.Itoa(common.RedemptionCodeStatusUsed):
			query = query.Where("status = ?", common.RedemptionCodeStatusUsed)
		}
	}

	// Get total count
	err = query.Count(&total).Error
	if err != nil {
		tx.Rollback()
		return nil, 0, err
	}

	// Get paginated data
	err = query.Order("id desc").Limit(num).Offset(startIdx).Find(&redemptions).Error
	if err != nil {
		tx.Rollback()
		return nil, 0, err
	}

	if err = tx.Commit().Error; err != nil {
		return nil, 0, err
	}

	return redemptions, total, nil
}

func GetRedemptionById(id int) (*Redemption, error) {
	if id == 0 {
		return nil, common.NewMessage("ID is empty")
	}
	redemption := Redemption{Id: id}
	var err error = nil
	err = DB.First(&redemption, "id = ?", id).Error
	return &redemption, err
}

func Redeem(key string, userId int) (quota int, err error) {
	if key == "" {
		return 0, errors.New("redemption code not provided")
	}
	if userId == 0 {
		return 0, errors.New("invalid user id")
	}
	redemption := &Redemption{}

	keyCol := "`key`"
	if common.UsingMainDatabase(common.DatabaseTypePostgreSQL) {
		keyCol = `"key"`
	}
	common.RandomSleep()
	err = DB.Transaction(func(tx *gorm.DB) error {
		err := lockForUpdate(tx).Where(keyCol+" = ?", key).First(redemption).Error
		if err != nil {
			return errors.New("invalid redemption code")
		}
		if redemption.Status != common.RedemptionCodeStatusEnabled {
			return errors.New("redemption code already used")
		}
		if redemption.ExpiredTime != 0 && redemption.ExpiredTime < common.GetTimestamp() {
			return errors.New("redemption code expired")
		}
		// Compare-and-swap on status: only the transaction that flips
		// enabled -> used may credit quota, so a concurrent redeem of the
		// same code loses here even without a row lock (e.g. on SQLite).
		result := tx.Model(&Redemption{}).
			Where("id = ? AND status = ?", redemption.Id, common.RedemptionCodeStatusEnabled).
			Updates(map[string]any{
				"redeemed_time": common.GetTimestamp(),
				"status":        common.RedemptionCodeStatusUsed,
				"used_user_id":  userId,
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return errors.New("redemption code already used")
		}
		fundType := strings.ToLower(strings.TrimSpace(redemption.FundType))
		if fundType == "" {
			fundType = RedemptionFundTypePaid
		}
		note := "Redemption code"
		if strings.TrimSpace(redemption.Name) != "" {
			note = "Redemption code: " + strings.TrimSpace(redemption.Name)
		}
		switch fundType {
		case RedemptionFundTypePaid:
			return CreditPaidQuotaTx(tx, userId, redemption.Quota, nil)
		case RedemptionFundTypeGift:
			_, giftErr := CreditGiftQuotaTx(tx, userId, redemption.Quota, redemption.GiftExpireDays, "redemption", note)
			return giftErr
		case RedemptionFundTypeMixed:
			paidQuota, qErr := common.WalletQuotaFromDecimalStrict(
				decimal.NewFromFloat(redemption.PaidAmountCNY).Mul(decimal.NewFromFloat(common.QuotaPerUnit)),
			)
			if qErr != nil || paidQuota <= 0 || paidQuota >= redemption.Quota {
				return errors.New("invalid mixed redemption paid amount")
			}
			giftQuota := redemption.Quota - paidQuota
			if err := CreditPaidQuotaTx(tx, userId, paidQuota, nil); err != nil {
				return err
			}
			_, giftErr := CreditGiftQuotaTx(tx, userId, giftQuota, redemption.GiftExpireDays, "redemption", note)
			return giftErr
		default:
			return errors.New("invalid redemption fund_type")
		}
	})
	if err != nil {
		common.SysError(common.LogText("redemption failed: %s", err.Error()))
		return 0, ErrRedeemFailed
	}
	syncCreditUserQuotaCache(userId, redemption.Quota, common.LogText("redemption"))
	RecordLog(userId, LogTypeTopup, common.NewMessage("Topped up {{quota}} with a redemption code, code ID {{id}}", map[string]any{"quota": logger.FormatQuota(redemption.Quota), "id": redemption.Id}))
	return redemption.Quota, nil
}

func (redemption *Redemption) Insert() error {
	if err := redemption.NormalizeAndValidateFund(); err != nil {
		return err
	}
	var err error
	err = DB.Create(redemption).Error
	return err
}

func (redemption *Redemption) SelectUpdate() error {
	// This can update zero values
	return DB.Model(redemption).Select("redeemed_time", "status").Updates(redemption).Error
}

// Update Make sure your token's fields is completed, because this will update non-zero values
func (redemption *Redemption) Update() error {
	if err := redemption.NormalizeAndValidateFund(); err != nil {
		return err
	}
	var err error
	err = DB.Model(redemption).Select("name", "status", "quota", "redeemed_time", "expired_time", "fund_type", "paid_amount_cny", "gift_expire_days").Updates(redemption).Error
	return err
}

func (redemption *Redemption) Delete() error {
	var err error
	err = DB.Delete(redemption).Error
	return err
}

func DeleteRedemptionById(id int) (err error) {
	if id == 0 {
		return common.NewMessage("ID is empty")
	}
	redemption := Redemption{Id: id}
	err = DB.Where(redemption).First(&redemption).Error
	if err != nil {
		return err
	}
	return redemption.Delete()
}

func DeleteInvalidRedemptions() (int64, error) {
	now := common.GetTimestamp()
	result := DB.Where("status IN ? OR (status = ? AND expired_time != 0 AND expired_time < ?)", []int{common.RedemptionCodeStatusUsed, common.RedemptionCodeStatusDisabled}, common.RedemptionCodeStatusEnabled, now).Delete(&Redemption{})
	return result.RowsAffected, result.Error
}

// BatchDeleteRedemptions soft-deletes the selected codes in one statement.
func BatchDeleteRedemptions(ids []int) (int64, error) {
	if len(ids) == 0 || len(ids) > 1000 {
		return 0, errors.New("select between 1 and 1000 redemption codes")
	}
	for _, id := range ids {
		if id <= 0 {
			return 0, errors.New("redemption IDs must be positive")
		}
	}
	result := DB.Where("id IN ?", ids).Delete(&Redemption{})
	return result.RowsAffected, result.Error
}
