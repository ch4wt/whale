package controller

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func callLiteUsageStats(t *testing.T, query string) usageStatsResponse {
	t.Helper()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/usage/stats?"+query, nil)
	GetLiteUsageStats(c)
	require.Equal(t, http.StatusOK, rec.Code)

	var envelope struct {
		Success bool               `json:"success"`
		Data    usageStatsResponse `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &envelope))
	require.True(t, envelope.Success)
	return envelope.Data
}

func TestLiteUsageStatsReconciliationAndSystemToggle(t *testing.T) {
	setupCNYFundsTestDB(t)

	// Users: 2 active regular users, 1 disabled user, 1 soft-deleted user with logs,
	// 1 soft-deleted user without logs, 1 admin (role=10), 1 root (role=100).
	uAlice := model.User{Username: "alice", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_ALICE", UsedQuota: 6520 + 2500}
	uBob := model.User{Username: "bob", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusDisabled, AffCode: "AFF_BOB", UsedQuota: 5000}
	uDeletedWithLog := model.User{Username: "gone_user", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_GONE", UsedQuota: 3000}
	uDeletedNoLog := model.User{Username: "never_called", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_NEVER"}
	uAdmin := model.User{Username: "ops_admin", Password: "p", Role: common.RoleAdminUser, Status: common.UserStatusEnabled, AffCode: "AFF_ADMIN", UsedQuota: 10000}
	uRoot := model.User{Username: "root_admin", Password: "p", Role: common.RoleRootUser, Status: common.UserStatusEnabled, AffCode: "AFF_ROOT", UsedQuota: 20000}

	for _, u := range []*model.User{&uAlice, &uBob, &uDeletedWithLog, &uDeletedNoLog, &uAdmin, &uRoot} {
		require.NoError(t, model.DB.Create(u).Error)
	}
	require.NoError(t, model.DB.Delete(&uDeletedWithLog).Error)
	require.NoError(t, model.DB.Delete(&uDeletedNoLog).Error)

	require.NoError(t, model.DB.Create(&model.Channel{
		Name:   "ds-main",
		Type:   constant.ChannelTypeDeepSeek,
		Status: common.ChannelStatusEnabled,
		Key:    "sk-test",
		Models: "deepseek-flash,deepseek-search",
	}).Error)

	now := time.Now().In(shanghaiLocation).Unix()
	logs := []model.Log{
		// Alice: deepseek-flash (1520 LLM + 5000 server-tool-search) + deepseek-search (2500) + 1 error
		{UserId: uAlice.Id, Username: uAlice.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "prod", Quota: 6520, PromptTokens: 1000, CompletionTokens: 200, Other: `{"cache_tokens":400,"group_ratio":1,"tool_surcharges":[{"name":"deepseek_search","count":2,"price":5,"source":"server"}]}`},
		{UserId: uAlice.Id, Username: uAlice.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-search", TokenName: "prod", Quota: 2500, Other: `{"billing_quantity":1,"billing_unit":"per_1k_requests","billing_quantity_unit":"request"}`},
		{UserId: uAlice.Id, Username: uAlice.Username, CreatedAt: now, Type: model.LogTypeError, ModelName: "deepseek-flash", TokenName: "prod", Quota: 99999}, // error quota must NEVER count
		// Bob (disabled): 5000
		{UserId: uBob.Id, Username: uBob.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "bob-key", Quota: 5000, PromptTokens: 500, CompletionTokens: 100},
		// Soft-deleted user with log: 3000
		{UserId: uDeletedWithLog.Id, Username: uDeletedWithLog.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "old-key", Quota: 3000, PromptTokens: 300, CompletionTokens: 50},
		// Excluded in business revenue mode:
		{UserId: uAlice.Id, Username: uAlice.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "AutoTitle", Quota: 1200, PromptTokens: 100, CompletionTokens: 10},
		{UserId: uRoot.Id, Username: uRoot.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "Model test", Quota: 4000, PromptTokens: 200, CompletionTokens: 20, Other: `{"is_system_cost":true}`},
		{UserId: uAdmin.Id, Username: uAdmin.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "admin-key", Quota: 10000, PromptTokens: 500, CompletionTokens: 100},
		{UserId: uRoot.Id, Username: uRoot.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "root-key", Quota: 16000, PromptTokens: 800, CompletionTokens: 200},
		{UserId: 0, Username: "anonymous", CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-flash", TokenName: "sys", Quota: 800, PromptTokens: 50, CompletionTokens: 10},
	}
	for i := range logs {
		require.NoError(t, model.LOG_DB.Create(&logs[i]).Error)
	}

	// 1. Business revenue mode (include_system=false, range=all):
	bizStats := callLiteUsageStats(t, "range=all&include_system=false")
	assert.False(t, bizStats.Meta.IncludeSystem)
	assert.Equal(t, int64(6520+2500+5000+3000), bizStats.Summary.TotalQuota)
	assert.InDelta(t, toCNY(float64(6520+2500+5000+3000)), bizStats.Summary.TotalCostCNY, 1e-9)
	assert.Equal(t, int64(4), bizStats.Summary.TotalCalls) // 2 alice + 1 bob + 1 deleted
	assert.Equal(t, int64(1), bizStats.Summary.FailedCalls)
	require.NotNil(t, bizStats.Summary.SuccessRate)
	assert.InDelta(t, 0.8, *bizStats.Summary.SuccessRate, 1e-9)

	// Reconcile against GetPlatformOverview.user_used (which excludes deleted users in users table,
	// so test active-user reconciliation via GetFundsOverview and platform overview).
	// Also test when no deleted users have extra used_quota, or compare directly with active users:
	fundsRec := httptest.NewRecorder()
	fundsCtx, _ := gin.CreateTestContext(fundsRec)
	fundsCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/funds/overview", nil)
	GetFundsOverview(fundsCtx)
	require.Equal(t, http.StatusOK, fundsRec.Code)
	var fundsResp struct {
		Data struct {
			Users []struct {
				Id           int     `json:"id"`
				Used         float64 `json:"used"`
				ApiCallCount int64   `json:"api_call_count"`
			} `json:"users"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(fundsRec.Body.Bytes(), &fundsResp))
	var fundsUsedSum float64
	var fundsCallSum int64
	for _, u := range fundsResp.Data.Users {
		fundsUsedSum += u.Used
		fundsCallSum += u.ApiCallCount
	}
	// Active regular users (alice + bob) = 6520+2500+5000 = 14020 quota -> ¥0.03 (0.02804 -> 0.03), 3 calls.
	assert.Equal(t, int64(3), fundsCallSum)
	activeStats := callLiteUsageStats(t, fmt.Sprintf("range=all&user_ids=%d,%d", uAlice.Id, uBob.Id))
	assert.InDelta(t, fundsUsedSum, activeStats.Summary.TotalCostCNY, 0.01)
	assert.Equal(t, fundsCallSum, activeStats.Summary.TotalCalls)

	platRec := httptest.NewRecorder()
	platCtx, _ := gin.CreateTestContext(platRec)
	platCtx.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/overview", nil)
	GetPlatformOverview(platCtx)
	require.Equal(t, http.StatusOK, platRec.Code)
	var platResp struct {
		Data struct {
			UserUsed float64 `json:"user_used"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(platRec.Body.Bytes(), &platResp))
	assert.InDelta(t, platResp.Data.UserUsed, activeStats.Summary.TotalCostCNY, 0.01)

	// Verify filter_options.users in business mode:
	// includes alice, bob (is_disabled=true), gone_user (is_deleted=true, label has （已删除）);
	// excludes never_called, ops_admin, root_admin, system.
	userKeysBiz := make(map[string]usageUserFilterOption)
	for _, u := range bizStats.FilterOptions.Users {
		userKeysBiz[u.Key] = u
	}
	assert.Contains(t, userKeysBiz, fmt.Sprintf("%d", uAlice.Id))
	assert.Contains(t, userKeysBiz, fmt.Sprintf("%d", uBob.Id))
	assert.True(t, userKeysBiz[fmt.Sprintf("%d", uBob.Id)].IsDisabled)
	assert.Contains(t, userKeysBiz, fmt.Sprintf("%d", uDeletedWithLog.Id))
	assert.True(t, userKeysBiz[fmt.Sprintf("%d", uDeletedWithLog.Id)].IsDeleted)
	assert.Contains(t, userKeysBiz[fmt.Sprintf("%d", uDeletedWithLog.Id)].Label, "（已删除）")
	assert.NotContains(t, userKeysBiz, fmt.Sprintf("%d", uDeletedNoLog.Id))
	assert.NotContains(t, userKeysBiz, fmt.Sprintf("%d", uAdmin.Id))
	assert.NotContains(t, userKeysBiz, fmt.Sprintf("%d", uRoot.Id))
	assert.NotContains(t, userKeysBiz, "system")

	// 2. Upstream reconciliation mode (include_system=true):
	sysStats := callLiteUsageStats(t, "range=all&include_system=true")
	assert.True(t, sysStats.Meta.IncludeSystem)
	expectedSysQuota := int64(6520 + 2500 + 5000 + 3000 + 1200 + 4000 + 10000 + 16000 + 800)
	assert.Equal(t, expectedSysQuota, sysStats.Summary.TotalQuota)
	assert.Equal(t, int64(9), sysStats.Summary.TotalCalls)

	userKeysSys := make(map[string]usageUserFilterOption)
	for _, u := range sysStats.FilterOptions.Users {
		userKeysSys[u.Key] = u
	}
	assert.Contains(t, userKeysSys, "system")
	assert.True(t, userKeysSys["system"].IsSystem)
	assert.Equal(t, "系统调用", userKeysSys["system"].Username)
	assert.Contains(t, userKeysSys, fmt.Sprintf("%d", uAdmin.Id))
	assert.Contains(t, userKeysSys, fmt.Sprintf("%d", uRoot.Id))

	// Filtering by BOTH root_admin ID AND "system" must NOT double-count root's Model test log (4000)!
	rootAndSys := callLiteUsageStats(t, fmt.Sprintf("range=all&include_system=true&user_ids=%d,system", uRoot.Id))
	// Matches: alice AutoTitle (1200) + root Model test (4000) + root-key (16000) + unattributed (800) = 22000, 4 calls.
	assert.Equal(t, int64(1200+4000+16000+800), rootAndSys.Summary.TotalQuota)
	assert.Equal(t, int64(4), rootAndSys.Summary.TotalCalls)

	// Filtering by soft-deleted user ID returns their historical logs cleanly.
	delStats := callLiteUsageStats(t, fmt.Sprintf("range=all&user_ids=%d", uDeletedWithLog.Id))
	assert.Equal(t, int64(3000), delStats.Summary.TotalQuota)
	assert.Equal(t, int64(1), delStats.Summary.TotalCalls)

	// Unconfigured builtin gpt-6-astra must NOT appear in api_details.
	for _, d := range bizStats.ApiDetails {
		assert.NotEqual(t, "gpt-6-astra", d.ApiID)
	}
}

func TestLiteUsageStatsTokenSemanticsMeteredFallbackAndServerTools(t *testing.T) {
	setupCNYFundsTestDB(t)

	user := model.User{Username: "token_tester", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled}
	require.NoError(t, model.DB.Create(&user).Error)

	require.NoError(t, model.DB.Create(&model.Channel{
		Name:   "multi-channel",
		Type:   constant.ChannelTypeDeepSeek,
		Status: common.ChannelStatusEnabled,
		Key:    "sk-test",
		Models: "deepseek-flash,claude-sonnet-4,deepseek-asr,deepseek-tts,deepseek-files-ocr,deepseek-search,custom-video-gen,custom-tool-v1",
	}).Error)
	require.NoError(t, model.DB.Create(&model.Model{
		ModelName: "custom-model-in-table",
		NameRule:  model.NameRuleExact,
		Status:    1,
	}).Error)

	// Use explicit Shanghai timestamp: 2026-12-14 00:30:00 +08:00 (which is 2026-12-13 16:30:00 UTC!)
	tsSH := time.Date(2026, 12, 14, 0, 30, 0, 0, shanghaiLocation).Unix()

	seed := []model.Log{
		// OpenAI semantic LLM with 2 server-side deepseek_search + reasoning_tokens:
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "deepseek-flash", TokenName: "k1", Quota: 6520,
			PromptTokens: 1000, CompletionTokens: 300,
			Other: `{"cache_tokens":400,"reasoning_tokens":100,"group_ratio":1,"tool_surcharges":[{"name":"deepseek_search","count":2,"price":5,"source":"server"}]}`,
		},
		// Anthropic semantic LLM (usage_semantic="anthropic") with cache_write_tokens:
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "claude-sonnet-4", TokenName: "k1", Quota: 10000,
			PromptTokens: 200, CompletionTokens: 150,
			Other: `{"usage_semantic":"anthropic","cache_tokens":500,"cache_write_tokens":100,"reasoning_tokens":50}`,
		},
		// Legacy Anthropic semantic (claude=true, split 5m+1h fallback):
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH + 3600, Type: model.LogTypeConsume,
			ModelName: "claude-sonnet-4", TokenName: "k1", Quota: 5000,
			PromptTokens: 100, CompletionTokens: 50,
			Other: `{"claude":true,"cache_tokens":200,"cache_creation_tokens_5m":40,"cache_creation_tokens_1h":60}`,
		},
		// Legacy ASR without billing_quantity (puts 120 seconds into prompt_tokens — MUST NOT pollute global tokens!):
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "deepseek-asr", TokenName: "k1", Quota: 1000, PromptTokens: 120,
		},
		// Legacy TTS without billing_quantity (puts 5000 chars into prompt_tokens):
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "deepseek-tts", TokenName: "k1", Quota: 2000, PromptTokens: 5000,
		},
		// Legacy OCR without billing_quantity (puts 15 pages into prompt_tokens):
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "deepseek-files-ocr", TokenName: "k1", Quota: 300, PromptTokens: 15,
		},
		// Direct search without billing_quantity -> fallback 1 request:
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "deepseek-search", TokenName: "k1", Quota: 2500,
		},
		// Brand-new zero-hardcoding custom metered API + custom server tool surcharge:
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "custom-video-gen", TokenName: "k1", Quota: 50000,
			Other: `{"billing_unit":"per_video_minute","billing_quantity":4.5,"billing_quantity_unit":"分钟","group_ratio":1,"tool_surcharges":[{"name":"code_interpreter","count":3,"price":20,"source":"server"}]}`,
		},
		// Brand-new custom request tool with billing_quantity=2:
		{
			UserId: user.Id, Username: user.Username, CreatedAt: tsSH, Type: model.LogTypeConsume,
			ModelName: "custom-tool-v1", TokenName: "k1", Quota: 4000,
			Other: `{"billing_unit":"per_1k_requests","billing_quantity":2,"billing_quantity_unit":"request"}`,
		},
	}
	for i := range seed {
		require.NoError(t, model.LOG_DB.Create(&seed[i]).Error)
	}

	// Single-day custom query on 2026-12-14 (Asia/Shanghai) -> 24 hourly buckets!
	stats := callLiteUsageStats(t, "range=custom&start_date=2026-12-14&end_date=2026-12-14")
	assert.Equal(t, "hour", stats.Meta.Granularity)
	assert.Len(t, stats.CostTrend.Buckets, 24)
	assert.Equal(t, "00:00", stats.CostTrend.Buckets[0])
	assert.Equal(t, "23:00", stats.CostTrend.Buckets[23])

	// Verify 3-segment identity & non-pollution by ASR/TTS/OCR:
	// OpenAI flash: hit=400, miss=600, out=300, reason=100, total=1300
	// Claude #1: hit=500, miss=200+100=300, cw=100, out=150, reason=50, total=950
	// Claude #2: hit=200, miss=100+100=200, cw=100, out=50, total=450
	assert.Equal(t, int64(400+500+200), stats.Summary.InputCacheHitTokens)
	assert.Equal(t, int64(600+300+200), stats.Summary.InputCacheMissTokens)
	assert.Equal(t, int64(200), stats.Summary.CacheWriteTokens)
	assert.Equal(t, int64(300+150+50), stats.Summary.OutputTokens)
	assert.Equal(t, int64(150), stats.Summary.ReasoningTokens)
	assert.Equal(t, int64(1300+950+450), stats.Summary.TotalTokens)
	assert.Equal(t,
		stats.Summary.InputCacheHitTokens+stats.Summary.InputCacheMissTokens+stats.Summary.OutputTokens,
		stats.Summary.TotalTokens,
	)
	require.NotNil(t, stats.Summary.CacheHitRate)
	assert.InDelta(t, float64(1100)/float64(2200), *stats.Summary.CacheHitRate, 1e-9)

	// Verify total quota reconciliation & non-double-counting of server-tool surcharges:
	expectedTotalQuota := int64(6520 + 10000 + 5000 + 1000 + 2000 + 300 + 2500 + 50000 + 4000)
	assert.Equal(t, expectedTotalQuota, stats.Summary.TotalQuota)
	assert.Equal(t, int64(9), stats.Summary.TotalCalls)

	byAPI := make(map[string]usageApiDetailItem, len(stats.ApiDetails))
	var sumAPIQuota int64
	for _, item := range stats.ApiDetails {
		byAPI[item.ApiID] = item
		sumAPIQuota += int64(common.QuotaRound(item.TotalCostCNYExact * perYuanQuota()))
		// 3-segment identity on every token api_detail and every bucket:
		if item.BillingUnitType == "token" {
			assert.Equal(t, item.InputCacheHitTokens+item.InputCacheMissTokens+item.OutputTokens, item.TotalTokens)
			for _, pt := range item.TimeSeries {
				assert.Equal(t, pt.InputCacheHitTokens+pt.InputCacheMissTokens+pt.OutputTokens, pt.TotalTokens)
			}
		}
	}
	assert.Equal(t, expectedTotalQuota, sumAPIQuota)

	// Check deepseek-flash vs server-tool-search split:
	// 2x deepseek_search @ ¥5/1K = 5000 quota; flash parent = 6520 - 5000 = 1520 quota.
	assert.InDelta(t, toCNYExact(1520), byAPI["deepseek-flash"].TotalCostCNYExact, 1e-9)
	assert.Equal(t, "server_tool", byAPI["server-tool-search"].Category)
	assert.Equal(t, "request", byAPI["server-tool-search"].BillingUnitType)
	assert.Equal(t, int64(2), byAPI["server-tool-search"].TotalCalls)
	assert.InDelta(t, toCNYExact(5000), byAPI["server-tool-search"].TotalCostCNYExact, 1e-9)

	// Check custom-video-gen vs server-tool-code_interpreter split:
	// 3x code_interpreter @ ¥20/1K = 3/1000 * 20 * 500000 = 30000 quota; video parent = 50000 - 30000 = 20000.
	assert.Equal(t, "metered", byAPI["custom-video-gen"].BillingUnitType)
	assert.Equal(t, "计费用量", byAPI["custom-video-gen"].SecondaryMetricLabel)
	assert.Equal(t, "分钟", byAPI["custom-video-gen"].SecondaryMetricUnit)
	assert.InDelta(t, 4.5, byAPI["custom-video-gen"].SecondaryTotal, 1e-9)
	assert.InDelta(t, toCNYExact(20000), byAPI["custom-video-gen"].TotalCostCNYExact, 1e-9)

	assert.Equal(t, "server_tool", byAPI["server-tool-code_interpreter"].Category)
	assert.Equal(t, "request", byAPI["server-tool-code_interpreter"].BillingUnitType)
	assert.Equal(t, int64(3), byAPI["server-tool-code_interpreter"].TotalCalls)
	assert.InDelta(t, toCNYExact(30000), byAPI["server-tool-code_interpreter"].TotalCostCNYExact, 1e-9)

	// Legacy metered fallbacks:
	assert.Equal(t, "metered", byAPI["deepseek-asr"].BillingUnitType)
	assert.Equal(t, "秒", byAPI["deepseek-asr"].SecondaryMetricUnit)
	assert.InDelta(t, 120, byAPI["deepseek-asr"].SecondaryTotal, 1e-9)

	assert.Equal(t, "metered", byAPI["deepseek-tts"].BillingUnitType)
	assert.Equal(t, "字符", byAPI["deepseek-tts"].SecondaryMetricUnit)
	assert.InDelta(t, 5000, byAPI["deepseek-tts"].SecondaryTotal, 1e-9)

	assert.Equal(t, "metered", byAPI["deepseek-files-ocr"].BillingUnitType)
	assert.Equal(t, "页", byAPI["deepseek-files-ocr"].SecondaryMetricUnit)
	assert.InDelta(t, 15, byAPI["deepseek-files-ocr"].SecondaryTotal, 1e-9)

	assert.Equal(t, "request", byAPI["deepseek-search"].BillingUnitType)
	assert.InDelta(t, 1, byAPI["deepseek-search"].SecondaryTotal, 1e-9)

	assert.Equal(t, "request", byAPI["custom-tool-v1"].BillingUnitType)
	assert.InDelta(t, 2, byAPI["custom-tool-v1"].SecondaryTotal, 1e-9)

	// Zero-call model from models table and DeepSeek server-tool-fetch from DeepSeek channel
	// must be discovered automatically with 0 calls.
	assert.Contains(t, byAPI, "custom-model-in-table")
	assert.Equal(t, int64(0), byAPI["custom-model-in-table"].TotalCalls)
	assert.Contains(t, byAPI, "server-tool-fetch")
	assert.Equal(t, "server_tool", byAPI["server-tool-fetch"].Category)
	assert.Equal(t, int64(0), byAPI["server-tool-fetch"].TotalCalls)

	// Filtering ONLY server-tool-search: summary.total_calls == 2, total_quota == 5000.
	serverOnly := callLiteUsageStats(t, "range=custom&start_date=2026-12-14&end_date=2026-12-14&api_ids=server-tool-search")
	assert.Equal(t, int64(2), serverOnly.Summary.TotalCalls)
	assert.Equal(t, int64(5000), serverOnly.Summary.TotalQuota)
	assert.Equal(t, int64(0), serverOnly.Summary.TotalTokens)
}

func TestLiteUsageStatsTop8OthersAndCSVExport(t *testing.T) {
	setupCNYFundsTestDB(t)

	now := time.Now().In(shanghaiLocation).Unix()
	// Create 10 users, including one with CSV formula-injection username.
	var users []model.User
	for i := range 10 {
		uname := fmt.Sprintf("user_%02d", i)
		if i == 0 {
			uname = "=HYPERLINK(\"http://evil\",\"bad\")"
		}
		u := model.User{Username: uname, Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: fmt.Sprintf("AFF_TOP_%d", i)}
		require.NoError(t, model.DB.Create(&u).Error)
		users = append(users, u)
		require.NoError(t, model.LOG_DB.Create(&model.Log{
			UserId:           u.Id,
			Username:         u.Username,
			CreatedAt:        now,
			Type:             model.LogTypeConsume,
			ModelName:        "deepseek-chat",
			TokenName:        "k",
			Quota:            (10 - i) * 1000,
			PromptTokens:     100,
			CompletionTokens: 20,
		}).Error)
	}

	stats := callLiteUsageStats(t, "range=today")
	require.Len(t, stats.CostTrend.ByUser.Series, 9) // 8 top users + 1 others
	others := stats.CostTrend.ByUser.Series[8]
	assert.Equal(t, "others", others.Key)
	assert.True(t, others.IsOthers)
	assert.Equal(t, "其他（Others）", others.Label)
	// Bottom 2 users had quota 2000 + 1000 = 3000 -> ¥0.006 exact
	assert.InDelta(t, toCNYExact(3000), others.TotalCostCNYExact, 1e-9)

	// Export CSV and verify BOM, headers, and formula injection guard.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/usage/export?range=today", nil)
	ExportLiteUsageStats(c)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "text/csv; charset=utf-8", rec.Header().Get("Content-Type"))
	assert.Contains(t, rec.Header().Get("Content-Disposition"), `attachment; filename="api-usage-`)
	raw := rec.Body.Bytes()
	require.True(t, bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))

	reader := csv.NewReader(bytes.NewReader(raw[3:]))
	records, err := reader.ReadAll()
	require.NoError(t, err)
	require.Len(t, records, 11) // 1 header + 10 rows
	assert.Equal(t, []string{
		"日期/时段", "调用类型", "分类", "用户ID", "用户名", "用户状态",
		"成功次数", "失败次数", "命中缓存输入Tokens", "未命中缓存输入Tokens",
		"缓存写入Tokens", "输出Tokens", "思考Tokens(含于输出)", "总Tokens",
		"副计量数值", "副计量单位", "消费金额(CNY)", "计费口径", "上游实际成本(CNY)",
	}, records[0])

	foundSanitized := false
	for _, row := range records[1:] {
		if strings.Contains(row[4], "HYPERLINK") {
			assert.True(t, strings.HasPrefix(row[4], "'="))
			foundSanitized = true
		}
	}
	assert.True(t, foundSanitized)
}

func TestLiteAdminFundsOverviewAPICallCountAndSeparateLogDB(t *testing.T) {
	setupCNYFundsTestDB(t)

	u1 := model.User{Username: "u_one", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_U1"}
	u2 := model.User{Username: "u_two", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_U2"}
	u3 := model.User{Username: "u_three", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "AFF_U3"}
	for _, u := range []*model.User{&u1, &u2, &u3} {
		require.NoError(t, model.DB.Create(u).Error)
	}

	seedLogs := func(logDB *gorm.DB) {
		now := common.GetTimestamp()
		entries := []model.Log{
			// u1: 1 valid consume + 1 Model test (excluded) + 1 Error (excluded)
			{UserId: u1.Id, Username: u1.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k1"},
			{UserId: u1.Id, Username: u1.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "Model test", Other: `{"is_system_cost":true}`},
			{UserId: u1.Id, Username: u1.Username, CreatedAt: now, Type: model.LogTypeError, ModelName: "deepseek-chat", TokenName: "k1"},
			// u2: 3 valid consume
			{UserId: u2.Id, Username: u2.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k2"},
			{UserId: u2.Id, Username: u2.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k2"},
			{UserId: u2.Id, Username: u2.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k2"},
			// u3: 2 valid consume + 1 AutoTitle (excluded)
			{UserId: u3.Id, Username: u3.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k3"},
			{UserId: u3.Id, Username: u3.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "k3"},
			{UserId: u3.Id, Username: u3.Username, CreatedAt: now, Type: model.LogTypeConsume, ModelName: "deepseek-chat", TokenName: "AutoTitle"},
		}
		for i := range entries {
			require.NoError(t, logDB.Create(&entries[i]).Error)
		}
	}

	assertOrder := func(label string) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/user/funds/overview?sort_by=api_calls&sort_order=desc&p=1&page_size=2", nil)
		GetFundsOverview(c)
		require.Equal(t, http.StatusOK, rec.Code, label)
		var resp struct {
			Data struct {
				Total int64 `json:"total"`
				Users []struct {
					Username     string `json:"username"`
					ApiCallCount int64  `json:"api_call_count"`
				} `json:"users"`
			} `json:"data"`
		}
		require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &resp))
		assert.Equal(t, int64(3), resp.Data.Total, label)
		require.Len(t, resp.Data.Users, 2, label)
		assert.Equal(t, "u_two", resp.Data.Users[0].Username, label)
		assert.Equal(t, int64(3), resp.Data.Users[0].ApiCallCount, label)
		assert.Equal(t, "u_three", resp.Data.Users[1].Username, label)
		assert.Equal(t, int64(2), resp.Data.Users[1].ApiCallCount, label)
	}

	// 1. Same DB (LOG_DB == DB):
	seedLogs(model.LOG_DB)
	assertOrder("same_db")

	// 2. Separate LOG_DB != DB:
	separateLogDB, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, separateLogDB.AutoMigrate(&model.Log{}))
	prevLogDB := model.LOG_DB
	model.LOG_DB = separateLogDB
	defer func() { model.LOG_DB = prevLogDB }()
	seedLogs(separateLogDB)
	assertOrder("separate_log_db")
}

func TestLiteUsageStatsCostModeAndBreakdowns(t *testing.T) {
	setupCNYFundsTestDB(t)

	uBiz := model.User{Username: "biz_u", Password: "p", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, AffCode: "CM_BIZ"}
	uAdm := model.User{Username: "adm_u", Password: "p", Role: common.RoleAdminUser, Status: common.UserStatusEnabled, AffCode: "CM_ADM"}
	require.NoError(t, model.DB.Create(&uBiz).Error)
	require.NoError(t, model.DB.Create(&uAdm).Error)

	cr80 := 0.8
	crZero := 0.0
	chPaid := model.Channel{Name: "ds-80", Type: constant.ChannelTypeDeepSeek, Status: 1, Key: "sk-1", Models: "deepseek-chat", CostRatio: &cr80}
	chFree := model.Channel{Name: "mindra-free", Type: constant.ChannelTypeDeepSeek, Status: 1, Key: "sk-2", Models: "deepseek-chat", CostRatio: &crZero}
	require.NoError(t, model.DB.Create(&chPaid).Error)
	require.NoError(t, model.DB.Create(&chFree).Error)

	now := time.Now().In(shanghaiLocation).Unix()
	logs := []model.Log{
		// Business log on 0.8 channel: pricing=¥2.00 (1,000,000), base=¥1.00 (500,000), actual=¥0.80 (400,000)
		// Paid=¥1.50 (750,000), Gift=¥0.50 (250,000), includes 2 server-side deepseek_search (@¥5/1K * group_ratio 2 = ¥0.02 = 10,000 pricing quota).
		{
			UserId: uBiz.Id, Username: uBiz.Username, CreatedAt: now, Type: model.LogTypeConsume,
			ChannelId: chPaid.Id, ModelName: "deepseek-chat", TokenName: "prod",
			Quota: 1000000, BaseQuota: 500000, ActualCostQuota: 400000,
			PaidQuotaUsed: 750000, GiftQuotaUsed: 250000, CostCategory: model.LogCostCategoryBusiness,
			PromptTokens: 1000, CompletionTokens: 200,
			Other: `{"group_ratio":2,"tool_surcharges":[{"name":"deepseek_search","count":2,"price":5,"source":"server"}]}`,
		},
		// Business log on free channel (cost_ratio=0.0): pricing=¥1.00 (500,000), base=¥0.50 (250,000), actual=¥0 (0)!
		{
			UserId: uBiz.Id, Username: uBiz.Username, CreatedAt: now, Type: model.LogTypeConsume,
			ChannelId: chFree.Id, ModelName: "deepseek-chat", TokenName: "prod",
			Quota: 500000, BaseQuota: 250000, ActualCostQuota: 0,
			PaidQuotaUsed: 500000, GiftQuotaUsed: 0, CostCategory: model.LogCostCategoryBusiness,
			PromptTokens: 500, CompletionTokens: 100,
		},
		// Admin internal log on 0.8 channel: pricing=¥0.50 (250,000), base=¥0.50 (250,000), actual=¥0.40 (200,000).
		{
			UserId: uAdm.Id, Username: uAdm.Username, CreatedAt: now, Type: model.LogTypeConsume,
			ChannelId: chPaid.Id, ModelName: "deepseek-chat", TokenName: "admin-key",
			Quota: 250000, BaseQuota: 250000, ActualCostQuota: 200000,
			PaidQuotaUsed: 250000, GiftQuotaUsed: 0, CostCategory: model.LogCostCategoryInternalAdmin,
			PromptTokens: 200, CompletionTokens: 50,
		},
		// System test log on 0.8 channel: pricing=¥0.25 (125,000), base=¥0.25 (125,000), actual=¥0.20 (100,000).
		{
			UserId: uAdm.Id, Username: uAdm.Username, CreatedAt: now, Type: model.LogTypeConsume,
			ChannelId: chPaid.Id, ModelName: "deepseek-chat", TokenName: "Model test",
			Quota: 125000, BaseQuota: 125000, ActualCostQuota: 100000,
			PaidQuotaUsed: 0, GiftQuotaUsed: 0, CostCategory: model.LogCostCategorySystemTest,
			PromptTokens: 100, CompletionTokens: 20,
			Other: `{"is_system_cost":true}`,
		},
	}
	for i := range logs {
		require.NoError(t, model.LOG_DB.Create(&logs[i]).Error)
	}

	// 1. Default pricing mode (include_system=false):
	pricingStats := callLiteUsageStats(t, "range=today&cost_mode=pricing")
	assert.Equal(t, "pricing", pricingStats.Meta.CostMode)
	assert.InDelta(t, 3.00, pricingStats.Summary.TotalCostCNY, 1e-6)
	assert.InDelta(t, 3.00, pricingStats.Summary.PricingTotalCNY, 1e-6)
	assert.InDelta(t, 0.80, pricingStats.Summary.ActualCostTotalCNY, 1e-6)
	assert.InDelta(t, 1.50, pricingStats.Summary.BaseCostTotalCNY, 1e-6)
	assert.InDelta(t, 2.50, pricingStats.Summary.PaidUsedCNY, 1e-6)
	assert.InDelta(t, 0.50, pricingStats.Summary.GiftUsedCNY, 1e-6)
	assert.InDelta(t, 0.80, pricingStats.Summary.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 0.00, pricingStats.Summary.InternalActualCostCNY, 1e-6)

	// 2. Cost mode with include_system=true:
	// Business actual cost = ¥0.80 (400,000) + ¥0 (free channel) = ¥0.80
	// Internal actual cost = ¥0.40 (admin) + ¥0.20 (Model test) = ¥0.60
	// Total actual cost = ¥1.40 (700,000)
	costStats := callLiteUsageStats(t, "range=today&include_system=true&cost_mode=cost")
	assert.Equal(t, "cost", costStats.Meta.CostMode)
	assert.Equal(t, int64(700000), costStats.Summary.TotalQuota)
	assert.InDelta(t, 1.40, costStats.Summary.TotalCostCNY, 1e-6)
	assert.InDelta(t, 1.40, costStats.Summary.ActualCostTotalCNY, 1e-6)
	assert.InDelta(t, 3.75, costStats.Summary.PricingTotalCNY, 1e-6)
	assert.InDelta(t, 2.25, costStats.Summary.BaseCostTotalCNY, 1e-6)
	assert.InDelta(t, 0.80, costStats.Summary.BusinessActualCostCNY, 1e-6)
	assert.InDelta(t, 0.60, costStats.Summary.InternalActualCostCNY, 1e-6)

	// Server-tool slice scaled by actual/pricing (400,000 / 1,000,000 = 0.4):
	// Pricing server-tool-search = 10,000 -> cost mode = 4,000 (¥0.008).
	var foundTool bool
	var sumApiQuota int64
	for _, d := range costStats.ApiDetails {
		sumApiQuota += int64(common.QuotaRound(d.TotalCostCNYExact * perYuanQuota()))
		if d.ApiID == "server-tool-search" {
			foundTool = true
			assert.InDelta(t, toCNYExact(4000), d.TotalCostCNYExact, 1e-9)
		}
	}
	assert.True(t, foundTool)
	assert.Equal(t, int64(700000), sumApiQuota)

	// 3. CSV export under cost_mode=cost includes both pricing column, cost mode label, and actual cost column.
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/platform/usage/export?range=today&cost_mode=cost", nil)
	ExportLiteUsageStats(c)
	require.Equal(t, http.StatusOK, rec.Code)
	reader := csv.NewReader(bytes.NewReader(rec.Body.Bytes()[3:]))
	records, err := reader.ReadAll()
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(records), 2)
	assert.Equal(t, "计费口径", records[0][17])
	assert.Equal(t, "上游实际成本(CNY)", records[0][18])
	assert.Equal(t, "上游成本", records[1][17])
}
