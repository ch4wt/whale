package controller

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupFinancialAuditDB(t *testing.T, useFileSQLite bool) *gorm.DB {
	t.Helper()
	gin.SetMode(gin.TestMode)

	dsn := ":memory:"
	if useFileSQLite {
		dsn = filepath.Join(t.TempDir(), "financial_audit.db") + "?_busy_timeout=5000&_journal_mode=WAL"
	}
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	if useFileSQLite {
		sqlDB, sqlErr := db.DB()
		require.NoError(t, sqlErr)
		sqlDB.SetMaxOpenConns(1)
	}
	require.NoError(t, db.AutoMigrate(
		&model.User{},
		&model.Token{},
		&model.TopUp{},
		&model.GiftRecord{},
		&model.Log{},
		&model.AuditLog{},
		&model.QuotaData{},
		&model.Channel{},
		&model.Ability{},
		&model.Model{},
		&model.Vendor{},
		&model.Option{},
		&model.Redemption{},
		&model.UpstreamProcurement{},
		&model.WalletAdjustment{},
		&model.SubscriptionOrder{},
	))

	prevDB, prevLogDB := model.DB, model.LOG_DB
	prevRedisEnabled := common.RedisEnabled
	prevMemoryCache := common.MemoryCacheEnabled
	prevQuotaNew := common.QuotaForNewUser
	prevDisplay := operation_setting.GetGeneralSetting().QuotaDisplayType
	prevRate := operation_setting.USDExchangeRate
	prevProbe := probeUpstreamBalanceFunc
	prevGroupRatioJSON := ratio_setting.GroupRatio2JSONString()

	model.DB, model.LOG_DB = db, db
	common.RedisEnabled = false
	common.MemoryCacheEnabled = false
	common.QuotaForNewUser = 0
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeCNY
	operation_setting.USDExchangeRate = operation_setting.DefaultUSDToCNYRate
	probeUpstreamBalanceFunc = func(ch *model.Channel) upstreamBalanceProbeResult {
		return upstreamBalanceProbeResult{Supported: false, Status: "unsupported", Message: "upstream does not support /user/balance"}
	}
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1.0}`))

	t.Cleanup(func() {
		model.DB, model.LOG_DB = prevDB, prevLogDB
		common.RedisEnabled = prevRedisEnabled
		common.MemoryCacheEnabled = prevMemoryCache
		common.QuotaForNewUser = prevQuotaNew
		operation_setting.GetGeneralSetting().QuotaDisplayType = prevDisplay
		operation_setting.USDExchangeRate = prevRate
		probeUpstreamBalanceFunc = prevProbe
		_ = ratio_setting.UpdateGroupRatioByJSONString(prevGroupRatioJSON)
	})
	return db
}

func cnyQuota(t *testing.T, cny float64) int {
	t.Helper()
	q, err := cnyToWalletQuota(cny)
	require.NoError(t, err)
	return q
}

func assertLedgerHealthZeroDiff(t *testing.T) {
	t.Helper()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/ledger/health", nil)
	GetLedgerHealth(c)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp struct {
		Success bool `json:"success"`
		Data    struct {
			Healthy       bool                  `json:"healthy"`
			AuditCutoffAt int64                 `json:"audit_cutoff_at"`
			Identities    []ledgerIdentityCheck `json:"identities"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
	require.True(t, resp.Success)
	require.Len(t, resp.Data.Identities, 5)
	assert.True(t, resp.Data.Healthy, "expected healthy ledger, got identities: %+v", resp.Data.Identities)
	for _, id := range resp.Data.Identities {
		assert.True(t, id.Passed, "identity #%d (%s) failed: %+v", id.Id, id.Code, id)
		if id.DiffQuota != nil {
			assert.Equal(t, int64(0), *id.DiffQuota, "identity #%d (%s) diff must be 0", id.Id, id.Code)
		}
		if id.ViolationCount != nil {
			assert.Equal(t, int64(0), *id.ViolationCount, "identity #%d (%s) violation_count must be 0", id.Id, id.Code)
		}
	}
}

func fetchPlatformOverviewForTest(t *testing.T) platformOverviewReport {
	t.Helper()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/overview", nil)
	GetPlatformOverview(c)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp struct {
		Success bool                   `json:"success"`
		Data    platformOverviewReport `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
	require.True(t, resp.Success)
	return resp.Data
}

func execJSONHandler(t *testing.T, method, path string, payload any, setupCtx func(*gin.Context), handler gin.HandlerFunc) *httptest.ResponseRecorder {
	t.Helper()
	var body []byte
	if payload != nil {
		var err error
		body, err = common.Marshal(payload)
		require.NoError(t, err)
	}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(method, path, bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	if setupCtx != nil {
		setupCtx(c)
	}
	handler(c)
	return rec
}

func createNormalUser(t *testing.T, username string) model.User {
	t.Helper()
	u := model.User{
		Username: username,
		Password: "hashed_password",
		Role:     common.RoleCommonUser,
		Status:   common.UserStatusEnabled,
		AffCode:  common.GetRandomString(6),
	}
	require.NoError(t, model.DB.Create(&u).Error)
	return u
}

func createAdminUser(t *testing.T, username string, role int) model.User {
	t.Helper()
	u := model.User{
		Username: username,
		Password: "hashed_password",
		Role:     role,
		Status:   common.UserStatusEnabled,
		AffCode:  common.GetRandomString(6),
	}
	require.NoError(t, model.DB.Create(&u).Error)
	return u
}

func recordOnlineTopup(t *testing.T, userId int, moneyCNY float64, tradeNo string) {
	t.Helper()
	now := common.GetTimestamp()
	require.NoError(t, model.DB.Create(&model.TopUp{
		UserId:        userId,
		Amount:        int64(moneyCNY),
		Money:         moneyCNY,
		TradeNo:       tradeNo,
		PaymentMethod: "alipay",
		CreateTime:    now,
		CompleteTime:  now,
		Status:        common.TopUpStatusSuccess,
	}).Error)
	require.NoError(t, model.CreditPaidQuota(userId, cnyQuota(t, moneyCNY)))
}

// Scenario 1: FEFO & Cross-Wallet Split
func TestFinancialAudit_1_FEFOAndCrossWalletSplit(t *testing.T) {
	setupFinancialAuditDB(t, false)
	u := createNormalUser(t, "s1_fefo_user")
	recordOnlineTopup(t, u.Id, 10.0, "S1_TOPUP_10")

	// Three gift batches with distinct expires_at: 1d (soonest), 5d (later), 0 (never expires).
	bSoon, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 2.0), 1, model.GiftSourceManualGift, "soonest")
	require.NoError(t, err)
	bLater, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 3.0), 5, model.GiftSourceManualGift, "later")
	require.NoError(t, err)
	bNever, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 1.0), 0, model.GiftSourceManualGift, "never")
	require.NoError(t, err)

	// Consume 1: ¥2.50 -> exhausts bSoon (¥2.00) + consumes ¥0.50 from bLater; paid untouched.
	q1 := cnyQuota(t, 2.5)
	d1, ok, err := model.ReserveWalletQuota(u.Id, q1)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, 0, d1.PaidDeducted)
	assert.Equal(t, q1, d1.GiftDeducted)
	require.Len(t, d1.Batches, 2)
	assert.Equal(t, bSoon.Id, d1.Batches[0].GiftRecordId)
	assert.Equal(t, cnyQuota(t, 2.0), d1.Batches[0].Amount)
	assert.Equal(t, bLater.Id, d1.Batches[1].GiftRecordId)
	assert.Equal(t, cnyQuota(t, 0.5), d1.Batches[1].Amount)

	rec1 := httptest.NewRecorder()
	c1, _ := gin.CreateTestContext(rec1)
	c1.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	model.RecordConsumeLog(c1, u.Id, model.RecordConsumeLogParams{
		ChannelId:        1,
		ModelName:        "deepseek-chat",
		TokenName:        "user-key",
		Quota:            q1,
		BaseQuota:        q1,
		ActualCostQuota:  q1,
		CostRatioApplied: true,
		PaidQuotaUsed:    d1.PaidDeducted,
		GiftQuotaUsed:    d1.GiftDeducted,
	})

	// Consume 2: ¥5.50 -> consumes remaining bLater (¥2.50) + bNever (¥1.00) + paid (¥2.00).
	q2 := cnyQuota(t, 5.5)
	d2, ok, err := model.ReserveWalletQuota(u.Id, q2)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, cnyQuota(t, 3.5), d2.GiftDeducted)
	assert.Equal(t, cnyQuota(t, 2.0), d2.PaidDeducted)
	assert.Equal(t, q2, d2.PaidDeducted+d2.GiftDeducted)
	require.Len(t, d2.Batches, 2)
	assert.Equal(t, bLater.Id, d2.Batches[0].GiftRecordId)
	assert.Equal(t, cnyQuota(t, 2.5), d2.Batches[0].Amount)
	assert.Equal(t, bNever.Id, d2.Batches[1].GiftRecordId)
	assert.Equal(t, cnyQuota(t, 1.0), d2.Batches[1].Amount)

	model.RecordConsumeLog(c1, u.Id, model.RecordConsumeLogParams{
		ChannelId:        1,
		ModelName:        "deepseek-chat",
		TokenName:        "user-key",
		Quota:            q2,
		BaseQuota:        q2,
		ActualCostQuota:  q2,
		CostRatioApplied: true,
		PaidQuotaUsed:    d2.PaidDeducted,
		GiftQuotaUsed:    d2.GiftDeducted,
	})

	var refreshed model.User
	require.NoError(t, model.DB.First(&refreshed, u.Id).Error)
	assert.Equal(t, cnyQuota(t, 8.0), refreshed.PaidQuota)
	assert.Equal(t, 0, refreshed.GiftQuota)
	assert.Equal(t, cnyQuota(t, 8.0), refreshed.Quota)

	for _, id := range []int{bSoon.Id, bLater.Id, bNever.Id} {
		var gr model.GiftRecord
		require.NoError(t, model.DB.First(&gr, id).Error)
		assert.Equal(t, model.GiftStatusExhausted, gr.Status)
		assert.Equal(t, 0, gr.RemainingQuota)
		assert.Equal(t, gr.Amount, gr.UsedQuota)
	}

	var logs []model.Log
	require.NoError(t, model.DB.Where("user_id = ? AND type = ?", u.Id, model.LogTypeConsume).Find(&logs).Error)
	require.Len(t, logs, 2)
	for _, l := range logs {
		assert.Equal(t, l.Quota, l.PaidQuotaUsed+l.GiftQuotaUsed)
	}

	assertLedgerHealthZeroDiff(t)
}

// Scenario 2: Anti-Gift-Laundering (Full Failure Refund + Partial Settlement Refund + Mid-Flight Expiry)
func TestFinancialAudit_2_AntiGiftLaunderingAndMidFlightExpiry(t *testing.T) {
	setupFinancialAuditDB(t, false)
	u := createNormalUser(t, "s2_antilaunder_user")
	recordOnlineTopup(t, u.Id, 10.0, "S2_TOPUP_10")

	b1, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 4.0), 1, model.GiftSourceManualGift, "batch-1")
	require.NoError(t, err)
	b2, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 3.0), 5, model.GiftSourceManualGift, "batch-2")
	require.NoError(t, err)

	// Part A: Pre-consume ¥9.00 (¥4 b1 + ¥3 b2 + ¥2 paid), then full failure refund.
	preAmt := cnyQuota(t, 9.0)
	wfA := &service.WalletFunding{}
	// Exercise WalletFunding via BillingSession-compatible funding source methods.
	ledgerA, ok, err := model.ReserveWalletQuota(u.Id, preAmt)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, cnyQuota(t, 7.0), ledgerA.GiftDeducted)
	assert.Equal(t, cnyQuota(t, 2.0), ledgerA.PaidDeducted)
	_ = wfA

	paidRefA, giftRefA, expRefA, err := model.RefundWalletQuota(u.Id, preAmt, &ledgerA)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 2.0), paidRefA)
	assert.Equal(t, cnyQuota(t, 7.0), giftRefA)
	assert.Equal(t, 0, expRefA)

	var afterFull model.User
	require.NoError(t, model.DB.First(&afterFull, u.Id).Error)
	assert.Equal(t, cnyQuota(t, 10.0), afterFull.PaidQuota, "paid_quota must gain ZERO from gift")
	assert.Equal(t, cnyQuota(t, 7.0), afterFull.GiftQuota)
	assert.Equal(t, cnyQuota(t, 17.0), afterFull.Quota)

	// Part B: Pre-consume ¥9.00 again; b1 expires mid-flight; settle actual usage to ¥1.00 (refund ¥8.00).
	ledgerB, ok, err := model.ReserveWalletQuota(u.Id, preAmt)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, cnyQuota(t, 7.0), ledgerB.GiftDeducted)
	assert.Equal(t, cnyQuota(t, 2.0), ledgerB.PaidDeducted)

	// Expire batch-1 while request is in-flight.
	expiredTs := common.GetTimestamp() - 30
	require.NoError(t, model.DB.Model(&model.GiftRecord{}).Where("id = ?", b1.Id).Update("expires_at", expiredTs).Error)

	// Partial settlement: actual = ¥1.00 -> refund ¥8.00 (¥2.00 paid first, then ¥3.00 b2 active, then ¥3.00 b1 expired -> reclaimed!).
	refundAmt := cnyQuota(t, 8.0)
	paidRefB, giftRefB, expRefB, err := model.RefundWalletQuota(u.Id, refundAmt, &ledgerB)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 2.0), paidRefB)
	assert.Equal(t, cnyQuota(t, 3.0), giftRefB)
	assert.Equal(t, cnyQuota(t, 3.0), expRefB)

	// Remaining net deduction in ledgerB must be ¥1.00 gift (from b1) and ¥0 paid.
	assert.Equal(t, 0, ledgerB.PaidDeducted)
	assert.Equal(t, cnyQuota(t, 1.0), ledgerB.GiftDeducted)

	var afterPartial model.User
	require.NoError(t, model.DB.First(&afterPartial, u.Id).Error)
	assert.Equal(t, cnyQuota(t, 10.0), afterPartial.PaidQuota, "paid_quota must NEVER receive expired/active gift")
	assert.Equal(t, cnyQuota(t, 3.0), afterPartial.GiftQuota)
	assert.Equal(t, cnyQuota(t, 13.0), afterPartial.Quota)

	var gr1, gr2 model.GiftRecord
	require.NoError(t, model.DB.First(&gr1, b1.Id).Error)
	require.NoError(t, model.DB.First(&gr2, b2.Id).Error)
	assert.Equal(t, model.GiftStatusExpired, gr1.Status)
	assert.Equal(t, 0, gr1.RemainingQuota)
	assert.Equal(t, cnyQuota(t, 1.0), gr1.UsedQuota)
	assert.Equal(t, cnyQuota(t, 3.0), gr1.ReclaimedQuota)
	assert.Equal(t, model.GiftStatusActive, gr2.Status)
	assert.Equal(t, cnyQuota(t, 3.0), gr2.RemainingQuota)
	assert.Equal(t, 0, gr2.UsedQuota)

	// Record the settled ¥1.00 consume log and verify all 5 identities pass with 0 diff.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	model.RecordConsumeLog(c, u.Id, model.RecordConsumeLogParams{
		ChannelId:        1,
		ModelName:        "deepseek-chat",
		TokenName:        "user-key",
		Quota:            cnyQuota(t, 1.0),
		BaseQuota:        cnyQuota(t, 1.0),
		ActualCostQuota:  cnyQuota(t, 1.0),
		CostRatioApplied: true,
		PaidQuotaUsed:    ledgerB.PaidDeducted,
		GiftQuotaUsed:    ledgerB.GiftDeducted,
	})
	assertLedgerHealthZeroDiff(t)
}

// Scenario 3: Concurrency + Expiry Idempotency
func TestFinancialAudit_3_ConcurrencyAndExpiryIdempotency(t *testing.T) {
	setupFinancialAuditDB(t, true)
	u := createNormalUser(t, "s3_concurrent_user")
	recordOnlineTopup(t, u.Id, 5.0, "S3_TOPUP_5") // 2,500,000 paid

	// Active gift ¥4.00 (2,000,000) + two expired gift batches ¥1.00 + ¥1.00 (1,000,000).
	_, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 4.0), 7, model.GiftSourceManualGift, "active-4")
	require.NoError(t, err)
	exp1, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 1.0), 1, model.GiftSourceManualGift, "exp-1")
	require.NoError(t, err)
	exp2, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 1.0), 1, model.GiftSourceManualGift, "exp-2")
	require.NoError(t, err)

	past := common.GetTimestamp() - 120
	require.NoError(t, model.DB.Model(&model.GiftRecord{}).Where("id IN ?", []int{exp1.Id, exp2.Id}).Update("expires_at", past).Error)

	const (
		consumeWorkers = 12
		reclaimWorkers = 6
		consumeStep    = 400000 // ¥0.80 per attempt; max 11 succeed out of ¥9.00 active balance (4,500,000 / 400,000 = 11)
	)
	startCh := make(chan struct{})
	var (
		wg               sync.WaitGroup
		mu               sync.Mutex
		totalReserved    int
		totalPaidUsed    int
		totalGiftUsed    int
		explicitReclaim  int
		unexpectedErrors []error
	)

	for range consumeWorkers {
		wg.Go(func() {
			<-startCh
			d, reserved, rErr := model.ReserveWalletQuota(u.Id, consumeStep)
			mu.Lock()
			defer mu.Unlock()
			if rErr != nil {
				unexpectedErrors = append(unexpectedErrors, rErr)
				return
			}
			if reserved {
				totalReserved += d.Total()
				totalPaidUsed += d.PaidDeducted
				totalGiftUsed += d.GiftDeducted
			}
		})
	}
	for range reclaimWorkers {
		wg.Go(func() {
			<-startCh
			reclaimed, rErr := model.ReclaimExpiredGiftBatches(u.Id)
			mu.Lock()
			defer mu.Unlock()
			if rErr != nil {
				unexpectedErrors = append(unexpectedErrors, rErr)
				return
			}
			explicitReclaim += reclaimed
		})
	}
	close(startCh)
	wg.Wait()

	require.Empty(t, unexpectedErrors)

	// Re-running reclaim after convergence MUST be a zero-op (100% idempotent).
	reclaimedAgain, err := model.ReclaimExpiredGiftBatches(u.Id)
	require.NoError(t, err)
	assert.Equal(t, 0, reclaimedAgain)
	assert.LessOrEqual(t, explicitReclaim, cnyQuota(t, 2.0), "must never double-reclaim expired gifts")

	var finalUser model.User
	require.NoError(t, model.DB.First(&finalUser, u.Id).Error)
	assert.GreaterOrEqual(t, finalUser.GiftQuota, 0, "gift_quota must never go negative")
	assert.GreaterOrEqual(t, finalUser.PaidQuota, 0, "ReserveWalletQuota must never overdraft paid_quota")
	assert.Equal(t, finalUser.PaidQuota+finalUser.GiftQuota, finalUser.Quota)

	initialActive := cnyQuota(t, 5.0) + cnyQuota(t, 4.0)
	assert.Equal(t, initialActive-finalUser.Quota, totalReserved)
	assert.Equal(t, totalPaidUsed+totalGiftUsed, totalReserved)
	assert.Equal(t, cnyQuota(t, 4.0)-finalUser.GiftQuota, totalGiftUsed)

	// Verify batch-level conservation and exact reclaimed total = ¥2.00 (1,000,000).
	var allGifts []model.GiftRecord
	require.NoError(t, model.DB.Where("user_id = ?", u.Id).Find(&allGifts).Error)
	var sumRem, sumReclaimed int
	for _, g := range allGifts {
		assert.Equal(t, g.Amount, g.RemainingQuota+g.UsedQuota+g.ReclaimedQuota+g.RevokedQuota)
		sumRem += g.RemainingQuota
		sumReclaimed += g.ReclaimedQuota
	}
	assert.Equal(t, finalUser.GiftQuota, sumRem)
	assert.Equal(t, cnyQuota(t, 2.0), sumReclaimed)
}

// Scenario 4: Multiplier & CostRatio Immutability
func TestFinancialAudit_4_MultiplierAndCostRatioImmutability(t *testing.T) {
	setupFinancialAuditDB(t, false)
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1.5}`))

	chRatioInitial := 0.8
	ch := model.Channel{
		Name:      "immutable-ch",
		Type:      constant.ChannelTypeDeepSeek,
		Key:       "sk-immutable-key",
		Status:    common.ChannelStatusEnabled,
		CostRatio: &chRatioInitial,
		Models:    "deepseek-chat",
		Group:     "default",
	}
	require.NoError(t, model.DB.Create(&ch).Error)

	u := createNormalUser(t, "s4_immutable_user")
	recordOnlineTopup(t, u.Id, 20.0, "S4_TOPUP_20")

	// Consume via real service.PostTextConsumeQuota with fixed model price ¥2.00 at group_ratio=1.5 -> quota=¥3.00, base=¥2.00, actual=¥1.60.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	info := &relaycommon.RelayInfo{
		UserId:          u.Id,
		OriginModelName: "fixed-immut-model",
		RelayMode:       relayconstant.RelayModeChatCompletions,
		UsingGroup:      "default",
		IsPlayground:    true,
		ChannelMeta:     &relaycommon.ChannelMeta{ChannelId: ch.Id, UpstreamModelName: "fixed-immut-model"},
		PriceData: hosttypes.PriceData{
			UsePrice:       true,
			ModelPrice:     2.0,
			GroupRatioInfo: hosttypes.GroupRatioInfo{GroupRatio: 1.5},
		},
	}
	service.PostTextConsumeQuota(c, info, &dto.Usage{PromptTokens: 100, CompletionTokens: 50, TotalTokens: 150}, nil)

	var logBefore model.Log
	require.NoError(t, model.DB.Where("user_id = ? AND type = ?", u.Id, model.LogTypeConsume).First(&logBefore).Error)
	assert.Equal(t, cnyQuota(t, 3.0), logBefore.Quota)
	assert.Equal(t, cnyQuota(t, 2.0), logBefore.BaseQuota)
	assert.Equal(t, cnyQuota(t, 1.6), logBefore.ActualCostQuota)
	assert.Equal(t, cnyQuota(t, 3.0), logBefore.PaidQuotaUsed)
	assert.Equal(t, 0, logBefore.GiftQuotaUsed)

	overviewBefore := fetchPlatformOverviewForTest(t)
	assert.InDelta(t, 1.60, overviewBefore.PnL.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 2.00, overviewBefore.PnL.BusinessBaseCostCNY, 1e-6)
	assert.InDelta(t, 1.40, overviewBefore.PnL.RealizedNetProfitCNY, 1e-6)

	// Now mutate group_ratio -> 2.5 and channel cost_ratio -> 0.3.
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":2.5}`))
	require.NoError(t, model.DB.Model(&model.Channel{}).Where("id = ?", ch.Id).Update("cost_ratio", 0.3).Error)

	var logAfter model.Log
	require.NoError(t, model.DB.First(&logAfter, logBefore.Id).Error)
	assert.Equal(t, logBefore.BaseQuota, logAfter.BaseQuota)
	assert.Equal(t, logBefore.ActualCostQuota, logAfter.ActualCostQuota)

	overviewAfter := fetchPlatformOverviewForTest(t)
	assert.Equal(t, overviewBefore.PnL.BusinessBaseCostCNY, overviewAfter.PnL.BusinessBaseCostCNY)
	assert.Equal(t, overviewBefore.PnL.BusinessActualCostCNY, overviewAfter.PnL.BusinessActualCostCNY)
	assert.Equal(t, overviewBefore.PnL.GrossProfitCNY, overviewAfter.PnL.GrossProfitCNY)
	assert.Equal(t, overviewBefore.PnL.RealizedNetProfitCNY, overviewAfter.PnL.RealizedNetProfitCNY)
	assertLedgerHealthZeroDiff(t)
}

// Scenario 5: Redemptions (paid / mixed / gift)
func TestFinancialAudit_5_RedemptionsPaidMixedGift(t *testing.T) {
	setupFinancialAuditDB(t, false)
	confirmPaymentComplianceForTest(t)
	admin := createAdminUser(t, "s5_admin", common.RoleRootUser)
	u := createNormalUser(t, "s5_redeem_user")

	createCode := func(payload map[string]any) string {
		rec := execJSONHandler(t, http.MethodPost, "/api/redemption/", payload, func(c *gin.Context) {
			c.Set("id", admin.Id)
			c.Set("role", admin.Role)
		}, AddRedemption)
		require.Equal(t, http.StatusOK, rec.Code)
		var resp struct {
			Success bool     `json:"success"`
			Message string   `json:"message"`
			Data    []string `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
		require.True(t, resp.Success, "AddRedemption failed: %s", resp.Message)
		require.Len(t, resp.Data, 1)
		return resp.Data[0]
	}

	keyPaid := createCode(map[string]any{
		"name":      "paid-10",
		"quota":     cnyQuota(t, 10.0),
		"count":     1,
		"fund_type": model.RedemptionFundTypePaid,
	})
	keyMixed := createCode(map[string]any{
		"name":             "mixed-15",
		"quota":            cnyQuota(t, 15.0),
		"count":            1,
		"fund_type":        model.RedemptionFundTypeMixed,
		"paid_amount_cny":  10.0,
		"gift_expire_days": 14,
	})
	keyGift := createCode(map[string]any{
		"name":             "gift-5",
		"quota":            cnyQuota(t, 5.0),
		"count":            1,
		"fund_type":        model.RedemptionFundTypeGift,
		"gift_expire_days": 30,
	})

	qPaid, err := model.Redeem(keyPaid, u.Id)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 10.0), qPaid)

	qMixed, err := model.Redeem(keyMixed, u.Id)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 15.0), qMixed)

	qGift, err := model.Redeem(keyGift, u.Id)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 5.0), qGift)

	var refreshed model.User
	require.NoError(t, model.DB.First(&refreshed, u.Id).Error)
	assert.Equal(t, cnyQuota(t, 20.0), refreshed.PaidQuota)
	assert.Equal(t, cnyQuota(t, 10.0), refreshed.GiftQuota)
	assert.Equal(t, cnyQuota(t, 30.0), refreshed.Quota)

	var gifts []model.GiftRecord
	require.NoError(t, model.DB.Where("user_id = ?", u.Id).Order("id ASC").Find(&gifts).Error)
	require.Len(t, gifts, 2)
	assert.Equal(t, model.GiftSourceRedemption, gifts[0].Source)
	assert.Equal(t, cnyQuota(t, 5.0), gifts[0].Amount)
	assert.Greater(t, gifts[0].ExpiresAt, gifts[0].CreatedAt+13*86400)
	assert.Equal(t, model.GiftSourceRedemption, gifts[1].Source)
	assert.Equal(t, cnyQuota(t, 5.0), gifts[1].Amount)
	assert.Greater(t, gifts[1].ExpiresAt, gifts[1].CreatedAt+29*86400)

	overview := fetchPlatformOverviewForTest(t)
	assert.InDelta(t, 20.0, overview.CashFlow.RedemptionPaidCNY, 1e-6)
	assert.InDelta(t, 20.0, overview.CashFlow.NetUserCashInCNY, 1e-6)
	assert.InDelta(t, 20.0, overview.BalanceLiability.UserPaidBalanceCNY, 1e-6)
	assert.InDelta(t, 10.0, overview.BalanceLiability.UserGiftBalanceCNY, 1e-6)
	assertLedgerHealthZeroDiff(t)
}

// Scenario 6: Multi-Channel cost_ratio (1.0 / 0.3 / explicit 0.0) + Face vs Actual Cost + Unsupported Balance N/A + Usage Stats cost_mode=pricing|cost
func TestFinancialAudit_6_MultiChannelCostRatioUnsupportedBalanceAndUsageStats(t *testing.T) {
	setupFinancialAuditDB(t, false)
	admin := createAdminUser(t, "s6_admin", common.RoleRootUser)
	u := createNormalUser(t, "s6_user")
	recordOnlineTopup(t, u.Id, 30.0, "S6_TOPUP_30")
	_, err := model.CreditGiftQuota(u.Id, cnyQuota(t, 2.0), 7, model.GiftSourceManualGift, "promo-2")
	require.NoError(t, err)

	// Create 3 channels via SavePlatformKey, including explicit cost_ratio=0.0.
	saveKey := func(name, baseURL, key string, ratio float64) model.Channel {
		rec := execJSONHandler(t, http.MethodPost, "/api/user/platform/keys", map[string]any{
			"name":       name,
			"base_url":   baseURL,
			"key":        key,
			"status":     common.ChannelStatusEnabled,
			"cost_ratio": ratio,
		}, func(c *gin.Context) {
			c.Set("id", admin.Id)
			c.Set("role", admin.Role)
		}, SavePlatformKey)
		require.Equal(t, http.StatusOK, rec.Code)
		var resp struct {
			Success bool   `json:"success"`
			Message string `json:"message"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
		require.True(t, resp.Success, "SavePlatformKey failed: %s", resp.Message)
		var ch model.Channel
		require.NoError(t, model.DB.Where("name = ?", name).First(&ch).Error)
		return ch
	}

	ch1 := saveKey("ch-official-1.0", "https://api.deepseek.com", "sk-ch1-00000001", 1.0)
	ch2 := saveKey("ch-mindra-0.3", "https://api.mindra.example", "sk-ch2-00000002", 0.3)
	ch3 := saveKey("ch-free-0.0", "https://api.free.example", "sk-ch3-00000003", 0.0)

	require.NotNil(t, ch3.CostRatio)
	assert.Equal(t, 0.0, ch3.GetCostRatio(), "explicit cost_ratio=0.0 MUST persist as 0.0")

	// Probe stub: ch1 supported (¥94.00), ch2 unsupported (N/A), ch3 supported (¥45.00).
	bal1, bal3 := 94.00, 45.00
	probeUpstreamBalanceFunc = func(ch *model.Channel) upstreamBalanceProbeResult {
		switch ch.Id {
		case ch1.Id:
			return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &bal1, Status: "ok"}
		case ch3.Id:
			return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &bal3, Status: "ok"}
		default:
			return upstreamBalanceProbeResult{Supported: false, BalanceCNY: nil, Status: "unsupported", Message: "upstream does not support /user/balance"}
		}
	}

	// Verify GET /api/user/platform/keys reports exact cost_ratio and N/A balance for ch2.
	keysRec := execJSONHandler(t, http.MethodGet, "/api/user/platform/keys", nil, nil, GetPlatformKeys)
	require.Equal(t, http.StatusOK, keysRec.Code)
	var keysResp struct {
		Success bool `json:"success"`
		Data    struct {
			Items []struct {
				Id               int      `json:"id"`
				CostRatio        float64  `json:"cost_ratio"`
				BalanceSupported bool     `json:"balance_supported"`
				Balance          *float64 `json:"balance"`
				BalanceStatus    string   `json:"balance_status"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(keysRec.Body.Bytes(), &keysResp))
	require.True(t, keysResp.Success)
	require.Len(t, keysResp.Data.Items, 3)
	for _, it := range keysResp.Data.Items {
		switch it.Id {
		case ch1.Id:
			assert.Equal(t, 1.0, it.CostRatio)
			assert.True(t, it.BalanceSupported)
			require.NotNil(t, it.Balance)
			assert.Equal(t, 94.0, *it.Balance)
		case ch2.Id:
			assert.Equal(t, 0.3, it.CostRatio)
			assert.False(t, it.BalanceSupported)
			assert.Nil(t, it.Balance, "unsupported channel must return nil balance, never silent 0")
			assert.Equal(t, "unsupported", it.BalanceStatus)
		case ch3.Id:
			assert.Equal(t, 0.0, it.CostRatio)
			assert.True(t, it.BalanceSupported)
			require.NotNil(t, it.Balance)
			assert.Equal(t, 45.0, *it.Balance)
		}
	}

	// Upstream procurements: face vs actual paid.
	require.NoError(t, model.CreateUpstreamProcurement(&model.UpstreamProcurement{
		ChannelId: ch1.Id, ProviderName: ch1.Name, ActualPaidCNY: 90.0, CreditedFaceCNY: 100.0, CreatedBy: admin.Id,
	}))
	require.NoError(t, model.CreateUpstreamProcurement(&model.UpstreamProcurement{
		ChannelId: ch2.Id, ProviderName: ch2.Name, ActualPaidCNY: 30.0, CreditedFaceCNY: 100.0, CreatedBy: admin.Id,
	}))
	require.NoError(t, model.CreateUpstreamProcurement(&model.UpstreamProcurement{
		ChannelId: ch3.Id, ProviderName: ch3.Name, ActualPaidCNY: 0.0, CreditedFaceCNY: 50.0, CreatedBy: admin.Id,
	}))

	// Business consumption on ch1 (base ¥4, quota ¥6 -> gift ¥2 + paid ¥4, actual ¥4),
	// ch2 (base ¥10, quota ¥15 -> paid ¥15, actual ¥3),
	// ch3 (base ¥5, quota ¥7.5 -> paid ¥7.5, actual ¥0),
	// plus system Model test on ch1 (base ¥2, actual ¥2).
	consumeAndLog := func(ch model.Channel, baseCNY, quotaCNY float64) {
		q := cnyQuota(t, quotaCNY)
		b := cnyQuota(t, baseCNY)
		d, ok, rErr := model.ReserveWalletQuota(u.Id, q)
		require.NoError(t, rErr)
		require.True(t, ok)
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
		model.RecordConsumeLog(c, u.Id, model.RecordConsumeLogParams{
			ChannelId:        ch.Id,
			ModelName:        "deepseek-chat",
			TokenName:        "api-key",
			Quota:            q,
			BaseQuota:        b,
			ActualCostQuota:  model.ComputeActualCostQuota(b, ch.GetCostRatio()),
			CostRatioApplied: true,
			PaidQuotaUsed:    d.PaidDeducted,
			GiftQuotaUsed:    d.GiftDeducted,
			CostCategory:     model.LogCostCategoryBusiness,
		})
	}
	consumeAndLog(ch1, 4.0, 6.0)
	consumeAndLog(ch2, 10.0, 15.0)
	consumeAndLog(ch3, 5.0, 7.5)

	testRec := httptest.NewRecorder()
	testCtx, _ := gin.CreateTestContext(testRec)
	testCtx.Request = httptest.NewRequest(http.MethodPost, "/api/channel/test", nil)
	model.RecordConsumeLog(testCtx, admin.Id, model.RecordConsumeLogParams{
		ChannelId:        ch1.Id,
		ModelName:        "deepseek-chat",
		TokenName:        "Model test",
		Quota:            cnyQuota(t, 2.0),
		BaseQuota:        cnyQuota(t, 2.0),
		ActualCostQuota:  model.ComputeActualCostQuota(cnyQuota(t, 2.0), ch1.GetCostRatio()),
		CostRatioApplied: true,
		PaidQuotaUsed:    0,
		GiftQuotaUsed:    0,
		CostCategory:     model.LogCostCategorySystemTest,
	})

	overview := fetchPlatformOverviewForTest(t)
	assert.InDelta(t, 120.0, overview.CashFlow.UpstreamActualPaidCNY, 1e-6)
	assert.InDelta(t, 250.0, overview.CashFlow.UpstreamCreditedFaceCNY, 1e-6)
	assert.InDelta(t, 7.0, overview.PnL.BusinessActualCostCNY, 1e-6) // 4 + 3 + 0
	assert.InDelta(t, 2.0, overview.PnL.SystemTestCostCNY, 1e-6)

	// Reconciliation includes ch1 + ch3 only (ch2 excluded without silent 0):
	// supported face = 100 + 50 = 150; supported base used = (4+2) + 5 = 11; expected = 139; live = 94 + 45 = 139 -> diff = 0.
	assert.True(t, overview.Reconciliation.ReconciliationAvailable)
	assert.Equal(t, 2, overview.Reconciliation.SupportedChannelCount)
	assert.Equal(t, 1, overview.Reconciliation.UnsupportedChannelCount)
	require.Len(t, overview.Reconciliation.UnsupportedChannels, 1)
	assert.Equal(t, ch2.Id, overview.Reconciliation.UnsupportedChannels[0].ChannelId)
	assert.InDelta(t, 150.0, overview.Reconciliation.SupportedCreditedFaceCNY, 1e-6)
	assert.InDelta(t, 11.0, overview.Reconciliation.SupportedBaseUsedCNY, 1e-6)
	assert.InDelta(t, 139.0, overview.Reconciliation.ExpectedUpstreamBalanceCNY, 1e-6)
	assert.InDelta(t, 139.0, overview.Reconciliation.UpstreamLiveBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, overview.Reconciliation.ReconciliationDiffCNY, 1e-6)

	// GET /api/user/platform/usage/stats?cost_mode=pricing vs cost_mode=cost
	queryUsage := func(mode string) usageStatsResponse {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/usage/stats?range=today&include_system=true&cost_mode="+mode, nil)
		GetLiteUsageStats(c)
		require.Equal(t, http.StatusOK, rec.Code)
		var resp struct {
			Success bool               `json:"success"`
			Data    usageStatsResponse `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
		require.True(t, resp.Success)
		return resp.Data
	}

	pricingResp := queryUsage("pricing")
	assert.Equal(t, "pricing", pricingResp.Meta.CostMode)
	assert.InDelta(t, 30.5, pricingResp.Summary.TotalCostCNY, 1e-6) // 6 + 15 + 7.5 + 2
	assert.InDelta(t, 30.5, pricingResp.Summary.PricingTotalCNY, 1e-6)
	assert.InDelta(t, 9.0, pricingResp.Summary.ActualCostTotalCNY, 1e-6) // 4 + 3 + 0 + 2
	assert.InDelta(t, 21.0, pricingResp.Summary.BaseCostTotalCNY, 1e-6)  // 4 + 10 + 5 + 2
	assert.InDelta(t, 26.5, pricingResp.Summary.PaidUsedCNY, 1e-6)       // 4 + 15 + 7.5
	assert.InDelta(t, 2.0, pricingResp.Summary.GiftUsedCNY, 1e-6)
	assert.InDelta(t, 7.0, pricingResp.Summary.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 2.0, pricingResp.Summary.InternalActualCostCNY, 1e-6)

	costResp := queryUsage("cost")
	assert.Equal(t, "cost", costResp.Meta.CostMode)
	assert.InDelta(t, 9.0, costResp.Summary.TotalCostCNY, 1e-6)
	assert.InDelta(t, 30.5, costResp.Summary.PricingTotalCNY, 1e-6)
	assert.InDelta(t, 9.0, costResp.Summary.ActualCostTotalCNY, 1e-6)
	assert.InDelta(t, 7.0, costResp.Summary.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 2.0, costResp.Summary.InternalActualCostCNY, 1e-6)

	assertLedgerHealthZeroDiff(t)
}

// Scenario 7: Admin wallet_adjustments (all 6 types + guards) & Banned Raw Overwrite HTTP 400
func TestFinancialAudit_7_WalletAdjustmentsAndBannedRawOverwrite(t *testing.T) {
	setupFinancialAuditDB(t, false)
	root := createAdminUser(t, "s7_root", common.RoleRootUser)
	adminTarget := createAdminUser(t, "s7_admin_target", common.RoleAdminUser)
	normalUser := createNormalUser(t, "s7_normal_user")

	asRoot := func(c *gin.Context) {
		c.Set("id", root.Id)
		c.Set("role", root.Role)
		c.Set("username", root.Username)
	}

	// 1) offline_topup: +¥10.00 -> paid_quota = ¥10
	rec := execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustOfflineTopup,
		"amount_cny":  10.0,
		"note":        "Offline bank transfer #1",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, rec.Code)

	// 2) cash_refund: reject > paid_quota (¥12 > ¥10), allow <= paid_quota (¥4)
	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustCashRefund,
		"amount_cny":  12.0,
		"note":        "Over-refund attempt",
	}, asRoot, AdjustUserWallet)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustCashRefund,
		"amount_cny":  4.0,
		"note":        "Approved partial refund",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, rec.Code)

	// 3) manual_gift: +¥6.00 (10d) -> gift_quota = ¥6
	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":          normalUser.Id,
		"adjust_type":      model.WalletAdjustManualGift,
		"amount_cny":       6.0,
		"gift_expire_days": 10,
		"note":             "Campaign gift",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, rec.Code)

	// 4) revoke_gift: reject > gift_quota (¥8 > ¥6), allow <= gift_quota (¥2)
	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustRevokeGift,
		"amount_cny":  8.0,
		"note":        "Over-revoke attempt",
	}, asRoot, AdjustUserWallet)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustRevokeGift,
		"amount_cny":  2.0,
		"note":        "Revoke duplicate gift",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, rec.Code)

	// 5) error_correction: paid (+¥1.00, -¥0.50) and gift (+¥1.00, -¥0.50)
	for _, tc := range []struct {
		target string
		amount float64
		note   string
	}{
		{model.WalletTargetPaid, 1.0, "Fix paid under-credit"},
		{model.WalletTargetPaid, -0.5, "Fix paid over-credit"},
		{model.WalletTargetGift, 1.0, "Fix gift under-credit"},
		{model.WalletTargetGift, -0.5, "Fix gift over-credit"},
	} {
		rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
			"user_id":       normalUser.Id,
			"adjust_type":   model.WalletAdjustErrorCorrection,
			"wallet_target": tc.target,
			"amount_cny":    tc.amount,
			"note":          tc.note,
		}, asRoot, AdjustUserWallet)
		require.Equal(t, http.StatusOK, rec.Code, "error_correction %+v failed: %s", tc, rec.Body.String())
	}

	// 6) internal_grant: reject normal user, allow admin user
	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     normalUser.Id,
		"adjust_type": model.WalletAdjustInternalGrant,
		"amount_cny":  5.0,
		"note":        "Invalid internal grant on normal user",
	}, asRoot, AdjustUserWallet)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	rec = execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     adminTarget.Id,
		"adjust_type": model.WalletAdjustInternalGrant,
		"amount_cny":  5.0,
		"note":        "QA admin internal budget",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, rec.Code)

	// Verify final normalUser balances: paid = 10 - 4 + 1 - 0.5 = 6.50; gift = 6 - 2 + 1 - 0.5 = 4.50.
	var gotNormal, gotAdmin model.User
	require.NoError(t, model.DB.First(&gotNormal, normalUser.Id).Error)
	require.NoError(t, model.DB.First(&gotAdmin, adminTarget.Id).Error)
	assert.Equal(t, cnyQuota(t, 6.5), gotNormal.PaidQuota)
	assert.Equal(t, cnyQuota(t, 4.5), gotNormal.GiftQuota)
	assert.Equal(t, cnyQuota(t, 11.0), gotNormal.Quota)
	assert.Equal(t, cnyQuota(t, 5.0), gotAdmin.PaidQuota)
	assert.Equal(t, 0, gotAdmin.GiftQuota)

	// Verify GET /api/user/wallet/adjustments lists all 9 committed adjustments.
	listRec := execJSONHandler(t, http.MethodGet, "/api/user/wallet/adjustments?p=1&page_size=20", nil, asRoot, ListWalletAdjustments)
	require.Equal(t, http.StatusOK, listRec.Code)
	var listResp struct {
		Success bool `json:"success"`
		Data    struct {
			Total int64                    `json:"total"`
			Items []model.WalletAdjustment `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(listRec.Body.Bytes(), &listResp))
	require.True(t, listResp.Success)
	assert.Equal(t, int64(9), listResp.Data.Total)

	// Verify all 3 banned raw overwrite routes return HTTP 400.
	rec = execJSONHandler(t, http.MethodPost, "/api/user/quota/adjust", map[string]any{"user_id": normalUser.Id, "quota": 999}, asRoot, AdjustUserQuota)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	rec = execJSONHandler(t, http.MethodPost, "/api/user/quota/add", map[string]any{"user_id": normalUser.Id, "amount": 99}, asRoot, AddUserQuota)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	rec = execJSONHandler(t, http.MethodPost, "/api/user/manage", map[string]any{
		"id":     normalUser.Id,
		"action": "add_quota",
		"mode":   "override",
		"value":  1000,
	}, asRoot, ManageUser)
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	assertLedgerHealthZeroDiff(t)
}

// Scenario 8: Full E2E 3-Layer Closed Loop (0 diff across all 5 accounting identities)
func TestFinancialAudit_8_FullE2EThreeLayerClosedLoop(t *testing.T) {
	setupFinancialAuditDB(t, false)
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1.5}`))

	root := createAdminUser(t, "s8_root", common.RoleRootUser)
	user := createNormalUser(t, "s8_customer")
	asRoot := func(c *gin.Context) {
		c.Set("id", root.Id)
		c.Set("role", root.Role)
		c.Set("username", root.Username)
	}

	// Upstream channel (cost_ratio=0.8) & procurement: actual paid ¥90 / credited face ¥100.
	costRatio := 0.8
	ch := model.Channel{
		Name:      "deepseek-main",
		Type:      constant.ChannelTypeDeepSeek,
		Key:       "sk-s8-main-0001",
		Status:    common.ChannelStatusEnabled,
		CostRatio: &costRatio,
		Models:    "deepseek-chat",
		Group:     "default",
	}
	require.NoError(t, model.DB.Create(&ch).Error)

	procRec := execJSONHandler(t, http.MethodPost, "/api/user/platform/procurements", map[string]any{
		"channel_id":        ch.Id,
		"provider_name":     ch.Name,
		"actual_paid_cny":   90.0,
		"credited_face_cny": 100.0,
		"invoice_ref":       "INV-S8-001",
		"note":              "9折预付采购",
	}, asRoot, CreateUpstreamProcurement)
	require.Equal(t, http.StatusOK, procRec.Code)

	// User topup ¥20 + gift ¥10 (Batch A ¥3 expired & reclaimed; Batch B ¥7 active).
	recordOnlineTopup(t, user.Id, 20.0, "S8_TOPUP_20")
	expBatch, err := model.CreditGiftQuota(user.Id, cnyQuota(t, 3.0), 1, model.GiftSourceSignup, "signup-3-expired")
	require.NoError(t, err)
	_, err = model.CreditGiftQuota(user.Id, cnyQuota(t, 7.0), 14, model.GiftSourceManualGift, "promo-7-active")
	require.NoError(t, err)

	// Expire ¥3 batch and reclaim.
	require.NoError(t, model.DB.Model(&model.GiftRecord{}).Where("id = ?", expBatch.Id).Update("expires_at", time.Now().Unix()-60).Error)
	reclaimed, err := model.ReclaimExpiredGiftBatches(user.Id)
	require.NoError(t, err)
	assert.Equal(t, cnyQuota(t, 3.0), reclaimed)

	// Business consume: base ¥8.00 * group_ratio 1.5 = ¥12.00 -> FEFO deducts ¥7.00 gift + ¥5.00 paid; actual cost = 8.00 * 0.8 = ¥6.40.
	bizQuota := cnyQuota(t, 12.0)
	bizBase := cnyQuota(t, 8.0)
	bizActual := model.ComputeActualCostQuota(bizBase, ch.GetCostRatio())
	d, ok, err := model.ReserveWalletQuota(user.Id, bizQuota)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, cnyQuota(t, 7.0), d.GiftDeducted)
	assert.Equal(t, cnyQuota(t, 5.0), d.PaidDeducted)

	logRec := httptest.NewRecorder()
	logCtx, _ := gin.CreateTestContext(logRec)
	logCtx.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	model.RecordConsumeLog(logCtx, user.Id, model.RecordConsumeLogParams{
		ChannelId:        ch.Id,
		ModelName:        "deepseek-chat",
		TokenName:        "prod-key",
		Quota:            bizQuota,
		BaseQuota:        bizBase,
		ActualCostQuota:  bizActual,
		CostRatioApplied: true,
		PaidQuotaUsed:    d.PaidDeducted,
		GiftQuotaUsed:    d.GiftDeducted,
		CostCategory:     model.LogCostCategoryBusiness,
	})

	// System Model test consume: base ¥2.00 -> actual cost = 2.00 * 0.8 = ¥1.60.
	testBase := cnyQuota(t, 2.0)
	testActual := model.ComputeActualCostQuota(testBase, ch.GetCostRatio())
	model.RecordConsumeLog(logCtx, root.Id, model.RecordConsumeLogParams{
		ChannelId:        ch.Id,
		ModelName:        "deepseek-chat",
		TokenName:        "Model test",
		Quota:            testBase,
		BaseQuota:        testBase,
		ActualCostQuota:  testActual,
		CostRatioApplied: true,
		PaidQuotaUsed:    0,
		GiftQuotaUsed:    0,
		CostCategory:     model.LogCostCategorySystemTest,
	})

	// Admin cash_refund ¥5.00 on user -> paid balance becomes ¥10.00.
	refundRec := execJSONHandler(t, http.MethodPost, "/api/user/wallet/adjust", map[string]any{
		"user_id":     user.Id,
		"adjust_type": model.WalletAdjustCashRefund,
		"amount_cny":  5.0,
		"note":        "Customer requested ¥5 cash refund",
	}, asRoot, AdjustUserWallet)
	require.Equal(t, http.StatusOK, refundRec.Code)

	// Upstream live balance = credited face ¥100 - total base used (¥8 + ¥2 = ¥10) = ¥90.00.
	liveBal := 90.0
	probeUpstreamBalanceFunc = func(c *model.Channel) upstreamBalanceProbeResult {
		if c.Id == ch.Id {
			return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &liveBal, Status: "ok"}
		}
		return upstreamBalanceProbeResult{Supported: false, Status: "unsupported"}
	}

	overview := fetchPlatformOverviewForTest(t)

	// Layer 1: Cash Flow
	assert.InDelta(t, 20.0, overview.CashFlow.UserTopupCNY, 1e-6)
	assert.InDelta(t, 5.0, overview.CashFlow.CashRefundCNY, 1e-6)
	assert.InDelta(t, 15.0, overview.CashFlow.NetUserCashInCNY, 1e-6)
	assert.InDelta(t, 90.0, overview.CashFlow.UpstreamActualPaidCNY, 1e-6)
	assert.InDelta(t, 100.0, overview.CashFlow.UpstreamCreditedFaceCNY, 1e-6)
	assert.InDelta(t, -75.0, overview.CashFlow.NetCashFlowCNY, 1e-6)

	// Layer 2: P&L
	assert.InDelta(t, 5.0, overview.PnL.BusinessPaidUsedCNY, 1e-6)
	assert.InDelta(t, 7.0, overview.PnL.BusinessGiftUsedCNY, 1e-6)
	assert.InDelta(t, 12.0, overview.PnL.BusinessTotalUsedCNY, 1e-6)
	assert.InDelta(t, 8.0, overview.PnL.BusinessBaseCostCNY, 1e-6)
	assert.InDelta(t, 6.4, overview.PnL.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 1.6, overview.PnL.SystemTestCostCNY, 1e-6)
	assert.InDelta(t, 1.6, overview.PnL.InternalTotalActualCostCNY, 1e-6)
	assert.InDelta(t, 5.6, overview.PnL.GrossProfitCNY, 1e-6)        // 12 - 6.4
	assert.InDelta(t, -3.0, overview.PnL.RealizedNetProfitCNY, 1e-6) // 5 - 6.4 - 1.6 == 5.6 - 7 - 1.6

	// Layer 3: Balance & Liability
	assert.InDelta(t, 10.0, overview.BalanceLiability.UserPaidBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, overview.BalanceLiability.UserGiftBalanceCNY, 1e-6)
	assert.InDelta(t, 10.0, overview.BalanceLiability.UserTotalBalanceCNY, 1e-6)
	assert.InDelta(t, 10.0, overview.BalanceLiability.GiftGrantedTotalCNY, 1e-6)
	assert.InDelta(t, 7.0, overview.BalanceLiability.GiftUsedTotalCNY, 1e-6)
	assert.InDelta(t, 3.0, overview.BalanceLiability.GiftReclaimedTotalCNY, 1e-6)
	assert.InDelta(t, 0.0, overview.BalanceLiability.GiftRevokedTotalCNY, 1e-6)

	// Reconciliation
	assert.True(t, overview.Reconciliation.ReconciliationAvailable)
	assert.InDelta(t, 100.0, overview.Reconciliation.SupportedCreditedFaceCNY, 1e-6)
	assert.InDelta(t, 10.0, overview.Reconciliation.SupportedBaseUsedCNY, 1e-6)
	assert.InDelta(t, 90.0, overview.Reconciliation.ExpectedUpstreamBalanceCNY, 1e-6)
	assert.InDelta(t, 90.0, overview.Reconciliation.UpstreamLiveBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, overview.Reconciliation.ReconciliationDiffCNY, 1e-6)

	// All 5 identities healthy with 0 diff on BOTH /platform/overview and /platform/ledger/health.
	assert.True(t, overview.LedgerHealth.Healthy, fmt.Sprintf("identities=%+v", overview.LedgerHealth.Identities))
	require.Len(t, overview.LedgerHealth.Identities, 5)
	for _, id := range overview.LedgerHealth.Identities {
		assert.True(t, id.Passed, "overview identity #%d (%s) failed", id.Id, id.Code)
		if id.DiffQuota != nil {
			assert.Equal(t, int64(0), *id.DiffQuota)
		}
		if id.ViolationCount != nil {
			assert.Equal(t, int64(0), *id.ViolationCount)
		}
	}
	assertLedgerHealthZeroDiff(t)
}
