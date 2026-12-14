package main

import (
	"flag"
	"fmt"
	"log"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/joho/godotenv"
	"gorm.io/gorm"
)

const (
	migrationMarkerKey = "BillingBaseCurrency"
	migrationMarkerVal = "CNY"
)

type cnyMigrationBackup struct {
	Id          int    `gorm:"primaryKey"`
	BatchId     string `gorm:"size:64;index"`
	Rate        float64
	TargetTable string `gorm:"column:target_table;size:64;index"`
	RowId       string `gorm:"size:128;index"`
	Payload     string `gorm:"type:text"`
	CreatedAt   int64
}

func (cnyMigrationBackup) TableName() string { return "_cny_migration_backup" }

type userSnapshot struct {
	Id         int    `json:"id"`
	Username   string `json:"username"`
	Role       int    `json:"role"`
	Quota      int    `json:"quota"`
	UsedQuota  int    `json:"used_quota"`
	AffQuota   int    `json:"aff_quota"`
	AffHistory int    `json:"aff_history"`
}

func scaleQuota(old int, rate float64) int {
	if old == 0 {
		return 0
	}
	scaled := math.Round(float64(old) * rate)
	if scaled > float64(common.MaxWalletQuota) {
		return int(common.MaxWalletQuota)
	}
	if scaled < -float64(common.MaxWalletQuota) {
		return -int(common.MaxWalletQuota)
	}
	return int(scaled)
}

func main() {
	_ = godotenv.Load(".env")

	dryRun := flag.Bool("dry-run", true, "Print before/after comparison without modifying database")
	apply := flag.Bool("apply", false, "Apply the CNY base currency migration idempotently")
	rollback := flag.Bool("rollback", false, "Rollback the latest CNY base currency migration")
	rate := flag.Float64("rate", operation_setting.DefaultUSDToCNYRate, "USD -> CNY conversion rate")
	sqlitePath := flag.String("sqlite", "", "Override SQLITE_PATH for SQLite databases")
	flag.Parse()

	if *sqlitePath != "" {
		_ = os.Setenv("SQLITE_PATH", *sqlitePath)
	}
	if *rate <= 0 || math.IsNaN(*rate) || math.IsInf(*rate, 0) {
		log.Fatalf("invalid rate: %v", *rate)
	}

	model.InitDB()
	defer func() {
		if sqlDB, err := model.DB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	}()

	if *rollback {
		if err := runRollback(model.DB); err != nil {
			log.Fatalf("rollback failed: %v", err)
		}
		return
	}

	if err := printDryRun(model.DB, *rate); err != nil {
		log.Fatalf("dry-run inspection failed: %v", err)
	}

	if !*apply || (*dryRun && !*apply) {
		fmt.Println("\n[DRY-RUN] No database changes were written. Pass --apply --dry-run=false to execute.")
		return
	}

	if err := runApply(model.DB, *rate); err != nil {
		log.Fatalf("migration apply failed: %v", err)
	}
	if err := model.EnsureConfiguredDeepSeekModelMetadata(); err != nil {
		log.Printf("warning: EnsureConfiguredDeepSeekModelMetadata failed: %v", err)
	}
	fmt.Println("\n[APPLIED] Migration completed and DeepSeek model metadata ensured.")
}

func isAlreadyMigrated(db *gorm.DB) (bool, error) {
	var opt model.Option
	err := db.Where(commonKeyColumn(db)+" = ?", migrationMarkerKey).First(&opt).Error
	if err == gorm.ErrRecordNotFound {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return strings.EqualFold(strings.TrimSpace(opt.Value), migrationMarkerVal), nil
}

func commonKeyColumn(db *gorm.DB) string {
	if db.Dialector.Name() == "postgres" {
		return `"key"`
	}
	return "`key`"
}

func printDryRun(db *gorm.DB, rate float64) error {
	migrated, err := isAlreadyMigrated(db)
	if err != nil {
		return err
	}
	fmt.Printf("=== CNY Base Currency Migration Preview (rate=%.4f, already_migrated=%v) ===\n", rate, migrated)
	fmt.Printf("Anchor: ¥1.00 = %.0f quota\n\n", common.QuotaPerUnit)

	var users []userSnapshot
	if err := db.Table("users").
		Select("id, username, role, quota, used_quota, aff_quota, aff_history").
		Order("id ASC").
		Find(&users).Error; err != nil {
		return err
	}

	fmt.Printf("%-4s %-16s %-5s | %-12s %-10s %-10s | %-12s %-10s %-10s\n",
		"ID", "Username", "Role", "OldQuota", "OldUSD", "OldUsedUSD", "NewCNYQuota", "NewCNY", "NewUsedCNY")
	fmt.Println(strings.Repeat("-", 108))
	for _, u := range users {
		newQuota := scaleQuota(u.Quota, rate)
		newUsed := scaleQuota(u.UsedQuota, rate)
		fmt.Printf("%-4d %-16s %-5d | %-12d $%-9.2f $%-9.2f | %-12d ¥%-9.2f ¥%-9.2f\n",
			u.Id, u.Username, u.Role,
			u.Quota, float64(u.Quota)/common.QuotaPerUnit, float64(u.UsedQuota)/common.QuotaPerUnit,
			newQuota, float64(newQuota)/common.QuotaPerUnit, float64(newUsed)/common.QuotaPerUnit)
	}

	tables := []string{"user_gift_records", "logs", "quota_data", "tokens", "redemptions", "checkins", "tasks", "channels", "subscription_plans", "user_subscriptions"}
	fmt.Println("\nAffected quota tables:")
	for _, table := range tables {
		if !db.Migrator().HasTable(table) {
			continue
		}
		var count int64
		_ = db.Table(table).Count(&count).Error
		fmt.Printf("  - %-22s %d rows (will scale USD quota × %.4f)\n", table, count, rate)
	}
	fmt.Println("\nPreserved CNY-native tables (NOT multiplied):")
	fmt.Println("  - top_ups.money          (Epay rows already in CNY yuan)")
	fmt.Println("  - platform_stats.*       (already in CNY yuan from DeepSeek balance)")
	return nil
}

func saveBackup(tx *gorm.DB, batchId string, rate float64, tableName, rowId string, data any) error {
	raw, err := common.Marshal(data)
	if err != nil {
		return err
	}
	return tx.Create(&cnyMigrationBackup{
		BatchId:     batchId,
		Rate:        rate,
		TargetTable: tableName,
		RowId:       rowId,
		Payload:     string(raw),
		CreatedAt:   time.Now().Unix(),
	}).Error
}

func runApply(db *gorm.DB, rate float64) error {
	migrated, err := isAlreadyMigrated(db)
	if err != nil {
		return err
	}
	if migrated {
		fmt.Println("[SKIP] Database is already migrated (options.BillingBaseCurrency == CNY).")
		return nil
	}
	if err := db.AutoMigrate(&cnyMigrationBackup{}); err != nil {
		return err
	}

	batchId := fmt.Sprintf("cny-%d", time.Now().UnixNano())
	return db.Transaction(func(tx *gorm.DB) error {
		// 1. users
		var users []userSnapshot
		if err := tx.Table("users").Select("id, username, role, quota, used_quota, aff_quota, aff_history").Find(&users).Error; err != nil {
			return err
		}
		for _, u := range users {
			if err := saveBackup(tx, batchId, rate, "users", strconv.Itoa(u.Id), u); err != nil {
				return err
			}
			if err := tx.Table("users").Where("id = ?", u.Id).Updates(map[string]any{
				"quota":       scaleQuota(u.Quota, rate),
				"used_quota":  scaleQuota(u.UsedQuota, rate),
				"aff_quota":   scaleQuota(u.AffQuota, rate),
				"aff_history": scaleQuota(u.AffHistory, rate),
			}).Error; err != nil {
				return err
			}
		}

		// 2. user_gift_records
		if tx.Migrator().HasTable("user_gift_records") {
			type row struct {
				Id     int `json:"id"`
				Amount int `json:"amount"`
			}
			var rows []row
			if err := tx.Table("user_gift_records").Select("id, amount").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "user_gift_records", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("user_gift_records").Where("id = ?", r.Id).Update("amount", scaleQuota(r.Amount, rate)).Error; err != nil {
					return err
				}
			}
		}

		// 3. logs
		if tx.Migrator().HasTable("logs") {
			type row struct {
				Id    int `json:"id"`
				Quota int `json:"quota"`
			}
			var rows []row
			if err := tx.Table("logs").Select("id, quota").Where("quota <> 0").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "logs", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("logs").Where("id = ?", r.Id).Update("quota", scaleQuota(r.Quota, rate)).Error; err != nil {
					return err
				}
			}
		}

		// 4. quota_data
		if tx.Migrator().HasTable("quota_data") {
			type row struct {
				Id    int `json:"id"`
				Quota int `json:"quota"`
			}
			var rows []row
			if err := tx.Table("quota_data").Select("id, quota").Where("quota <> 0").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "quota_data", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("quota_data").Where("id = ?", r.Id).Update("quota", scaleQuota(r.Quota, rate)).Error; err != nil {
					return err
				}
			}
		}

		// 5. tokens
		if tx.Migrator().HasTable("tokens") {
			type row struct {
				Id          int `json:"id"`
				RemainQuota int `json:"remain_quota"`
				UsedQuota   int `json:"used_quota"`
			}
			var rows []row
			if err := tx.Table("tokens").Select("id, remain_quota, used_quota").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "tokens", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("tokens").Where("id = ?", r.Id).Updates(map[string]any{
					"remain_quota": scaleQuota(r.RemainQuota, rate),
					"used_quota":   scaleQuota(r.UsedQuota, rate),
				}).Error; err != nil {
					return err
				}
			}
		}

		// 6. redemptions, checkins, tasks
		for _, spec := range []struct{ table, col string }{
			{"redemptions", "quota"},
			{"checkins", "quota_awarded"},
			{"tasks", "quota"},
		} {
			if !tx.Migrator().HasTable(spec.table) {
				continue
			}
			type row struct {
				Id    int `json:"id" gorm:"column:id"`
				Value int `json:"value" gorm:"column:val"`
			}
			var rows []row
			if err := tx.Table(spec.table).Select(fmt.Sprintf("id, %s AS val", spec.col)).Where(spec.col + " <> 0").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, spec.table, strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table(spec.table).Where("id = ?", r.Id).Update(spec.col, scaleQuota(r.Value, rate)).Error; err != nil {
					return err
				}
			}
		}

		// 7. channels (used_quota & balance)
		if tx.Migrator().HasTable("channels") {
			type row struct {
				Id        int     `json:"id"`
				UsedQuota int64   `json:"used_quota"`
				Balance   float64 `json:"balance"`
			}
			var rows []row
			if err := tx.Table("channels").Select("id, used_quota, balance").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "channels", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("channels").Where("id = ?", r.Id).Updates(map[string]any{
					"used_quota": int64(scaleQuota(int(r.UsedQuota), rate)),
					"balance":    math.Round(r.Balance*rate*100) / 100,
				}).Error; err != nil {
					return err
				}
			}
		}

		// 8. subscription_plans & user_subscriptions
		if tx.Migrator().HasTable("subscription_plans") {
			type row struct {
				Id          int     `json:"id"`
				PriceAmount float64 `json:"price_amount"`
				Currency    string  `json:"currency"`
				TotalAmount int64   `json:"total_amount"`
			}
			var rows []row
			if err := tx.Table("subscription_plans").Select("id, price_amount, currency, total_amount").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "subscription_plans", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				newPrice := r.PriceAmount
				if !strings.EqualFold(r.Currency, "CNY") {
					newPrice = math.Round(r.PriceAmount*rate*100) / 100
				}
				if err := tx.Table("subscription_plans").Where("id = ?", r.Id).Updates(map[string]any{
					"price_amount": newPrice,
					"currency":     "CNY",
					"total_amount": int64(scaleQuota(int(r.TotalAmount), rate)),
				}).Error; err != nil {
					return err
				}
			}
		}
		if tx.Migrator().HasTable("user_subscriptions") {
			type row struct {
				Id          int   `json:"id"`
				AmountTotal int64 `json:"amount_total"`
				AmountUsed  int64 `json:"amount_used"`
			}
			var rows []row
			if err := tx.Table("user_subscriptions").Select("id, amount_total, amount_used").Find(&rows).Error; err != nil {
				return err
			}
			for _, r := range rows {
				if err := saveBackup(tx, batchId, rate, "user_subscriptions", strconv.Itoa(r.Id), r); err != nil {
					return err
				}
				if err := tx.Table("user_subscriptions").Where("id = ?", r.Id).Updates(map[string]any{
					"amount_total": int64(scaleQuota(int(r.AmountTotal), rate)),
					"amount_used":  int64(scaleQuota(int(r.AmountUsed), rate)),
				}).Error; err != nil {
					return err
				}
			}
		}

		// 9. options (backup & upsert CNY base flags)
		optionUpdates := map[string]string{
			migrationMarkerKey:                  migrationMarkerVal,
			"general_setting.quota_display_type": operation_setting.QuotaDisplayTypeCNY,
			"USDExchangeRate":                   strconv.FormatFloat(rate, 'f', -1, 64),
			"Price":                             "1",
		}
		// Scale integer quota options if explicitly saved in DB.
		for _, quotaOptKey := range []string{"QuotaForNewUser", "QuotaForInviter", "QuotaForInvitee", "QuotaRemindThreshold"} {
			var existing model.Option
			if err := tx.Where(commonKeyColumn(tx)+" = ?", quotaOptKey).First(&existing).Error; err == nil {
				if oldVal, parseErr := strconv.Atoi(strings.TrimSpace(existing.Value)); parseErr == nil && oldVal != 0 {
					optionUpdates[quotaOptKey] = strconv.Itoa(scaleQuota(oldVal, rate))
				}
			}
		}
		for k, v := range optionUpdates {
			var existing model.Option
			existed := tx.Where(commonKeyColumn(tx)+" = ?", k).First(&existing).Error == nil
			if err := saveBackup(tx, batchId, rate, "options", k, map[string]any{
				"existed": existed,
				"value":   existing.Value,
			}); err != nil {
				return err
			}
			if existed {
				if err := tx.Model(&model.Option{}).Where(commonKeyColumn(tx)+" = ?", k).Update("value", v).Error; err != nil {
					return err
				}
			} else {
				if err := tx.Create(&model.Option{Key: k, Value: v}).Error; err != nil {
					return err
				}
			}
		}

		fmt.Printf("\nBackup batch recorded: %s\n", batchId)
		return nil
	})
}

func runRollback(db *gorm.DB) error {
	if !db.Migrator().HasTable("_cny_migration_backup") {
		return fmt.Errorf("no _cny_migration_backup table found")
	}
	var latest cnyMigrationBackup
	if err := db.Order("id DESC").First(&latest).Error; err != nil {
		return fmt.Errorf("no migration backup batch found: %w", err)
	}
	var items []cnyMigrationBackup
	if err := db.Where("batch_id = ?", latest.BatchId).Order("id ASC").Find(&items).Error; err != nil {
		return err
	}
	if err := db.Transaction(func(tx *gorm.DB) error {
		for _, item := range items {
			switch item.TargetTable {
			case "users":
				var u userSnapshot
				if err := common.Unmarshal([]byte(item.Payload), &u); err != nil {
					return err
				}
				if err := tx.Table("users").Where("id = ?", u.Id).Updates(map[string]any{
					"quota": u.Quota, "used_quota": u.UsedQuota, "aff_quota": u.AffQuota, "aff_history": u.AffHistory,
				}).Error; err != nil {
					return err
				}
			case "user_gift_records":
				var r struct{ Id, Amount int }
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table("user_gift_records").Where("id = ?", r.Id).Update("amount", r.Amount).Error; err != nil {
					return err
				}
			case "logs", "quota_data":
				var r struct{ Id, Quota int }
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table(item.TargetTable).Where("id = ?", r.Id).Update("quota", r.Quota).Error; err != nil {
					return err
				}
			case "tokens":
				var r struct {
					Id          int `json:"id"`
					RemainQuota int `json:"remain_quota"`
					UsedQuota   int `json:"used_quota"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table("tokens").Where("id = ?", r.Id).Updates(map[string]any{
					"remain_quota": r.RemainQuota, "used_quota": r.UsedQuota,
				}).Error; err != nil {
					return err
				}
			case "redemptions", "checkins", "tasks":
				var r struct {
					Id    int `json:"id"`
					Value int `json:"value"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				col := "quota"
				if item.TargetTable == "checkins" {
					col = "quota_awarded"
				}
				if err := tx.Table(item.TargetTable).Where("id = ?", r.Id).Update(col, r.Value).Error; err != nil {
					return err
				}
			case "channels":
				var r struct {
					Id        int     `json:"id"`
					UsedQuota int64   `json:"used_quota"`
					Balance   float64 `json:"balance"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table("channels").Where("id = ?", r.Id).Updates(map[string]any{
					"used_quota": r.UsedQuota, "balance": r.Balance,
				}).Error; err != nil {
					return err
				}
			case "subscription_plans":
				var r struct {
					Id          int     `json:"id"`
					PriceAmount float64 `json:"price_amount"`
					Currency    string  `json:"currency"`
					TotalAmount int64   `json:"total_amount"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table("subscription_plans").Where("id = ?", r.Id).Updates(map[string]any{
					"price_amount": r.PriceAmount, "currency": r.Currency, "total_amount": r.TotalAmount,
				}).Error; err != nil {
					return err
				}
			case "user_subscriptions":
				var r struct {
					Id          int   `json:"id"`
					AmountTotal int64 `json:"amount_total"`
					AmountUsed  int64 `json:"amount_used"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if err := tx.Table("user_subscriptions").Where("id = ?", r.Id).Updates(map[string]any{
					"amount_total": r.AmountTotal, "amount_used": r.AmountUsed,
				}).Error; err != nil {
					return err
				}
			case "options":
				var r struct {
					Existed bool   `json:"existed"`
					Value   string `json:"value"`
				}
				if err := common.Unmarshal([]byte(item.Payload), &r); err != nil {
					return err
				}
				if r.Existed {
					if err := tx.Model(&model.Option{}).Where(commonKeyColumn(tx)+" = ?", item.RowId).Update("value", r.Value).Error; err != nil {
						return err
					}
				} else {
					if err := tx.Where(commonKeyColumn(tx)+" = ?", item.RowId).Delete(&model.Option{}).Error; err != nil {
						return err
					}
				}
			}
		}
		return tx.Where("batch_id = ?", latest.BatchId).Delete(&cnyMigrationBackup{}).Error
	}); err != nil {
		return err
	}
	fmt.Printf("[ROLLBACK] Restored batch %s successfully.\n", latest.BatchId)
	return nil
}
