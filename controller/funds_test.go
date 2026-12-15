package controller

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupCNYFundsTestDB(t *testing.T) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(
		&model.User{},
		&model.Token{},
		&model.TopUp{},
		&model.GiftRecord{},
		&model.Log{},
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
	prevQuotaNew := common.QuotaForNewUser
	prevDisplay := operation_setting.GetGeneralSetting().QuotaDisplayType
	prevRate := operation_setting.USDExchangeRate
	prevProbe := probeUpstreamBalanceFunc
	model.DB, model.LOG_DB = db, db
	common.RedisEnabled = false
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeCNY
	operation_setting.USDExchangeRate = operation_setting.DefaultUSDToCNYRate
	probeUpstreamBalanceFunc = func(ch *model.Channel) upstreamBalanceProbeResult {
		return upstreamBalanceProbeResult{Supported: false, Status: "unsupported", Message: "test stub"}
	}
	t.Cleanup(func() {
		model.DB, model.LOG_DB = prevDB, prevLogDB
		common.RedisEnabled = prevRedisEnabled
		common.QuotaForNewUser = prevQuotaNew
		operation_setting.GetGeneralSetting().QuotaDisplayType = prevDisplay
		operation_setting.USDExchangeRate = prevRate
		probeUpstreamBalanceFunc = prevProbe
	})
}

func TestCNYEndToEndAccountingReconciliationAndToolStats(t *testing.T) {
	setupCNYFundsTestDB(t)

	// 1. New user signs up with ¥5.00 initial gift (2,500,000 CNY quota).
	common.QuotaForNewUser = 2500000 // ¥5.00
	user := &model.User{
		Username: "cny_alice",
		Password: "hashed_password",
		Role:     common.RoleCommonUser,
		Status:   common.UserStatusEnabled,
	}
	require.NoError(t, user.Insert(0))
	require.Greater(t, user.Id, 0)

	// Verify user_gift_records was recorded after user.Id was assigned.
	var gifts []model.GiftRecord
	require.NoError(t, model.DB.Where("user_id = ?", user.Id).Find(&gifts).Error)
	require.Len(t, gifts, 1)
	assert.Equal(t, 2500000, gifts[0].Amount)

	// 2. Top up ¥10.00 (5,000,000 CNY quota + top_ups record).
	require.NoError(t, model.DB.Create(&model.TopUp{
		UserId:        user.Id,
		Amount:        10,
		Money:         10.00,
		TradeNo:       "TRADE_CNY_001",
		PaymentMethod: "alipay",
		Status:        common.TopUpStatusSuccess,
	}).Error)
	require.NoError(t, model.IncreaseUserQuota(user.Id, 5000000, true))

	// Helper to run one real tiered settlement & consume log against DB.
	settleCall := func(modelName string, relayMode int, usage *dto.Usage, qty *float64, serverTools map[string]int) int {
		exprStr, ok := billing_setting.GetBillingExpr(modelName)
		require.True(t, ok, "missing builtin expr for %s", modelName)
		reqInput := billingexpr.RequestInput{}
		if qty != nil {
			q := *qty
			reqInput.BillingQuantity = &q
		}
		_, trace, err := billingexpr.RunExprWithRequest(exprStr, billingexpr.TokenParams{
			P: float64(usage.PromptTokens), C: float64(usage.CompletionTokens), Len: float64(usage.PromptTokens),
		}, reqInput)
		require.NoError(t, err)

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/test", nil)
		info := &relaycommon.RelayInfo{
			UserId:          user.Id,
			OriginModelName: modelName,
			RelayMode:       relayMode,
			UsingGroup:      "default",
			ChannelMeta:     &relaycommon.ChannelMeta{ChannelId: 1, UpstreamModelName: modelName},
			TieredBillingSnapshot: &billingexpr.BillingSnapshot{
				BillingMode:              billing_setting.BillingModeTieredExpr,
				ModelName:                modelName,
				ExprString:               exprStr,
				ExprHash:                 billingexpr.ExprHashString(exprStr),
				GroupRatio:               1,
				QuotaPerUnit:             common.QuotaPerUnit,
				ExprVersion:              1,
				EstimatedBillingUnit:     trace.BillingUnit,
				EstimatedUnitPrice:       trace.UnitPrice,
				EstimatedBillingQuantity: trace.BillingQuantity,
			},
			PriceData: hosttypes.PriceData{
				GroupRatioInfo: hosttypes.GroupRatioInfo{GroupRatio: 1},
			},
		}
		if qty != nil {
			info.SetBillingQuantity(*qty)
		}
		if len(serverTools) > 0 {
			info.ResponsesUsageInfo = &relaycommon.ResponsesUsageInfo{
				BuiltInTools: make(map[string]*relaycommon.BuildInToolInfo, len(serverTools)),
			}
			for name, cnt := range serverTools {
				info.ResponsesUsageInfo.BuiltInTools[name] = &relaycommon.BuildInToolInfo{ToolName: name, CallCount: cnt}
			}
		}

		service.PostTextConsumeQuota(c, info, usage, nil)
		var latestLog model.Log
		require.NoError(t, model.DB.Where("user_id = ? AND model_name = ?", user.Id, modelName).Order("id DESC").First(&latestLog).Error)
		return latestLog.Quota
	}

	// 3. Call LLM (deepseek-flash) with 1 server-side deepseek_search + Search + OCR(10p) + TTS(10000c) + ASR(3600s).
	llmQuota := settleCall("deepseek-flash", relayconstant.RelayModeChatCompletions, &dto.Usage{
		PromptTokens: 3000, CompletionTokens: 500, TotalTokens: 3500,
		PromptTokensDetails: dto.InputTokenDetails{CachedTokens: 2000},
	}, nil, map[string]int{"deepseek_search": 2})
	// Flash (off-peak 1520 or peak 3040) + 2 server-side deepseek_search (2/1000 * ¥5 * 500000 = 5000).
	assert.Contains(t, []int{1520 + 5000, 3040 + 5000}, llmQuota)

	one := 1.0
	searchQuota := settleCall(constant.DeepSeekSearchModel, relayconstant.RelayModeToolsSearch, &dto.Usage{}, &one, nil)
	assert.Equal(t, 2500, searchQuota) // ¥0.005

	pages10 := 10.0
	ocrQuota := settleCall(constant.DeepSeekFilesOCRModel, relayconstant.RelayModeUnknown, &dto.Usage{}, &pages10, nil)
	assert.Equal(t, 7500, ocrQuota) // ¥0.015

	chars10k := 10000.0
	ttsQuota := settleCall(constant.DeepSeekTTSModel, relayconstant.RelayModeToolsTTS, &dto.Usage{}, &chars10k, nil)
	assert.Equal(t, 750000, ttsQuota) // ¥1.50 (50% default)

	sec3600 := 3600.0
	asrQuota := settleCall(constant.DeepSeekASRModel, relayconstant.RelayModeToolsASR, &dto.Usage{}, &sec3600, nil)
	assert.Equal(t, 195000, asrQuota) // ¥0.39 (50% default)

	// Verify non-token logs did NOT pollute prompt_tokens!
	for _, nonTokenModel := range []string{
		constant.DeepSeekSearchModel,
		constant.DeepSeekFilesOCRModel,
		constant.DeepSeekTTSModel,
		constant.DeepSeekASRModel,
	} {
		var row model.Log
		require.NoError(t, model.DB.Where("model_name = ?", nonTokenModel).First(&row).Error)
		assert.Equal(t, 0, row.PromptTokens, "prompt_tokens must stay 0 for %s", nonTokenModel)
		assert.Equal(t, 0, row.CompletionTokens, "completion_tokens must stay 0 for %s", nonTokenModel)
		assert.Contains(t, row.Other, `"billing_quantity"`, "log must record raw metered quantity for %s", nonTokenModel)
	}

	// 4. Four-way accounting reconciliation: DB == Old Admin == Lite Admin == WhaleClient.
	totalUsedQuota := llmQuota + searchQuota + ocrQuota + ttsQuota + asrQuota
	expectedRemainQuota := 2500000 + 5000000 - totalUsedQuota

	var dbUser model.User
	require.NoError(t, model.DB.First(&dbUser, user.Id).Error)
	assert.Equal(t, expectedRemainQuota, dbUser.Quota)
	assert.Equal(t, totalUsedQuota, dbUser.UsedQuota)

	expectedRemainCNY := toCNY(float64(expectedRemainQuota))
	expectedUsedCNY := toCNY(float64(totalUsedQuota))

	// Lite Admin GetFundsOverview
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/funds/overview?keyword=cny_alice", nil)
	GetFundsOverview(c)
	require.Equal(t, http.StatusOK, rec.Code)

	var fundsResp struct {
		Success bool `json:"success"`
		Data    struct {
			BaseCurrency string `json:"base_currency"`
			Users        []struct {
				Username    string  `json:"username"`
				ToppedUp    float64 `json:"topped_up"`
				PaidTotal   float64 `json:"paid_total"`
				PaidBalance float64 `json:"paid_balance"`
				GiftBalance float64 `json:"gift_balance"`
				GiftGranted float64 `json:"gift_granted"`
				Gift        float64 `json:"gift"`
				Used        float64 `json:"used"`
				Balance     float64 `json:"balance"`
			} `json:"users"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &fundsResp))
	require.True(t, fundsResp.Success)
	assert.Equal(t, "CNY", fundsResp.Data.BaseCurrency)
	require.Len(t, fundsResp.Data.Users, 1)
	got := fundsResp.Data.Users[0]
	assert.Equal(t, 10.00, got.ToppedUp)
	assert.Equal(t, 10.00, got.PaidTotal)
	assert.Equal(t, 5.00, got.GiftGranted)
	assert.Equal(t, got.GiftBalance, got.Gift)
	// FEFO consumes gift first (~¥1.96 from ¥5.00 gift), leaving paid_balance untouched at ¥10.00.
	assert.InDelta(t, 10.00, got.PaidBalance, 1e-6)
	assert.InDelta(t, expectedUsedCNY, got.Used, 1e-6)
	assert.InDelta(t, expectedRemainCNY, got.Balance, 1e-6)
	assert.InDelta(t, got.PaidBalance+got.GiftBalance, got.Balance, 0.011)
	assert.InDelta(t, got.ToppedUp+got.GiftGranted-got.Used, got.Balance, 0.011)

	// Ledger health must pass all 5 identities.
	healthRec := httptest.NewRecorder()
	healthCtx, _ := gin.CreateTestContext(healthRec)
	healthCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/ledger/health", nil)
	GetLedgerHealth(healthCtx)
	require.Equal(t, http.StatusOK, healthRec.Code)
	var healthResp struct {
		Success bool `json:"success"`
		Data    struct {
			Healthy    bool                  `json:"healthy"`
			Identities []ledgerIdentityCheck `json:"identities"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(healthRec.Body.Bytes(), &healthResp))
	require.True(t, healthResp.Success)
	assert.True(t, healthResp.Data.Healthy, "identities=%+v", healthResp.Data.Identities)
	require.Len(t, healthResp.Data.Identities, 5)

	// WhaleClient formula under base_currency=CNY: quota / quotaPerUnit * 1
	whaleBalance := float64(dbUser.Quota) / common.QuotaPerUnit
	whaleUsed := float64(dbUser.UsedQuota) / common.QuotaPerUnit
	assert.InDelta(t, got.Balance, whaleBalance, 0.01)
	assert.InDelta(t, got.Used, whaleUsed, 0.01)

	// 5. Tool usage stats: distinguishes 2 server-side deepseek_search calls vs 1 direct deepseek-search call.
	statsRec := httptest.NewRecorder()
	statsCtx, _ := gin.CreateTestContext(statsRec)
	statsCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/tool-usage-stats", nil)
	GetToolUsageStats(statsCtx)
	require.Equal(t, http.StatusOK, statsRec.Code)
	var statsResp struct {
		Success bool `json:"success"`
		Data    struct {
			TotalServerCount int64 `json:"total_server_count"`
			TotalDirectCount int64 `json:"total_direct_count"`
			Items            []struct {
				Name        string  `json:"name"`
				ServerCount int64   `json:"server_count"`
				ServerCost  float64 `json:"server_cost_cny"`
				DirectCount int64   `json:"direct_count"`
				DirectCost  float64 `json:"direct_cost_cny"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(statsRec.Body.Bytes(), &statsResp))
	require.True(t, statsResp.Success)
	assert.Equal(t, int64(2), statsResp.Data.TotalServerCount)
	assert.Equal(t, int64(1), statsResp.Data.TotalDirectCount)
	for _, item := range statsResp.Data.Items {
		if item.Name == "deepseek_search" {
			assert.Equal(t, int64(2), item.ServerCount)
			assert.InDelta(t, 0.01, item.ServerCost, 1e-6)
			assert.Equal(t, int64(1), item.DirectCount)
			assert.InDelta(t, 0.005, item.DirectCost, 1e-6)
		}
	}
}

func TestLiteAdminFundsOverviewSQLSortFilterPaginationAndGiftWrite(t *testing.T) {
	setupCNYFundsTestDB(t)

	phone1, phone2, phone3 := "13800001111", "13900002222", "13700003333"
	u1 := model.User{Username: "alpha", Password: "p", Role: 1, Status: 1, Phone: &phone1, AffCode: "AFF1", Quota: 1000000, PaidQuota: 500000, GiftQuota: 500000, UsedQuota: 500000, CreatedAt: 1700000100}   // bal ¥2, gift ¥1
	u2 := model.User{Username: "beta", Password: "p", Role: 1, Status: 1, Phone: &phone2, AffCode: "AFF2", Quota: 5000000, PaidQuota: 4000000, GiftQuota: 1000000, UsedQuota: 2000000, CreatedAt: 1700000300} // bal ¥10, gift ¥2
	u3 := model.User{Username: "gamma", Password: "p", Role: 1, Status: 1, Phone: &phone3, AffCode: "AFF3", Quota: 2500000, PaidQuota: 0, GiftQuota: 2500000, UsedQuota: 1000000, CreatedAt: 1700000200}      // bal ¥5, gift ¥5
	require.NoError(t, model.DB.Create(&u1).Error)
	require.NoError(t, model.DB.Create(&u2).Error)
	require.NoError(t, model.DB.Create(&u3).Error)

	// Top-ups: alpha ¥1 (gift ¥2), beta ¥12 (gift ¥2), gamma ¥0 (gift ¥7).
	require.NoError(t, model.DB.Create(&model.TopUp{UserId: u1.Id, Amount: 1, Money: 1, TradeNo: "T1", Status: common.TopUpStatusSuccess}).Error)
	require.NoError(t, model.DB.Create(&model.TopUp{UserId: u2.Id, Amount: 12, Money: 12, TradeNo: "T2", Status: common.TopUpStatusSuccess}).Error)

	queryUsernames := func(qs string) ([]string, int64) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/user/funds/overview?"+qs, nil)
		GetFundsOverview(c)
		require.Equal(t, http.StatusOK, rec.Code)
		var resp struct {
			Data struct {
				Total int64 `json:"total"`
				Users []struct {
					Username string `json:"username"`
				} `json:"users"`
			} `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
		names := make([]string, 0, len(resp.Data.Users))
		for _, u := range resp.Data.Users {
			names = append(names, u.Username)
		}
		return names, resp.Data.Total
	}

	// Sort by balance desc & asc
	names, total := queryUsernames("sort_by=balance&sort_order=desc")
	assert.Equal(t, int64(3), total)
	assert.Equal(t, []string{"beta", "gamma", "alpha"}, names)

	names, _ = queryUsernames("sort_by=balance&sort_order=asc")
	assert.Equal(t, []string{"alpha", "gamma", "beta"}, names)

	// Sort by gift desc: gamma (¥7) > beta (¥2) / alpha (¥2)
	names, _ = queryUsernames("sort_by=gift&sort_order=desc")
	assert.Equal(t, "gamma", names[0])

	// Sort by topped_up desc: beta (¥12) > alpha (¥1) > gamma (¥0)
	names, _ = queryUsernames("sort_by=topped_up&sort_order=desc")
	assert.Equal(t, []string{"beta", "alpha", "gamma"}, names)

	// Sort by created_at asc: alpha < gamma < beta
	names, _ = queryUsernames("sort_by=created_at&sort_order=asc")
	assert.Equal(t, []string{"alpha", "gamma", "beta"}, names)

	// Pagination + sorting combined (page 2 of size 1)
	names, total = queryUsernames("sort_by=used&sort_order=desc&p=2&page_size=1")
	assert.Equal(t, int64(3), total)
	assert.Equal(t, []string{"gamma"}, names)

	// Fuzzy keyword filter on phone + sorting
	names, total = queryUsernames("keyword=1390000&sort_by=balance&sort_order=desc")
	assert.Equal(t, int64(1), total)
	assert.Equal(t, []string{"beta"}, names)

	// Raw quota overwrite endpoints MUST return HTTP 400.
	body, err := common.Marshal(map[string]any{"user_id": u1.Id, "amount": 10.0})
	require.NoError(t, err)
	addRec := httptest.NewRecorder()
	addCtx, _ := gin.CreateTestContext(addRec)
	addCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/quota/add", bytes.NewReader(body))
	addCtx.Request.Header.Set("Content-Type", "application/json")
	AddUserQuota(addCtx)
	assert.Equal(t, http.StatusBadRequest, addRec.Code)

	adjRec := httptest.NewRecorder()
	adjCtx, _ := gin.CreateTestContext(adjRec)
	adjCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/quota/adjust", bytes.NewReader(body))
	adjCtx.Request.Header.Set("Content-Type", "application/json")
	AdjustUserQuota(adjCtx)
	assert.Equal(t, http.StatusBadRequest, adjRec.Code)

	// Audited wallet adjustment via POST /api/user/wallet/adjust: offline_topup ¥10.00 -> +5,000,000 paid_quota.
	walletBody, err := common.Marshal(map[string]any{
		"user_id":     u1.Id,
		"adjust_type": model.WalletAdjustOfflineTopup,
		"amount_cny":  10.0,
		"note":        "线下微信转账补单 #20261215",
	})
	require.NoError(t, err)
	wRec := httptest.NewRecorder()
	wCtx, _ := gin.CreateTestContext(wRec)
	wCtx.Set("id", 1)
	wCtx.Set("role", common.RoleRootUser)
	wCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/wallet/adjust", bytes.NewReader(walletBody))
	wCtx.Request.Header.Set("Content-Type", "application/json")
	AdjustUserWallet(wCtx)
	require.Equal(t, http.StatusOK, wRec.Code)

	var refreshed model.User
	require.NoError(t, model.DB.First(&refreshed, u1.Id).Error)
	assert.Equal(t, 500000+5000000, refreshed.PaidQuota)
	assert.Equal(t, 500000, refreshed.GiftQuota)
	assert.Equal(t, 1000000+5000000, refreshed.Quota)

	// Missing note or internal_grant on common user MUST fail with HTTP 400.
	badGrantBody, _ := common.Marshal(map[string]any{
		"user_id":     u1.Id,
		"adjust_type": model.WalletAdjustInternalGrant,
		"amount_cny":  5.0,
		"note":        "should reject normal user",
	})
	bgRec := httptest.NewRecorder()
	bgCtx, _ := gin.CreateTestContext(bgRec)
	bgCtx.Set("id", 1)
	bgCtx.Set("role", common.RoleRootUser)
	bgCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/wallet/adjust", bytes.NewReader(badGrantBody))
	bgCtx.Request.Header.Set("Content-Type", "application/json")
	AdjustUserWallet(bgCtx)
	assert.Equal(t, http.StatusBadRequest, bgRec.Code)

	// List wallet adjustments returns the recorded entry.
	listRec := httptest.NewRecorder()
	listCtx, _ := gin.CreateTestContext(listRec)
	listCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/wallet/adjustments?p=1&page_size=20", nil)
	ListWalletAdjustments(listCtx)
	require.Equal(t, http.StatusOK, listRec.Code)
	var listResp struct {
		Success bool `json:"success"`
		Data    struct {
			Total int64                    `json:"total"`
			Items []model.WalletAdjustment `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(listRec.Body.Bytes(), &listResp))
	assert.True(t, listResp.Success)
	assert.Equal(t, int64(1), listResp.Data.Total)
	require.Len(t, listResp.Data.Items, 1)
	assert.Equal(t, model.WalletAdjustOfflineTopup, listResp.Data.Items[0].AdjustType)
}

func TestPlatformOverviewThreeLayerLedgerProcurementsAndUnsupportedChannel(t *testing.T) {
	setupCNYFundsTestDB(t)
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1.5}`))
	t.Cleanup(func() {
		_ = ratio_setting.UpdateGroupRatioByJSONString(`{"default":1}`)
	})

	// Seed 2 channels: DeepSeek (cost_ratio=0.9, supports /user/balance) & mindra (cost_ratio=0.0, unsupported).
	crDS := 0.9
	crFree := 0.0
	dsURL := "https://api.deepseek.com"
	mindraURL := "https://api.mindra.example"
	chDS := model.Channel{Name: "DeepSeek Official", Type: constant.ChannelTypeDeepSeek, BaseURL: &dsURL, Status: 1, Key: "sk-ds-1234567890", CostRatio: &crDS, Models: "deepseek-chat"}
	chMindra := model.Channel{Name: "mindra", Type: constant.ChannelTypeDeepSeek, BaseURL: &mindraURL, Status: 1, Key: "sk-md-1234567890", CostRatio: &crFree, Models: "deepseek-chat"}
	require.NoError(t, model.DB.Create(&chDS).Error)
	require.NoError(t, model.DB.Create(&chMindra).Error)

	// Mock upstream balance probe: DeepSeek returns ¥400.00; mindra returns unsupported (null).
	probeUpstreamBalanceFunc = func(ch *model.Channel) upstreamBalanceProbeResult {
		if ch.Id == chDS.Id {
			v := 400.00
			return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &v, Status: "ok"}
		}
		return upstreamBalanceProbeResult{Supported: false, BalanceCNY: nil, Status: "unsupported", Message: "upstream does not support /user/balance"}
	}

	// Verify GET /api/user/platform/keys & POST /api/user/platform/keys preserving explicit cost_ratio=0.0.
	keysRec := httptest.NewRecorder()
	keysCtx, _ := gin.CreateTestContext(keysRec)
	keysCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/keys", nil)
	GetPlatformKeys(keysCtx)
	require.Equal(t, http.StatusOK, keysRec.Code)
	var keysResp struct {
		Success bool `json:"success"`
		Data    struct {
			Items []struct {
				Id               int      `json:"id"`
				Name             string   `json:"name"`
				CostRatio        float64  `json:"cost_ratio"`
				BalanceSupported bool     `json:"balance_supported"`
				Balance          *float64 `json:"balance"`
				BalanceStatus    string   `json:"balance_status"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(keysRec.Body.Bytes(), &keysResp))
	require.Len(t, keysResp.Data.Items, 2)
	assert.True(t, keysResp.Data.Items[0].BalanceSupported)
	require.NotNil(t, keysResp.Data.Items[0].Balance)
	assert.InDelta(t, 400.0, *keysResp.Data.Items[0].Balance, 1e-6)
	assert.InDelta(t, 0.9, keysResp.Data.Items[0].CostRatio, 1e-6)
	assert.False(t, keysResp.Data.Items[1].BalanceSupported)
	assert.Nil(t, keysResp.Data.Items[1].Balance)
	assert.Equal(t, "unsupported", keysResp.Data.Items[1].BalanceStatus)
	assert.Equal(t, 0.0, keysResp.Data.Items[1].CostRatio)

	// Active procurement (¥450 paid, ¥500 face) + voided procurement (excluded).
	procBody, _ := common.Marshal(map[string]any{
		"channel_id":        chDS.Id,
		"actual_paid_cny":   450.0,
		"credited_face_cny": 500.0,
		"invoice_ref":       "INV-100",
		"note":              "9折充值",
	})
	pRec := httptest.NewRecorder()
	pCtx, _ := gin.CreateTestContext(pRec)
	pCtx.Set("id", 1)
	pCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/platform/procurements", bytes.NewReader(procBody))
	pCtx.Request.Header.Set("Content-Type", "application/json")
	CreateUpstreamProcurement(pCtx)
	require.Equal(t, http.StatusOK, pRec.Code)

	pVoid := &model.UpstreamProcurement{ChannelId: chDS.Id, ProviderName: "DeepSeek Official", ActualPaidCNY: 100, CreditedFaceCNY: 100}
	require.NoError(t, model.CreateUpstreamProcurement(pVoid))
	_, err := model.VoidUpstreamProcurement(pVoid.Id, 1, "duplicate")
	require.NoError(t, err)

	// Users: 1 admin + 1 normal user.
	admin := model.User{Username: "root_adm", Password: "p", Role: common.RoleRootUser, Status: 1, AffCode: "PL_ADM", Quota: 5000000, PaidQuota: 5000000}
	normal := model.User{Username: "alice_biz", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "PL_BIZ"}
	require.NoError(t, model.DB.Create(&admin).Error)
	require.NoError(t, model.DB.Create(&normal).Error)

	// Normal user cash inflow: ¥180 online topup + ¥20 offline_topup - ¥10 cash_refund = ¥190 net cash in.
	// Plus ¥10 paid redemption -> ¥200 net cash in!
	require.NoError(t, model.DB.Create(&model.TopUp{
		UserId: normal.Id, Amount: 180, Money: 180.0, TradeNo: "PL_T1", Status: common.TopUpStatusSuccess, CompleteTime: common.GetTimestamp(),
	}).Error)
	require.NoError(t, model.CreditPaidQuota(normal.Id, 180*500000))

	rPaid := &model.Redemption{UserId: admin.Id, Name: "r10", Key: "PLPAID12345678901234567890123456", Quota: 10 * 500000, CreatedTime: common.GetTimestamp(), FundType: model.RedemptionFundTypePaid}
	require.NoError(t, rPaid.Insert())
	_, err = model.Redeem(rPaid.Key, normal.Id)
	require.NoError(t, err)

	_, err = model.ApplyWalletAdjustment(model.WalletAdjustmentRequest{
		UserId: normal.Id, OperatorId: admin.Id, OperatorRole: common.RoleRootUser,
		AdjustType: model.WalletAdjustOfflineTopup, DeltaQuota: 20 * 500000, Note: "offline topup",
	})
	require.NoError(t, err)
	_, err = model.ApplyWalletAdjustment(model.WalletAdjustmentRequest{
		UserId: normal.Id, OperatorId: admin.Id, OperatorRole: common.RoleRootUser,
		AdjustType: model.WalletAdjustCashRefund, DeltaQuota: 10 * 500000, Note: "cash refund",
	})
	require.NoError(t, err)

	// Gift grants: ¥50 active gift + ¥10 already expired gift (to verify lazy reclamation + zero P&L drag).
	_, err = model.ApplyWalletAdjustment(model.WalletAdjustmentRequest{
		UserId: normal.Id, OperatorId: admin.Id, OperatorRole: common.RoleRootUser,
		AdjustType: model.WalletAdjustManualGift, DeltaQuota: 50 * 500000, GiftExpireDays: 30, Note: "promo gift",
	})
	require.NoError(t, err)
	expiredGift, err := model.CreditGiftQuota(normal.Id, 10*500000, 1, "manual_gift", "expiring soon")
	require.NoError(t, err)
	require.NoError(t, model.DB.Model(&model.GiftRecord{}).Where("id = ?", expiredGift.Id).Update("expires_at", time.Now().Unix()-60).Error)

	// Business consumption on DeepSeek: ¥150 total (¥30 gift + ¥120 paid under FEFO -> consume ¥30 gift then ¥120 paid?
	// With ¥50 active gift + ¥200 paid, consuming ¥150 via FEFO takes ¥50 gift + ¥100 paid!
	// Let's consume ¥150 total after reclaiming expired ¥10 gift: ¥50 gift + ¥100 paid -> remaining: ¥100 paid, ¥0 gift, or grant ¥60 active gift and consume ¥150?
	// Let's consume ¥150 with base_quota = ¥100 (group_ratio=1.5), actual_cost = ¥90 (cost_ratio=0.9)!
	ded, err := model.ConsumeWalletQuotaForce(normal.Id, 150*500000)
	require.NoError(t, err)
	assert.Equal(t, 50*500000, ded.GiftDeducted)
	assert.Equal(t, 100*500000, ded.PaidDeducted)
	require.NoError(t, model.LOG_DB.Create(&model.Log{
		UserId:          normal.Id,
		Username:        normal.Username,
		CreatedAt:       common.GetTimestamp(),
		Type:            model.LogTypeConsume,
		ChannelId:       chDS.Id,
		TokenName:       "prod",
		ModelName:       "deepseek-chat",
		Quota:           150 * 500000,
		BaseQuota:       100 * 500000,
		ActualCostQuota: 90 * 500000,
		PaidQuotaUsed:   ded.PaidDeducted,
		GiftQuotaUsed:   ded.GiftDeducted,
		CostCategory:    model.LogCostCategoryBusiness,
	}).Error)

	// Free channel (mindra, cost_ratio=0.0) system test log: base=¥10, actual=¥0 (excluded from DeepSeek diff!).
	require.NoError(t, model.LOG_DB.Create(&model.Log{
		UserId:          admin.Id,
		Username:        admin.Username,
		CreatedAt:       common.GetTimestamp(),
		Type:            model.LogTypeConsume,
		ChannelId:       chMindra.Id,
		TokenName:       "Model test",
		ModelName:       "deepseek-chat",
		Quota:           10 * 500000,
		BaseQuota:       10 * 500000,
		ActualCostQuota: 0,
		CostCategory:    model.LogCostCategorySystemTest,
	}).Error)

	// Call GET /api/user/platform/overview.
	ovRec := httptest.NewRecorder()
	ovCtx, _ := gin.CreateTestContext(ovRec)
	ovCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/overview", nil)
	GetPlatformOverview(ovCtx)
	require.Equal(t, http.StatusOK, ovRec.Code)

	var ovResp struct {
		Success bool                   `json:"success"`
		Data    platformOverviewReport `json:"data"`
	}
	require.NoError(t, common.Unmarshal(ovRec.Body.Bytes(), &ovResp))
	require.True(t, ovResp.Success)
	rep := ovResp.Data

	// Layer 1: Cash Flow
	assert.InDelta(t, 180.0, rep.CashFlow.UserTopupCNY, 1e-6)
	assert.InDelta(t, 10.0, rep.CashFlow.RedemptionPaidCNY, 1e-6)
	assert.InDelta(t, 20.0, rep.CashFlow.OfflineTopupCNY, 1e-6)
	assert.InDelta(t, 10.0, rep.CashFlow.CashRefundCNY, 1e-6)
	assert.InDelta(t, 200.0, rep.CashFlow.NetUserCashInCNY, 1e-6)
	assert.InDelta(t, 450.0, rep.CashFlow.UpstreamActualPaidCNY, 1e-6)
	assert.InDelta(t, 500.0, rep.CashFlow.UpstreamCreditedFaceCNY, 1e-6)
	assert.InDelta(t, -250.0, rep.CashFlow.NetCashFlowCNY, 1e-6)

	// Layer 2: P&L (gross = 150 - 90 = 60; net = 100 - 90 - 0 = 10 == 60 - 50 - 0; expired ¥10 gift does NOT drag profit!)
	assert.InDelta(t, 100.0, rep.PnL.BusinessPaidUsedCNY, 1e-6)
	assert.InDelta(t, 50.0, rep.PnL.BusinessGiftUsedCNY, 1e-6)
	assert.InDelta(t, 150.0, rep.PnL.BusinessTotalUsedCNY, 1e-6)
	assert.InDelta(t, 100.0, rep.PnL.BusinessBaseCostCNY, 1e-6)
	assert.InDelta(t, 90.0, rep.PnL.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 60.0, rep.PnL.GrossProfitCNY, 1e-6)
	assert.InDelta(t, 10.0, rep.PnL.RealizedNetProfitCNY, 1e-6)

	// Layer 3: Balance & Liability
	assert.InDelta(t, 100.0, rep.BalanceLiability.UserPaidBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, rep.BalanceLiability.UserGiftBalanceCNY, 1e-6)
	assert.InDelta(t, 60.0, rep.BalanceLiability.GiftGrantedTotalCNY, 1e-6)
	assert.InDelta(t, 50.0, rep.BalanceLiability.GiftUsedTotalCNY, 1e-6)
	assert.InDelta(t, 10.0, rep.BalanceLiability.GiftReclaimedTotalCNY, 1e-6)

	// Reconciliation: DeepSeek supported (face 500 - base 100 = 400 expected == 400 live -> diff 0); mindra excluded!
	assert.True(t, rep.Reconciliation.ReconciliationAvailable)
	assert.Equal(t, 1, rep.Reconciliation.SupportedChannelCount)
	assert.Equal(t, 1, rep.Reconciliation.UnsupportedChannelCount)
	assert.InDelta(t, 400.0, rep.Reconciliation.UpstreamLiveBalanceCNY, 1e-6)
	assert.InDelta(t, 500.0, rep.Reconciliation.SupportedCreditedFaceCNY, 1e-6)
	assert.InDelta(t, 100.0, rep.Reconciliation.SupportedBaseUsedCNY, 1e-6)
	assert.InDelta(t, 400.0, rep.Reconciliation.ExpectedUpstreamBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, rep.Reconciliation.ReconciliationDiffCNY, 1e-6)
	require.Len(t, rep.Reconciliation.UnsupportedChannels, 1)
	assert.Equal(t, "mindra", rep.Reconciliation.UnsupportedChannels[0].ChannelName)

	// All 5 identities MUST pass!
	assert.True(t, rep.LedgerHealth.Healthy, "identities=%+v", rep.LedgerHealth.Identities)
	require.Len(t, rep.LedgerHealth.Identities, 5)
	for _, idCheck := range rep.LedgerHealth.Identities {
		assert.True(t, idCheck.Passed, "identity %s failed: %+v", idCheck.Code, idCheck)
	}

	// Verify GET /api/user/gift/self returns breakdown fields.
	giftRec := httptest.NewRecorder()
	giftCtx, _ := gin.CreateTestContext(giftRec)
	giftCtx.Set("id", normal.Id)
	giftCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/gift/self", nil)
	GetSelfGiftRecords(giftCtx)
	require.Equal(t, http.StatusOK, giftRec.Code)
	var giftResp struct {
		Success bool `json:"success"`
		Data    struct {
			Items []struct {
				Amount          float64 `json:"amount"`
				RemainingAmount float64 `json:"remaining_amount"`
				UsedAmount      float64 `json:"used_amount"`
				ReclaimedAmount float64 `json:"reclaimed_amount"`
				Source          string  `json:"source"`
				Status          string  `json:"status"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(giftRec.Body.Bytes(), &giftResp))
	require.Len(t, giftResp.Data.Items, 2)
	assert.Equal(t, "expired", giftResp.Data.Items[0].Status)
	assert.InDelta(t, 10.0, giftResp.Data.Items[0].ReclaimedAmount, 1e-6)
	assert.Equal(t, "exhausted", giftResp.Data.Items[1].Status)
	assert.InDelta(t, 50.0, giftResp.Data.Items[1].UsedAmount, 1e-6)
}

func TestSystemCostLogIsolationAndLogIndexes(t *testing.T) {
	setupCNYFundsTestDB(t)

	// Verify idempotent migration creates the two composite indexes on logs.
	require.NoError(t, model.LOG_DB.AutoMigrate(&model.Log{}))
	assert.True(t, model.LOG_DB.Migrator().HasIndex(&model.Log{}, "idx_type_created_at_model"))
	assert.True(t, model.LOG_DB.Migrator().HasIndex(&model.Log{}, "idx_user_type_created_at"))

	// Verify buildTestLogOther marks is_system_cost=true.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/channel/test", nil)
	info := &relaycommon.RelayInfo{OriginModelName: "deepseek-chat", ChannelMeta: &relaycommon.ChannelMeta{ChannelId: 1}}
	testOther := buildTestLogOther(c, info, hosttypes.PriceData{}, &dto.Usage{}, nil)
	assert.Equal(t, true, testOther.Snapshot()["is_system_cost"])

	// Seed real consume, Model test, AutoTitle, and error logs.
	now := common.GetTimestamp()
	seedLogs := []model.Log{
		{UserId: 10, Username: "alice", CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "user-key", PromptTokens: 100, CompletionTokens: 50, Quota: 500},
		{UserId: 10, Username: "alice", CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "AutoTitle", PromptTokens: 80, CompletionTokens: 10, Quota: 120},
		{UserId: 10, Username: "alice", CreatedAt: now, Type: model.LogTypeConsume, ModelName: constant.DeepSeekSearchModel, TokenName: "Model test", Quota: 2500, Other: `{"is_system_cost":true,"billing_quantity":1}`},
		{UserId: 10, Username: "alice", CreatedAt: now, Type: model.LogTypeConsume, ModelName: constant.DeepSeekSearchModel, TokenName: "user-key", Quota: 2500, Other: `{"billing_quantity":1}`},
		{UserId: 10, Username: "alice", CreatedAt: now, Type: model.LogTypeError, ModelName: "deepseek-chat", TokenName: "user-key", Quota: 0},
	}
	for i := range seedLogs {
		require.NoError(t, model.LOG_DB.Create(&seedLogs[i]).Error)
	}

	// GetUsageDetail must return only real consume logs (2 rows), excluding Model test, AutoTitle, and error logs.
	detailRec := httptest.NewRecorder()
	detailCtx, _ := gin.CreateTestContext(detailRec)
	detailCtx.Request = httptest.NewRequest(http.MethodGet, "/api/usage/detail?username=alice&days=7", nil)
	GetUsageDetail(detailCtx)
	require.Equal(t, http.StatusOK, detailRec.Code)
	var detailResp struct {
		Data struct {
			Items []struct {
				ModelName string `json:"model_name"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(detailRec.Body.Bytes(), &detailResp))
	assert.Len(t, detailResp.Data.Items, 2)

	// GetToolUsageStats must exclude Model test search call (direct_count == 1, not 2).
	toolRec := httptest.NewRecorder()
	toolCtx, _ := gin.CreateTestContext(toolRec)
	toolCtx.Request = httptest.NewRequest(http.MethodGet, "/api/funds/tools", nil)
	GetToolUsageStats(toolCtx)
	require.Equal(t, http.StatusOK, toolRec.Code)
	var toolResp struct {
		Data struct {
			TotalDirectCount int64 `json:"total_direct_count"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(toolRec.Body.Bytes(), &toolResp))
	assert.Equal(t, int64(1), toolResp.Data.TotalDirectCount)
}

func TestPlatformOverviewNetsTaskRefundLogsAndPreservesAllFiveIdentities(t *testing.T) {
	setupCNYFundsTestDB(t)

	cr80 := 0.8
	dsURL := "https://api.deepseek.com"
	ch := model.Channel{Name: "DeepSeek Task", Type: constant.ChannelTypeDeepSeek, BaseURL: &dsURL, Status: 1, Key: "sk-task", CostRatio: &cr80}
	require.NoError(t, model.DB.Create(&ch).Error)
	probeUpstreamBalanceFunc = func(_ *model.Channel) upstreamBalanceProbeResult {
		v := 95.0 // ¥100 face - ¥5 net base used (¥10 consumed - ¥5 refunded)
		return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &v, Status: "ok"}
	}
	require.NoError(t, model.CreateUpstreamProcurement(&model.UpstreamProcurement{
		ChannelId: ch.Id, ProviderName: ch.Name, ActualPaidCNY: 80.0, CreditedFaceCNY: 100.0,
	}))

	user := model.User{Username: "task_refund_user", Password: "p", Role: common.RoleCommonUser, Status: 1, AffCode: "TRF_1"}
	require.NoError(t, model.DB.Create(&user).Error)

	// Top-up ¥20 paid + ¥4 expiring gift.
	now := common.GetTimestamp()
	require.NoError(t, model.DB.Create(&model.TopUp{
		UserId: user.Id, Amount: 20, Money: 20.0, TradeNo: "TRF_T1", Status: common.TopUpStatusSuccess, CompleteTime: now,
	}).Error)
	require.NoError(t, model.CreditPaidQuota(user.Id, 20*500000))
	giftRec, err := model.CreditGiftQuota(user.Id, 4*500000, 1, "manual_gift", "task gift")
	require.NoError(t, err)

	// 1. Pre-consume Task A (¥10 = 5,000,000, base ¥5, actual ¥4): FEFO takes ¥4 gift + ¥6 paid.
	dedA, err := model.ConsumeWalletQuotaForce(user.Id, 10*500000)
	require.NoError(t, err)
	assert.Equal(t, 4*500000, dedA.GiftDeducted)
	assert.Equal(t, 6*500000, dedA.PaidDeducted)
	require.NoError(t, model.LOG_DB.Create(&model.Log{
		UserId: user.Id, Username: user.Username, CreatedAt: now, Type: model.LogTypeConsume,
		ChannelId: ch.Id, TokenName: "k1", ModelName: "video-gen",
		Quota: 10 * 500000, BaseQuota: 5 * 500000, ActualCostQuota: 4 * 500000,
		PaidQuotaUsed: dedA.PaidDeducted, GiftQuotaUsed: dedA.GiftDeducted,
		CostCategory: model.LogCostCategoryBusiness,
	}).Error)

	// 2. Pre-consume Task B (¥10 = 5,000,000, base ¥5, actual ¥4): takes ¥10 paid.
	dedB, err := model.ConsumeWalletQuotaForce(user.Id, 10*500000)
	require.NoError(t, err)
	assert.Equal(t, 10*500000, dedB.PaidDeducted)
	require.NoError(t, model.LOG_DB.Create(&model.Log{
		UserId: user.Id, Username: user.Username, CreatedAt: now, Type: model.LogTypeConsume,
		ChannelId: ch.Id, TokenName: "k1", ModelName: "video-gen",
		Quota: 10 * 500000, BaseQuota: 5 * 500000, ActualCostQuota: 4 * 500000,
		PaidQuotaUsed: dedB.PaidDeducted, GiftQuotaUsed: 0,
		CostCategory: model.LogCostCategoryBusiness,
	}).Error)

	// 3. Task A fails AFTER its gift batch expired mid-flight -> full refund of ¥10:
	//    paidRef=¥6 restored to paid_quota, giftRef=¥0, expiredReclaimed=¥4 moved to reclaimed_quota!
	require.NoError(t, model.DB.Model(&model.GiftRecord{}).Where("id = ?", giftRec.Id).Update("expires_at", now-60).Error)
	paidRef, giftRef, expiredReclaimed, err := model.RefundWalletQuota(user.Id, 10*500000, &dedA)
	require.NoError(t, err)
	assert.Equal(t, 6*500000, paidRef)
	assert.Equal(t, 0, giftRef)
	assert.Equal(t, 4*500000, expiredReclaimed)
	require.NoError(t, model.LOG_DB.Create(&model.Log{
		UserId: user.Id, Username: user.Username, CreatedAt: now, Type: model.LogTypeRefund,
		ChannelId: ch.Id, TokenName: "k1", ModelName: "video-gen",
		Quota: 10 * 500000, BaseQuota: 5 * 500000, ActualCostQuota: 4 * 500000,
		PaidQuotaUsed: paidRef, GiftQuotaUsed: giftRef,
		CostCategory: model.LogCostCategoryBusiness,
	}).Error)

	// Overview must net Task A's LogTypeRefund out of P&L, reconciliation, and all 5 identities.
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
	rep := resp.Data

	// Net P&L reflects only Task B: total=¥10, paid=¥10, gift=¥0, base=¥5, actual=¥4, gross=¥6, net=¥6.
	assert.InDelta(t, 10.0, rep.PnL.BusinessTotalUsedCNY, 1e-6)
	assert.InDelta(t, 10.0, rep.PnL.BusinessPaidUsedCNY, 1e-6)
	assert.InDelta(t, 0.0, rep.PnL.BusinessGiftUsedCNY, 1e-6)
	assert.InDelta(t, 5.0, rep.PnL.BusinessBaseCostCNY, 1e-6)
	assert.InDelta(t, 4.0, rep.PnL.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 6.0, rep.PnL.GrossProfitCNY, 1e-6)
	assert.InDelta(t, 6.0, rep.PnL.RealizedNetProfitCNY, 1e-6)

	// Reconciliation reflects net base used ¥5 -> expected ¥95 == live ¥95 -> diff ¥0.
	assert.InDelta(t, 5.0, rep.Reconciliation.SupportedBaseUsedCNY, 1e-6)
	assert.InDelta(t, 95.0, rep.Reconciliation.ExpectedUpstreamBalanceCNY, 1e-6)
	assert.InDelta(t, 0.0, rep.Reconciliation.ReconciliationDiffCNY, 1e-6)

	// All 5 identities MUST pass with 0 diff!
	assert.True(t, rep.LedgerHealth.Healthy, "identities=%+v", rep.LedgerHealth.Identities)
	for _, idCheck := range rep.LedgerHealth.Identities {
		assert.True(t, idCheck.Passed, "identity %s failed: %+v", idCheck.Code, idCheck)
		if idCheck.DiffQuota != nil {
			assert.Equal(t, int64(0), *idCheck.DiffQuota, "identity %s non-zero diff", idCheck.Code)
		}
		if idCheck.ViolationCount != nil {
			assert.Equal(t, int64(0), *idCheck.ViolationCount, "identity %s violations", idCheck.Code)
		}
	}
}

func TestProbeUpstreamChannelBalance(t *testing.T) {
	t.Run("parses string and numeric total_balance", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "/user/balance", r.URL.Path)
			assert.Equal(t, "Bearer sk-test", r.Header.Get("Authorization"))
			if r.Header.Get("X-Mode") == "num" {
				_, _ = w.Write([]byte(`{"balance_infos":[{"currency":"CNY","total_balance":88.5}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"balance_infos":[{"currency":"CNY","total_balance":"123.45"}]}`))
		}))
		defer srv.Close()

		base := srv.URL
		ch := &model.Channel{BaseURL: &base, Key: "sk-test"}
		res := defaultProbeUpstreamChannelBalance(ch)
		require.True(t, res.Supported)
		assert.Equal(t, "ok", res.Status)
		require.NotNil(t, res.BalanceCNY)
		assert.InDelta(t, 123.45, *res.BalanceCNY, 1e-6)
	})

	t.Run("distinguishes unsupported 404 from error 401/500", func(t *testing.T) {
		var statusCode int
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(statusCode)
		}))
		defer srv.Close()

		base := srv.URL
		ch := &model.Channel{BaseURL: &base, Key: "sk-test"}

		statusCode = http.StatusNotFound
		res404 := defaultProbeUpstreamChannelBalance(ch)
		assert.False(t, res404.Supported)
		assert.Equal(t, "unsupported", res404.Status)

		statusCode = http.StatusUnauthorized
		res401 := defaultProbeUpstreamChannelBalance(ch)
		assert.False(t, res401.Supported)
		assert.Equal(t, "error", res401.Status)
		assert.Contains(t, res401.Message, "401")

		statusCode = http.StatusBadGateway
		res502 := defaultProbeUpstreamChannelBalance(ch)
		assert.False(t, res502.Supported)
		assert.Equal(t, "error", res502.Status)
		assert.Contains(t, res502.Message, "502")
	})

	t.Run("respects channel setting proxy", func(t *testing.T) {
		var proxiedHits int
		proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			proxiedHits++
			_, _ = w.Write([]byte(`{"balance_infos":[{"currency":"CNY","total_balance":"55.50"}]}`))
		}))
		defer proxySrv.Close()

		// Non-existent upstream host that only succeeds when routed through proxySrv.
		base := "http://unreachable.invalid"
		settingsJSON, err := common.Marshal(map[string]any{"proxy": proxySrv.URL})
		require.NoError(t, err)
		settingStr := string(settingsJSON)
		chWithProxy := &model.Channel{
			BaseURL: &base,
			Key:     "sk-proxy",
			Setting: &settingStr,
		}
		res := defaultProbeUpstreamChannelBalance(chWithProxy)
		require.True(t, res.Supported, "unexpected error: %s", res.Message)
		assert.Equal(t, "ok", res.Status)
		require.NotNil(t, res.BalanceCNY)
		assert.InDelta(t, 55.50, *res.BalanceCNY, 1e-6)
		assert.Equal(t, 1, proxiedHits)
	})
}
