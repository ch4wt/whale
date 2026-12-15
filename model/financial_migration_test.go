package model

import (
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupFinancialMigrationTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(
		&User{},
		&GiftRecord{},
		&TopUp{},
		&Log{},
		&Channel{},
		&Redemption{},
		&Option{},
		&UpstreamProcurement{},
		&WalletAdjustment{},
	))

	prevDB, prevLogDB := DB, LOG_DB
	prevRedis := common.RedisEnabled
	DB, LOG_DB = db, db
	common.RedisEnabled = false
	t.Cleanup(func() {
		DB, LOG_DB = prevDB, prevLogDB
		common.RedisEnabled = prevRedis
	})
	return db
}

func TestRunFinancialLedgerMigrationFreshDBAndIdempotent(t *testing.T) {
	setupFinancialMigrationTestDB(t)

	require.NoError(t, RunFinancialLedgerMigration())
	info1 := GetFinancialLedgerAuditInfo()
	assert.Greater(t, info1.MigratedAt, int64(0))
	assert.Equal(t, int64(0), info1.AuditCutoffAt)
	assert.Equal(t, int64(0), info1.OpeningPaidQuota)
	assert.Equal(t, int64(0), info1.OpeningGiftQuota)
	assert.Equal(t, int64(0), info1.EstimatedLegacyLogCount)

	// Second run must be a no-op.
	require.NoError(t, RunFinancialLedgerMigration())
	info2 := GetFinancialLedgerAuditInfo()
	assert.Equal(t, info1, info2)
}

func TestRunFinancialLedgerMigrationUpgradedDBAndIdempotency(t *testing.T) {
	setupFinancialMigrationTestDB(t)

	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1.5}`))
	t.Cleanup(func() {
		_ = ratio_setting.UpdateGroupRatioByJSONString(`{"default":1}`)
	})

	now := time.Now().Unix()
	costRatio80 := 0.8
	costRatioZero := 0.0
	chDiscount := Channel{Name: "discount-ch", Type: 1, Status: 1, Key: "sk-1", CostRatio: &costRatio80}
	chFree := Channel{Name: "free-ch", Type: 1, Status: 1, Key: "sk-2", CostRatio: &costRatioZero}
	require.NoError(t, DB.Create(&chDiscount).Error)
	require.NoError(t, DB.Create(&chFree).Error)

	// Users before v0.2.1 (paid_quota=0, gift_quota=0).
	uAdmin := User{Username: "adm", Password: "p", Role: common.RoleAdminUser, Status: 1, AffCode: "MIG_ADM", Quota: 5000000}
	uMixed := User{Username: "alice", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "MIG_A", Quota: 6000000, UsedQuota: 1000000}
	uGiftOnly := User{Username: "bob", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "MIG_B", Quota: 1500000, UsedQuota: 500000}
	uOverdraft := User{Username: "carol", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "MIG_C", Quota: -50000, UsedQuota: 1000000}
	for _, u := range []*User{&uAdmin, &uMixed, &uGiftOnly, &uOverdraft} {
		require.NoError(t, DB.Create(u).Error)
	}

	// Alice has 1 active gift (¥5 = 2,500,000), 1 expired gift (¥2 = 1,000,000), and ¥10 topup.
	require.NoError(t, DB.Create(&GiftRecord{
		UserId: uMixed.Id, Amount: 2500000, CreatedAt: now - 3600, ExpiresAt: now + 86400, Status: "active", Note: "signup",
	}).Error)
	require.NoError(t, DB.Create(&GiftRecord{
		UserId: uMixed.Id, Amount: 1000000, CreatedAt: now - 86400*10, ExpiresAt: now - 3600, Status: "active", Note: "old",
	}).Error)
	require.NoError(t, DB.Create(&TopUp{
		UserId: uMixed.Id, Amount: 10, Money: 10.0, TradeNo: "MIG_T1", Status: common.TopUpStatusSuccess,
	}).Error)

	// Legacy redemption with empty fund_type.
	require.NoError(t, DB.Exec(
		"INSERT INTO redemptions (user_id, key, status, name, quota, created_time, fund_type, paid_amount_cny, gift_expire_days) VALUES (?, ?, ?, ?, ?, ?, '', 0, 0)",
		uAdmin.Id, "LEGACYKEY12345678901234567890123", common.RedemptionCodeStatusEnabled, "legacy-card", 5000000, now-100,
	).Error)

	// Legacy consume logs (cost_category = '').
	logs := []Log{
		{UserId: uMixed.Id, Username: uMixed.Username, ChannelId: chDiscount.Id, CreatedAt: now - 100, Type: LogTypeConsume, TokenName: "k1", ModelName: "deepseek-chat", Quota: 2000, Other: `{"group_ratio":2.0}`},
		{UserId: uMixed.Id, Username: uMixed.Username, ChannelId: chDiscount.Id, CreatedAt: now - 90, Type: LogTypeConsume, TokenName: "k1", ModelName: "deepseek-chat", Quota: 1500, Other: `{}`}, // missing group_ratio -> estimated
		{UserId: uMixed.Id, Username: uMixed.Username, ChannelId: chFree.Id, CreatedAt: now - 80, Type: LogTypeConsume, TokenName: "k1", ModelName: "deepseek-chat", Quota: 3000, Other: `{"group_ratio":1.5}`},
		{UserId: uAdmin.Id, Username: uAdmin.Username, ChannelId: chDiscount.Id, CreatedAt: now - 70, Type: LogTypeConsume, TokenName: "Model test", ModelName: "deepseek-chat", Quota: 1500, Other: `{"billing_mode":"tiered_expr","group_ratio":1.5}`},
		{UserId: uAdmin.Id, Username: uAdmin.Username, ChannelId: chDiscount.Id, CreatedAt: now - 60, Type: LogTypeConsume, TokenName: "Model test", ModelName: "deepseek-chat", Quota: 1000, Other: `{}`},
		{UserId: uMixed.Id, Username: uMixed.Username, ChannelId: chDiscount.Id, CreatedAt: now - 50, Type: LogTypeConsume, TokenName: "AutoTitle", ModelName: "deepseek-chat", Quota: 500, Other: `{}`},
		{UserId: uAdmin.Id, Username: uAdmin.Username, ChannelId: chDiscount.Id, CreatedAt: now - 40, Type: LogTypeConsume, TokenName: "adm-key", ModelName: "deepseek-chat", Quota: 2000, Other: `{"group_ratio":2.0}`},
	}
	for i := range logs {
		require.NoError(t, DB.Create(&logs[i]).Error)
	}

	require.NoError(t, RunFinancialLedgerMigration())

	// Verify ZERO change to users.quota and exact paid_quota/gift_quota split.
	var gotAdmin, gotMixed, gotGiftOnly, gotOverdraft User
	require.NoError(t, DB.First(&gotAdmin, uAdmin.Id).Error)
	assert.Equal(t, 5000000, gotAdmin.Quota)
	assert.Equal(t, 5000000, gotAdmin.PaidQuota)
	assert.Equal(t, 0, gotAdmin.GiftQuota)

	require.NoError(t, DB.First(&gotMixed, uMixed.Id).Error)
	assert.Equal(t, 6000000, gotMixed.Quota)
	assert.Equal(t, 2500000, gotMixed.GiftQuota)
	assert.Equal(t, 3500000, gotMixed.PaidQuota)

	require.NoError(t, DB.First(&gotGiftOnly, uGiftOnly.Id).Error)
	assert.Equal(t, 1500000, gotGiftOnly.Quota)
	assert.Equal(t, 1500000, gotGiftOnly.GiftQuota)
	assert.Equal(t, 0, gotGiftOnly.PaidQuota)

	require.NoError(t, DB.First(&gotOverdraft, uOverdraft.Id).Error)
	assert.Equal(t, -50000, gotOverdraft.Quota)
	assert.Equal(t, 0, gotOverdraft.GiftQuota)
	assert.Equal(t, -50000, gotOverdraft.PaidQuota)

	// Verify gift batches for Alice (1 active with remaining=2500000, 1 expired with remaining=0 & reclaimed=1000000)
	// and synthetic migration batch for Bob.
	var aliceGifts []GiftRecord
	require.NoError(t, DB.Where("user_id = ?", uMixed.Id).Order("id asc").Find(&aliceGifts).Error)
	require.Len(t, aliceGifts, 2)
	assert.Equal(t, "active", aliceGifts[0].Status)
	assert.Equal(t, 2500000, aliceGifts[0].RemainingQuota)
	assert.Equal(t, "expired", aliceGifts[1].Status)
	assert.Equal(t, 0, aliceGifts[1].RemainingQuota)
	assert.Equal(t, 1000000, aliceGifts[1].ReclaimedQuota)

	var bobGifts []GiftRecord
	require.NoError(t, DB.Where("user_id = ?", uGiftOnly.Id).Find(&bobGifts).Error)
	require.Len(t, bobGifts, 1)
	assert.Equal(t, "migration", bobGifts[0].Source)
	assert.Equal(t, 1500000, bobGifts[0].RemainingQuota)
	assert.Equal(t, "active", bobGifts[0].Status)

	// Verify legacy redemption backfill.
	var legacyRed Redemption
	require.NoError(t, DB.Where("name = ?", "legacy-card").First(&legacyRed).Error)
	assert.Equal(t, RedemptionFundTypePaid, legacyRed.FundType)
	assert.InDelta(t, 10.0, legacyRed.PaidAmountCNY, 1e-6)

	// Verify logs backfill.
	var migratedLogs []Log
	require.NoError(t, DB.Order("id asc").Find(&migratedLogs).Error)
	require.Len(t, migratedLogs, 7)

	assert.Equal(t, LogCostCategoryBusiness, migratedLogs[0].CostCategory)
	assert.Equal(t, 1000, migratedLogs[0].BaseQuota)
	assert.Equal(t, 800, migratedLogs[0].ActualCostQuota)

	assert.Equal(t, LogCostCategoryBusiness, migratedLogs[1].CostCategory)
	assert.Equal(t, 1000, migratedLogs[1].BaseQuota)
	assert.Equal(t, 800, migratedLogs[1].ActualCostQuota)
	assert.Contains(t, migratedLogs[1].Other, `"cost_estimated":true`)

	assert.Equal(t, LogCostCategoryBusiness, migratedLogs[2].CostCategory)
	assert.Equal(t, 2000, migratedLogs[2].BaseQuota)
	assert.Equal(t, 0, migratedLogs[2].ActualCostQuota) // explicit cost_ratio=0.0 preserved!

	assert.Equal(t, LogCostCategorySystemTest, migratedLogs[3].CostCategory)
	assert.Equal(t, 1000, migratedLogs[3].BaseQuota)
	assert.Equal(t, 800, migratedLogs[3].ActualCostQuota)

	assert.Equal(t, LogCostCategorySystemTest, migratedLogs[4].CostCategory)
	assert.Equal(t, 1000, migratedLogs[4].BaseQuota)

	assert.Equal(t, LogCostCategorySystemFeature, migratedLogs[5].CostCategory)
	assert.Equal(t, 500, migratedLogs[5].BaseQuota)

	assert.Equal(t, LogCostCategoryInternalAdmin, migratedLogs[6].CostCategory)
	assert.Equal(t, 1000, migratedLogs[6].BaseQuota)
	assert.Equal(t, 800, migratedLogs[6].ActualCostQuota)

	// Verify audit options.
	auditInfo := GetFinancialLedgerAuditInfo()
	assert.Greater(t, auditInfo.AuditCutoffAt, int64(0))
	assert.Equal(t, int64(3500000-50000), auditInfo.OpeningPaidQuota)
	assert.Equal(t, int64(2500000+1500000), auditInfo.OpeningGiftQuota)
	assert.Equal(t, int64(1), auditInfo.EstimatedLegacyLogCount)

	// Second run must be 100% idempotent (no extra gift rows, same options).
	require.NoError(t, RunFinancialLedgerMigration())
	var bobGiftsAfter []GiftRecord
	require.NoError(t, DB.Where("user_id = ?", uGiftOnly.Id).Find(&bobGiftsAfter).Error)
	assert.Len(t, bobGiftsAfter, 1)
	assert.Equal(t, auditInfo, GetFinancialLedgerAuditInfo())
}

func TestUpstreamProcurementCRUDAndVoid(t *testing.T) {
	setupFinancialMigrationTestDB(t)

	ch := Channel{Name: "DeepSeek Official", Type: 1, Status: 1, Key: "sk-ds"}
	require.NoError(t, DB.Create(&ch).Error)

	// Create auto-filling provider_name from channel.
	p1 := &UpstreamProcurement{
		ChannelId:       ch.Id,
		ActualPaidCNY:   450.0,
		CreditedFaceCNY: 500.0,
		InvoiceRef:      "INV-001",
		Note:            "9折充值",
		CreatedBy:       1,
	}
	require.NoError(t, CreateUpstreamProcurement(p1))
	assert.Equal(t, "DeepSeek Official", p1.ProviderName)
	assert.Equal(t, UpstreamProcurementStatusActive, p1.Status)

	// Reject invalid credited_face <= 0 or negative actual_paid.
	assert.ErrorIs(t, CreateUpstreamProcurement(&UpstreamProcurement{ProviderName: "X", ActualPaidCNY: -1, CreditedFaceCNY: 100}), ErrUpstreamProcurementInvalid)
	assert.ErrorIs(t, CreateUpstreamProcurement(&UpstreamProcurement{ProviderName: "X", ActualPaidCNY: 10, CreditedFaceCNY: 0}), ErrUpstreamProcurementInvalid)

	// Update active record.
	updated, err := UpdateUpstreamProcurement(p1.Id, &UpstreamProcurement{
		ChannelId:       ch.Id,
		ProviderName:    "DeepSeek Official",
		ActualPaidCNY:   440.0,
		CreditedFaceCNY: 500.0,
		ProcuredAt:      p1.ProcuredAt,
		InvoiceRef:      "INV-001-REV",
		Note:            "修正实付",
	})
	require.NoError(t, err)
	assert.InDelta(t, 440.0, updated.ActualPaidCNY, 1e-6)

	// Void requires non-empty reason.
	_, err = VoidUpstreamProcurement(p1.Id, 1, "   ")
	assert.ErrorIs(t, err, ErrUpstreamProcurementVoidReason)

	// Void succeeds and keeps row in DB (never hard-deleted).
	voided, err := VoidUpstreamProcurement(p1.Id, 99, "录错重复单")
	require.NoError(t, err)
	assert.Equal(t, UpstreamProcurementStatusVoided, voided.Status)
	assert.Equal(t, 99, voided.VoidedBy)
	assert.Equal(t, "录错重复单", voided.VoidReason)

	// Cannot edit or re-void a voided record.
	_, err = UpdateUpstreamProcurement(p1.Id, updated)
	assert.ErrorIs(t, err, ErrUpstreamProcurementNotActive)
	_, err = VoidUpstreamProcurement(p1.Id, 99, "again")
	assert.ErrorIs(t, err, ErrUpstreamProcurementNotActive)

	// Active totals exclude voided record.
	items, total, activePaid, activeFace, err := ListUpstreamProcurements(0, "all", 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)
	assert.Len(t, items, 1)
	assert.InDelta(t, 0.0, activePaid, 1e-6)
	assert.InDelta(t, 0.0, activeFace, 1e-6)
}

func TestRedemptionFundTypesAndDualWalletRouting(t *testing.T) {
	setupFinancialMigrationTestDB(t)

	user := User{Username: "redeem_user", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "RED_U1"}
	require.NoError(t, DB.Create(&user).Error)

	// 1. Paid redemption (¥10 = 5,000,000) -> paid_quota only.
	rPaid := &Redemption{
		UserId:      1,
		Name:        "paid-10",
		Key:         "PAIDKEY1234567890123456789012345",
		Quota:       5000000,
		CreatedTime: common.GetTimestamp(),
		FundType:    RedemptionFundTypePaid,
	}
	require.NoError(t, rPaid.Insert())
	assert.InDelta(t, 10.0, rPaid.PaidAmountCNY, 1e-6)
	q, err := Redeem(rPaid.Key, user.Id)
	require.NoError(t, err)
	assert.Equal(t, 5000000, q)

	// 2. Mixed redemption (¥10 face, ¥6 paid + ¥4 gift expiring in 14 days).
	rMixed := &Redemption{
		UserId:         1,
		Name:           "mixed-10",
		Key:            "MIXEDKEY234567890123456789012345",
		Quota:          5000000,
		CreatedTime:    common.GetTimestamp(),
		FundType:       RedemptionFundTypeMixed,
		PaidAmountCNY:  6.0,
		GiftExpireDays: 14,
	}
	require.NoError(t, rMixed.Insert())
	q, err = Redeem(rMixed.Key, user.Id)
	require.NoError(t, err)
	assert.Equal(t, 5000000, q)

	// 3. Gift redemption (¥3 = 1,500,000, never expires).
	rGift := &Redemption{
		UserId:         1,
		Name:           "gift-3",
		Key:            "GIFTKEY1234567890123456789012345",
		Quota:          1500000,
		CreatedTime:    common.GetTimestamp(),
		FundType:       RedemptionFundTypeGift,
		PaidAmountCNY:  99.0, // must be forced to 0
		GiftExpireDays: 0,
	}
	require.NoError(t, rGift.Insert())
	assert.Equal(t, 0.0, rGift.PaidAmountCNY)
	q, err = Redeem(rGift.Key, user.Id)
	require.NoError(t, err)
	assert.Equal(t, 1500000, q)

	// Invalid mixed redemption rejected.
	badMixed := &Redemption{
		UserId:        1,
		Name:          "bad-mixed",
		Key:           "BADMIXED234567890123456789012345",
		Quota:         5000000,
		FundType:      RedemptionFundTypeMixed,
		PaidAmountCNY: 10.0, // not strictly < 10.0
	}
	assert.Error(t, badMixed.Insert())

	var got User
	require.NoError(t, DB.First(&got, user.Id).Error)
	assert.Equal(t, 5000000+3000000, got.PaidQuota)
	assert.Equal(t, 2000000+1500000, got.GiftQuota)
	assert.Equal(t, got.PaidQuota+got.GiftQuota, got.Quota)

	var gifts []GiftRecord
	require.NoError(t, DB.Where("user_id = ?", user.Id).Order("id asc").Find(&gifts).Error)
	require.Len(t, gifts, 2)
	assert.Equal(t, "redemption", gifts[0].Source)
	assert.Equal(t, 2000000, gifts[0].RemainingQuota)
	assert.Greater(t, gifts[0].ExpiresAt, int64(0))
	assert.Equal(t, "redemption", gifts[1].Source)
	assert.Equal(t, 1500000, gifts[1].RemainingQuota)
	assert.Equal(t, int64(0), gifts[1].ExpiresAt)
}
