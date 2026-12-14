package controller

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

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
		&model.Model{},
		&model.Vendor{},
	))

	prevDB, prevLogDB := model.DB, model.LOG_DB
	prevRedisEnabled := common.RedisEnabled
	prevQuotaNew := common.QuotaForNewUser
	prevDisplay := operation_setting.GetGeneralSetting().QuotaDisplayType
	prevRate := operation_setting.USDExchangeRate
	model.DB, model.LOG_DB = db, db
	common.RedisEnabled = false
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeCNY
	operation_setting.USDExchangeRate = operation_setting.DefaultUSDToCNYRate
	t.Cleanup(func() {
		model.DB, model.LOG_DB = prevDB, prevLogDB
		common.RedisEnabled = prevRedisEnabled
		common.QuotaForNewUser = prevQuotaNew
		operation_setting.GetGeneralSetting().QuotaDisplayType = prevDisplay
		operation_setting.USDExchangeRate = prevRate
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
				Username string  `json:"username"`
				ToppedUp float64 `json:"topped_up"`
				Gift     float64 `json:"gift"`
				Used     float64 `json:"used"`
				Balance  float64 `json:"balance"`
			} `json:"users"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &fundsResp))
	require.True(t, fundsResp.Success)
	assert.Equal(t, "CNY", fundsResp.Data.BaseCurrency)
	require.Len(t, fundsResp.Data.Users, 1)
	got := fundsResp.Data.Users[0]
	assert.Equal(t, 10.00, got.ToppedUp)
	assert.Equal(t, 5.00, got.Gift)
	assert.InDelta(t, expectedUsedCNY, got.Used, 1e-6)
	assert.InDelta(t, expectedRemainCNY, got.Balance, 1e-6)
	assert.InDelta(t, got.ToppedUp+got.Gift-got.Used, got.Balance, 0.011)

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
	u1 := model.User{Username: "alpha", Password: "p", Role: 1, Status: 1, Phone: &phone1, AffCode: "AFF1", Quota: 1000000, UsedQuota: 500000, CreatedAt: 1700000100}  // bal ¥2, used ¥1, total ¥3
	u2 := model.User{Username: "beta", Password: "p", Role: 1, Status: 1, Phone: &phone2, AffCode: "AFF2", Quota: 5000000, UsedQuota: 2000000, CreatedAt: 1700000300}  // bal ¥10, used ¥4, total ¥14
	u3 := model.User{Username: "gamma", Password: "p", Role: 1, Status: 1, Phone: &phone3, AffCode: "AFF3", Quota: 2500000, UsedQuota: 1000000, CreatedAt: 1700000200} // bal ¥5, used ¥2, total ¥7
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

	// Pencil edit gift: add exact ¥10.00 -> must write exact 5,000,000 CNY quota (NOT ~36.5M or 684k).
	body, err := common.Marshal(map[string]any{"user_id": u1.Id, "amount": 10.0})
	require.NoError(t, err)
	addRec := httptest.NewRecorder()
	addCtx, _ := gin.CreateTestContext(addRec)
	addCtx.Request = httptest.NewRequest(http.MethodPost, "/api/user/quota/add", bytes.NewReader(body))
	addCtx.Request.Header.Set("Content-Type", "application/json")
	AddUserQuota(addCtx)
	require.Equal(t, http.StatusOK, addRec.Code)

	var refreshed model.User
	require.NoError(t, model.DB.First(&refreshed, u1.Id).Error)
	assert.Equal(t, 1000000+5000000, refreshed.Quota)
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
