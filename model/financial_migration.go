package model

import (
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/shopspring/decimal"
	"gorm.io/gorm"
)

const (
	OptionFinancialLedgerV1MigratedAt        = "FinancialLedgerV1MigratedAt"
	OptionFinancialLedgerAuditCutoffAt       = "FinancialLedgerAuditCutoffAt"
	OptionFinancialLedgerOpeningPaidQuota    = "FinancialLedgerOpeningPaidQuota"
	OptionFinancialLedgerOpeningGiftQuota    = "FinancialLedgerOpeningGiftQuota"
	OptionFinancialLedgerEstimatedLegacyLogs = "FinancialLedgerEstimatedLegacyLogs"
)

func init() {
	RegisterExtraAutoMigrateModels(&UpstreamProcurement{})
	RegisterPostMigrateHook(RunFinancialLedgerMigration)
}

type FinancialLedgerAuditInfo struct {
	MigratedAt              int64
	AuditCutoffAt           int64
	OpeningPaidQuota        int64
	OpeningGiftQuota        int64
	EstimatedLegacyLogCount int64
}

func readOptionValueFromDB(db *gorm.DB, key string) (string, bool) {
	if db == nil {
		return "", false
	}
	var opts []Option
	if err := db.Where(&Option{Key: key}).Limit(1).Find(&opts).Error; err != nil || len(opts) == 0 {
		return "", false
	}
	return strings.TrimSpace(opts[0].Value), true
}

func upsertOptionInDB(tx *gorm.DB, key string, value string) error {
	opt := Option{Key: key}
	if err := tx.Where(&Option{Key: key}).FirstOrCreate(&opt).Error; err != nil {
		return err
	}
	opt.Value = value
	if err := tx.Save(&opt).Error; err != nil {
		return err
	}
	common.OptionMapRWMutex.Lock()
	if common.OptionMap != nil {
		common.OptionMap[key] = value
	}
	common.OptionMapRWMutex.Unlock()
	return nil
}

// GetFinancialLedgerAuditInfo loads the financial ledger migration metadata
// from the options table in a single query. Missing values default cleanly to 0.
func GetFinancialLedgerAuditInfo() FinancialLedgerAuditInfo {
	var info FinancialLedgerAuditInfo
	if DB == nil || !DB.Migrator().HasTable(&Option{}) {
		return info
	}
	keys := []string{
		OptionFinancialLedgerV1MigratedAt,
		OptionFinancialLedgerAuditCutoffAt,
		OptionFinancialLedgerOpeningPaidQuota,
		OptionFinancialLedgerOpeningGiftQuota,
		OptionFinancialLedgerEstimatedLegacyLogs,
	}
	keyCol := commonKeyCol
	if keyCol == "" {
		if common.UsingMainDatabase(common.DatabaseTypePostgreSQL) {
			keyCol = `"key"`
		} else {
			keyCol = "`key`"
		}
	}
	var opts []Option
	if err := DB.Where(keyCol+" IN ?", keys).Find(&opts).Error; err != nil {
		return info
	}
	for _, opt := range opts {
		n, err := strconv.ParseInt(strings.TrimSpace(opt.Value), 10, 64)
		if err != nil {
			continue
		}
		switch opt.Key {
		case OptionFinancialLedgerV1MigratedAt:
			info.MigratedAt = n
		case OptionFinancialLedgerAuditCutoffAt:
			info.AuditCutoffAt = n
		case OptionFinancialLedgerOpeningPaidQuota:
			info.OpeningPaidQuota = n
		case OptionFinancialLedgerOpeningGiftQuota:
			info.OpeningGiftQuota = n
		case OptionFinancialLedgerEstimatedLegacyLogs:
			info.EstimatedLegacyLogCount = n
		}
	}
	return info
}

// RunFinancialLedgerMigration performs the one-time idempotent v0.2.1 financial
// ledger migration: backfills users' paid_quota/gift_quota (without ever modifying
// users.quota), normalizes user_gift_records batches, backfills historical consume
// logs (cost_category, base_quota, actual_cost_quota, wallet split), backfills
// legacy redemptions, and records audit cutoff & opening balances in options.
func RunFinancialLedgerMigration() error {
	if DB == nil {
		return nil
	}
	// Guard: 100% idempotent across restarts.
	if val, ok := readOptionValueFromDB(DB, OptionFinancialLedgerV1MigratedAt); ok && val != "" {
		return nil
	}

	logDB := LOG_DB
	if logDB == nil {
		logDB = DB
	}

	now := common.GetTimestamp()

	var userCount int64
	if err := DB.Unscoped().Model(&User{}).Count(&userCount).Error; err != nil {
		return err
	}
	var logCount int64
	if logDB != nil && logDB.Migrator().HasTable(&Log{}) {
		if err := logDB.Model(&Log{}).Where("type = ?", LogTypeConsume).Count(&logCount).Error; err != nil {
			return err
		}
	}

	// Fresh database: record cutoff = 0 and opening balances = 0.
	if userCount == 0 && logCount == 0 {
		return DB.Transaction(func(tx *gorm.DB) error {
			if err := upsertOptionInDB(tx, OptionFinancialLedgerAuditCutoffAt, "0"); err != nil {
				return err
			}
			if err := upsertOptionInDB(tx, OptionFinancialLedgerOpeningPaidQuota, "0"); err != nil {
				return err
			}
			if err := upsertOptionInDB(tx, OptionFinancialLedgerOpeningGiftQuota, "0"); err != nil {
				return err
			}
			if err := upsertOptionInDB(tx, OptionFinancialLedgerEstimatedLegacyLogs, "0"); err != nil {
				return err
			}
			return upsertOptionInDB(tx, OptionFinancialLedgerV1MigratedAt, strconv.FormatInt(now, 10))
		})
	}

	// 1. Load all users (including soft-deleted for role lookup) and active users for backfill.
	var allUsers []User
	if err := DB.Unscoped().
		Select("id, role, quota, paid_quota, gift_quota, used_quota, deleted_at").
		Order("id asc").
		Find(&allUsers).Error; err != nil {
		return err
	}

	userRoleMap := make(map[int]int, len(allUsers))
	for _, u := range allUsers {
		userRoleMap[u.Id] = u.Role
	}

	// Load successful top-ups per user.
	topupMoneyByUser := make(map[int]float64)
	if DB.Migrator().HasTable(&TopUp{}) {
		var topupSums []struct {
			UserId int     `gorm:"column:user_id"`
			Money  float64 `gorm:"column:money"`
		}
		if err := DB.Table("top_ups").
			Select("user_id, COALESCE(SUM(money), 0) AS money").
			Where("status = ?", common.TopUpStatusSuccess).
			Group("user_id").
			Scan(&topupSums).Error; err != nil {
			return err
		}
		for _, row := range topupSums {
			topupMoneyByUser[row.UserId] = row.Money
		}
	}

	// Track per-user migrated used-gift quota (for optional legacy business log split)
	// and normal-user opening balances.
	var openingPaidQuota int64
	var openingGiftQuota int64
	userTopupQuotaMap := make(map[int]int, len(allUsers))

	err := DB.Transaction(func(tx *gorm.DB) error {
		hasGiftTable := tx.Migrator().HasTable(&GiftRecord{})
		for _, u := range allUsers {
			if u.Role >= common.RoleAdminUser {
				// Admin/root: paid_quota = quota, gift_quota = 0 (ZERO change to users.quota).
				if err := tx.Unscoped().Model(&User{}).Where("id = ?", u.Id).Updates(map[string]any{
					"paid_quota": u.Quota,
					"gift_quota": 0,
				}).Error; err != nil {
					return err
				}
				continue
			}

			var gifts []GiftRecord
			if hasGiftTable {
				if err := tx.Where("user_id = ?", u.Id).Order("id asc").Find(&gifts).Error; err != nil {
					return err
				}
			}

			var activeGifts []GiftRecord
			var expiredGifts []GiftRecord
			var revokedGifts []GiftRecord
			activeGiftSum := 0
			for _, g := range gifts {
				if g.Status == "revoked" {
					revokedGifts = append(revokedGifts, g)
					continue
				}
				if g.Status == "expired" || (g.ExpiresAt > 0 && g.ExpiresAt <= now) {
					expiredGifts = append(expiredGifts, g)
					continue
				}
				if g.Amount > 0 {
					activeGifts = append(activeGifts, g)
					activeGiftSum += g.Amount
				}
			}

			topupQuota := 0
			if money := topupMoneyByUser[u.Id]; money > 0 {
				q, qErr := common.WalletQuotaFromDecimalStrict(
					decimal.NewFromFloat(money).Mul(decimal.NewFromFloat(common.QuotaPerUnit)),
				)
				if qErr == nil && q > 0 {
					topupQuota = q
				}
			}
			userTopupQuotaMap[u.Id] = topupQuota

			var giftQuota int
			switch {
			case activeGiftSum > 0:
				giftQuota = min(max(u.Quota, 0), activeGiftSum)
			case u.Quota > 0 && topupQuota == 0:
				giftQuota = min(u.Quota, max(0, u.Quota+u.UsedQuota-topupQuota))
			default:
				giftQuota = 0
			}
			paidQuota := u.Quota - giftQuota

			// ZERO change to users.quota; only set paid_quota and gift_quota.
			if err := tx.Unscoped().Model(&User{}).Where("id = ?", u.Id).Updates(map[string]any{
				"paid_quota": paidQuota,
				"gift_quota": giftQuota,
			}).Error; err != nil {
				return err
			}

			if !u.DeletedAt.Valid {
				openingPaidQuota += int64(paidQuota)
				openingGiftQuota += int64(giftQuota)
			}

			if !hasGiftTable {
				continue
			}

			// Normalize revoked rows: remaining_quota = 0, revoked_quota = max(0, amount - used - reclaimed).
			for _, g := range revokedGifts {
				revoked := max(0, g.Amount-g.UsedQuota-g.ReclaimedQuota)
				source := g.Source
				if source == "" {
					source = "migration"
				}
				if err := tx.Model(&GiftRecord{}).Where("id = ?", g.Id).Updates(map[string]any{
					"status":          "revoked",
					"remaining_quota": 0,
					"revoked_quota":   revoked,
					"source":          source,
					"updated_at":      now,
				}).Error; err != nil {
					return err
				}
			}

			// Mark expired rows: remaining_quota = 0, reclaimed_quota = max(0, amount - used - revoked).
			for _, g := range expiredGifts {
				reclaimed := max(0, g.Amount-g.UsedQuota-g.RevokedQuota)
				source := g.Source
				if source == "" {
					source = "migration"
				}
				if err := tx.Model(&GiftRecord{}).Where("id = ?", g.Id).Updates(map[string]any{
					"status":          "expired",
					"remaining_quota": 0,
					"reclaimed_quota": reclaimed,
					"source":          source,
					"updated_at":      now,
				}).Error; err != nil {
					return err
				}
			}

			// Distribute giftQuota across active rows (reverse FEFO order so later-expiring
			// batches retain remaining balance while earlier-expiring ones were spent first).
			slices.SortFunc(activeGifts, func(a, b GiftRecord) int {
				// Non-expiring (expires_at == 0) last to expire -> allocate remaining first.
				aNever := a.ExpiresAt == 0
				bNever := b.ExpiresAt == 0
				if aNever != bNever {
					if aNever {
						return -1
					}
					return 1
				}
				if a.ExpiresAt != b.ExpiresAt {
					if a.ExpiresAt > b.ExpiresAt {
						return -1
					}
					return 1
				}
				if a.Id > b.Id {
					return -1
				}
				if a.Id < b.Id {
					return 1
				}
				return 0
			})

			remToAssign := giftQuota
			for _, g := range activeGifts {
				alloc := min(remToAssign, g.Amount)
				remToAssign -= alloc
				used := g.Amount - alloc
				status := "active"
				if alloc == 0 {
					status = "exhausted"
				}
				source := g.Source
				if source == "" {
					source = "migration"
				}
				if err := tx.Model(&GiftRecord{}).Where("id = ?", g.Id).Updates(map[string]any{
					"status":          status,
					"remaining_quota": alloc,
					"used_quota":      used,
					"reclaimed_quota": 0,
					"revoked_quota":   0,
					"source":          source,
					"updated_at":      now,
				}).Error; err != nil {
					return err
				}
			}

			// If giftQuota exceeds the sum of active gift records, synthesize one migration batch.
			if remToAssign > 0 {
				synthetic := GiftRecord{
					UserId:         u.Id,
					Amount:         remToAssign,
					RemainingQuota: remToAssign,
					UsedQuota:      0,
					ReclaimedQuota: 0,
					RevokedQuota:   0,
					Source:         "migration",
					Note:           "Historical gift balance migration",
					CreatedAt:      now,
					ExpiresAt:      0,
					Status:         "active",
					UpdatedAt:      now,
				}
				if err := tx.Create(&synthetic).Error; err != nil {
					return err
				}
			}
		}

		// 2. Backfill legacy redemptions with empty fund_type -> paid.
		if tx.Migrator().HasTable(&Redemption{}) {
			var legacyRedemptions []Redemption
			if err := tx.Unscoped().Where("fund_type = '' OR fund_type IS NULL").Find(&legacyRedemptions).Error; err != nil {
				return err
			}
			for _, r := range legacyRedemptions {
				paidCNY := 0.0
				if common.QuotaPerUnit > 0 {
					paidCNY = math.Round(float64(r.Quota)/common.QuotaPerUnit*1e4) / 1e4
				}
				if err := tx.Unscoped().Model(&Redemption{}).Where("id = ?", r.Id).Updates(map[string]any{
					"fund_type":       RedemptionFundTypePaid,
					"paid_amount_cny": paidCNY,
				}).Error; err != nil {
					return err
				}
			}
		}

		return nil
	})
	if err != nil {
		return err
	}

	// 3. Backfill historical consume logs in batches of 500 (SQLite/MySQL/PostgreSQL).
	var estimatedCount int64
	if logDB != nil && !common.UsingLogDatabase(common.DatabaseTypeClickHouse) && logDB.Migrator().HasTable(&Log{}) {
		channelCostRatio := make(map[int]float64)
		var channels []Channel
		if err := DB.Select("id, cost_ratio").Find(&channels).Error; err == nil {
			for i := range channels {
				channelCostRatio[channels[i].Id] = channels[i].GetCostRatio()
			}
		}

		defaultGroupRatio := ratio_setting.GetGroupRatio("default")
		if defaultGroupRatio <= 0 {
			defaultGroupRatio = 1.0
		}

		const batchSize = 500
		lastId := 0
		for {
			var batch []Log
			if err := logDB.Where("id > ? AND type = ? AND (cost_category = '' OR cost_category IS NULL)", lastId, LogTypeConsume).
				Order("id asc").
				Limit(batchSize).
				Find(&batch).Error; err != nil {
				return err
			}
			if len(batch) == 0 {
				break
			}
			err := logDB.Transaction(func(tx *gorm.DB) error {
				for _, l := range batch {
					if l.Id > lastId {
						lastId = l.Id
					}
					otherMap := make(map[string]any)
					trimmedOther := strings.TrimSpace(l.Other)
					if trimmedOther != "" && strings.HasPrefix(trimmedOther, "{") {
						_ = common.UnmarshalJsonStr(trimmedOther, &otherMap)
					}

					isSystemCost, _ := otherMap["is_system_cost"].(bool)
					billingMode, _ := otherMap["billing_mode"].(string)
					billingSource, _ := otherMap["billing_source"].(string)
					_, hasSubId := otherMap["subscription_id"]
					isSubscription := billingSource == "subscription" || hasSubId

					var category string
					switch {
					case l.TokenName == "Model test":
						category = LogCostCategorySystemTest
					case l.TokenName == "AutoTitle" || l.UserId <= 0 || isSystemCost:
						category = LogCostCategorySystemFeature
					case userRoleMap[l.UserId] >= common.RoleAdminUser:
						category = LogCostCategoryInternalAdmin
					default:
						category = LogCostCategoryBusiness
					}

					otherGroupRatio := 0.0
					if rawGR, ok := otherMap["group_ratio"]; ok {
						if gr, ok := rawGR.(float64); ok && !math.IsNaN(gr) && !math.IsInf(gr, 0) && gr > 0 {
							otherGroupRatio = gr
						}
					}

					baseQuota := l.BaseQuota
					otherModified := false
					if baseQuota == 0 && l.Quota > 0 {
						switch category {
						case LogCostCategorySystemTest:
							if billingMode == "tiered_expr" && otherGroupRatio > 0 {
								baseQuota = common.QuotaRound(float64(l.Quota) / otherGroupRatio)
							} else {
								baseQuota = l.Quota
							}
						case LogCostCategorySystemFeature:
							baseQuota = l.Quota
						default:
							if otherGroupRatio > 0 {
								baseQuota = common.QuotaRound(float64(l.Quota) / otherGroupRatio)
							} else {
								baseQuota = common.QuotaRound(float64(l.Quota) / defaultGroupRatio)
								estimatedCount++
								otherMap["cost_estimated"] = true
								otherModified = true
							}
						}
					}

					costRatio := 1.0
					if r, ok := channelCostRatio[l.ChannelId]; ok {
						costRatio = r
					}
					actualCostQuota := ComputeActualCostQuota(baseQuota, costRatio)

					paidUsed := l.PaidQuotaUsed
					giftUsed := l.GiftQuotaUsed
					if category == LogCostCategoryBusiness && !isSubscription && l.Quota > 0 && paidUsed == 0 && giftUsed == 0 {
						if userTopupQuotaMap[l.UserId] == 0 {
							giftUsed = l.Quota
						} else {
							paidUsed = l.Quota
						}
					}

					updates := map[string]any{
						"cost_category":     category,
						"base_quota":        baseQuota,
						"actual_cost_quota": actualCostQuota,
						"paid_quota_used":   paidUsed,
						"gift_quota_used":   giftUsed,
					}
					if otherModified {
						if encoded, mErr := common.Marshal(otherMap); mErr == nil {
							updates["other"] = string(encoded)
						}
					}
					if err := tx.Model(&Log{}).Where("id = ?", l.Id).Updates(updates).Error; err != nil {
						return err
					}
				}
				return nil
			})
			if err != nil {
				return err
			}
			if len(batch) < batchSize {
				break
			}
		}
	}

	// 4. Record cutoff, opening balances, estimated log count, and migration guard atomically.
	return DB.Transaction(func(tx *gorm.DB) error {
		if err := upsertOptionInDB(tx, OptionFinancialLedgerAuditCutoffAt, strconv.FormatInt(now, 10)); err != nil {
			return err
		}
		if err := upsertOptionInDB(tx, OptionFinancialLedgerOpeningPaidQuota, strconv.FormatInt(openingPaidQuota, 10)); err != nil {
			return err
		}
		if err := upsertOptionInDB(tx, OptionFinancialLedgerOpeningGiftQuota, strconv.FormatInt(openingGiftQuota, 10)); err != nil {
			return err
		}
		if err := upsertOptionInDB(tx, OptionFinancialLedgerEstimatedLegacyLogs, strconv.FormatInt(estimatedCount, 10)); err != nil {
			return err
		}
		return upsertOptionInDB(tx, OptionFinancialLedgerV1MigratedAt, strconv.FormatInt(now, 10))
	})
}
