package billing_setting_test

import (
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/controller"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGPT6AstraBuiltinBilling(t *testing.T) {
	settings := config.GlobalConfig.Get("billing_setting").(*billing_setting.BillingSetting)
	saved := *settings
	savedRatios, savedPrices := ratio_setting.ModelRatio2JSONString(), ratio_setting.ModelPrice2JSONString()
	savedOptions := common.OptionMap
	t.Cleanup(func() {
		*settings, common.OptionMap = saved, savedOptions
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(savedPrices))
	})
	common.OptionMap = map[string]string{"billing_setting.billing_mode": `{}`, "billing_setting.billing_expr": `{}`}
	require.NoError(t, config.GlobalConfig.LoadFromDB(common.OptionMap))
	require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{}`))
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{}`))
	assert.Equal(t, billing_setting.BillingModeTieredExpr, billing_setting.GetBillingMode("gpt-6-astra"))
	expression, ok := billing_setting.GetBillingExpr("gpt-6-astra")
	require.True(t, ok)

	for _, tc := range []struct {
		name                                       string
		input, output, cached, written, written12h int
		request                                    string
		quota                                      int
	}{
		{"standard", 1000, 100, 0, 0, 0, `{}`, 54750},
		{"client flex cannot discount standard pricing", 1000, 100, 0, 0, 0, `{"service_tier":"flex"}`, 54750},
		{"cache at context boundary", 272000, 1000, 200000, 20000, 0, `{}`, 3723000},
		{"whole request above boundary", 272001, 1000, 200000, 20000, 0, `{}`, 7354823},
		// The prompt caching guide example: 4000 of the 7000 writes are 12h.
		{"12h cache writes", 12000, 0, 4000, 7000, 4000, `{}`, 552975},
		{"12h cache writes above boundary", 300000, 0, 200000, 20000, 10000, `{}`, 10037500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			usage := &dto.Usage{
				PromptTokens: tc.input, CompletionTokens: tc.output,
				PromptTokensDetails: dto.InputTokenDetails{CachedTokens: tc.cached, CacheWriteTokens: tc.written,
					CacheWriteTokensDetails: &dto.CacheWriteTokenDetails{TTL30mTokens: tc.written - tc.written12h, TTL12hTokens: tc.written12h}},
			}
			params := service.BuildTieredTokenParams(usage, false, billingexpr.UsedVars(expression))
			result, err := billingexpr.ComputeTieredQuotaWithRequest(&billingexpr.BillingSnapshot{
				ExprString: expression, GroupRatio: 1, QuotaPerUnit: 500000,
			}, params, billingexpr.RequestInput{Body: []byte(tc.request)})
			require.NoError(t, err)
			assert.Equal(t, tc.quota, result.ActualQuotaAfterGroup)
		})
	}

	t.Run("admin options expose defaults without persisting them", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(recorder)
		controller.GetOptions(ctx)
		var response struct {
			Success bool
			Data    []model.Option
		}
		require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
		require.True(t, response.Success)
		found := map[string]string{}
		for _, option := range response.Data {
			if _, ok := common.OptionMap[option.Key]; ok {
				assert.NotContains(t, found, option.Key)
				var values map[string]string
				require.NoError(t, common.UnmarshalJsonStr(option.Value, &values))
				found[option.Key] = values["gpt-6-astra"]
				assert.Equal(t, `{}`, common.OptionMap[option.Key])
			}
		}
		assert.Equal(t, map[string]string{"billing_setting.billing_mode": "tiered_expr", "billing_setting.billing_expr": expression}, found)
	})

	for _, tc := range []struct {
		name, mode, expr, ratios, prices, wantMode string
	}{
		{"custom expression overrides legacy price", "tiered_expr", "p * 7", `{"gpt-6-astra":8}`, `{}`, "tiered_expr"},
		{"explicit ratio mode", "ratio", "", `{}`, `{}`, "ratio"},
		{"existing free token price", "", "", `{"gpt-6-astra":0}`, `{}`, "ratio"},
		{"existing per-call price", "", "", `{}`, `{"gpt-6-astra":0.1}`, "ratio"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			*settings = billing_setting.BillingSetting{BillingMode: map[string]string{}, BillingExpr: map[string]string{}}
			if tc.mode != "" {
				settings.BillingMode["gpt-6-astra"] = tc.mode
			}
			if tc.expr != "" {
				settings.BillingExpr["gpt-6-astra"] = tc.expr
			}
			require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(tc.ratios))
			require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(tc.prices))
			assert.Equal(t, tc.wantMode, billing_setting.GetBillingMode("gpt-6-astra"))
			actual, ok := billing_setting.GetBillingExpr("gpt-6-astra")
			assert.Equal(t, tc.expr, actual)
			assert.Equal(t, tc.expr != "", ok)
		})
	}
}

func TestImageModelBuiltinPricesAndOverrides(t *testing.T) {
	settings := config.GlobalConfig.Get("billing_setting").(*billing_setting.BillingSetting)
	saved := *settings
	savedRatios, savedPrices := ratio_setting.ModelRatio2JSONString(), ratio_setting.ModelPrice2JSONString()
	t.Cleanup(func() {
		*settings = saved
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(savedPrices))
	})
	for _, name := range []string{"gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"} {
		t.Run(name, func(t *testing.T) {
			*settings = billing_setting.BillingSetting{BillingMode: map[string]string{}, BillingExpr: map[string]string{}}
			require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{}`))
			require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{}`))
			expression, ok := billing_setting.GetBillingExpr(name)
			require.True(t, ok)
			usage := &dto.Usage{PromptTokens: 1000, CompletionTokens: 100, PromptTokensDetails: dto.InputTokenDetails{
				CachedTokens: 300, ImageTokens: 600, CachedTokensDetails: &dto.CachedTokenDetails{ImageTokens: common.GetPointer(200)},
			}}
			result, err := billingexpr.ComputeTieredQuota(&billingexpr.BillingSnapshot{ExprString: expression, ExprHash: billingexpr.ExprHashString(expression), GroupRatio: 1, QuotaPerUnit: 500000},
				service.BuildTieredTokenParams(usage, false, billingexpr.UsedVars(expression)))
			require.NoError(t, err)
			assert.Equal(t, 30021, result.ActualQuotaAfterGroup)
			encoded, err := common.Marshal(map[string]float64{name: 0})
			require.NoError(t, err)
			require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(string(encoded)))
			assert.Equal(t, "ratio", billing_setting.GetBillingMode(name))
			require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{}`))
			require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(string(encoded)))
			assert.Equal(t, "ratio", billing_setting.GetBillingMode(name))
			settings.BillingMode[name] = "tiered_expr"
			settings.BillingExpr[name] = `tier("custom", p * 7)`
			actual, ok := billing_setting.GetBillingExpr(name)
			require.True(t, ok)
			assert.Equal(t, settings.BillingExpr[name], actual)
		})
	}
}

// DeepSeek prices are peak/off-peak expressions in CNY per 1M tokens (peak is
// twice off-peak) and structured CNY metered units for Search/Fetch/OCR/TTS/ASR.
func TestDeepSeekBuiltinBilling(t *testing.T) {
	settings := config.GlobalConfig.Get("billing_setting").(*billing_setting.BillingSetting)
	saved := *settings
	savedRatios, savedPrices := ratio_setting.ModelRatio2JSONString(), ratio_setting.ModelPrice2JSONString()
	t.Cleanup(func() {
		*settings = saved
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(savedPrices))
	})
	*settings = billing_setting.BillingSetting{BillingMode: map[string]string{}, BillingExpr: map[string]string{}}
	require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{}`))
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{}`))

	// 1000 cache-miss + 2000 cache-hit input tokens and 500 output tokens.
	chat := &dto.Usage{PromptTokens: 3000, CompletionTokens: 500, PromptTokensDetails: dto.InputTokenDetails{CachedTokens: 2000}}
	responses := &dto.Usage{}
	service.ApplyResponsesUsage(responses, &dto.Usage{InputTokens: 3000, OutputTokens: 500, InputTokensDetails: &dto.InputTokenDetails{CachedTokens: 2000}})
	anthropic := &dto.Usage{PromptTokens: 1000, CompletionTokens: 500, PromptTokensDetails: dto.InputTokenDetails{CachedTokens: 2000}, UsageSemantic: "anthropic"}
	quota := func(expression string, usage *dto.Usage, qty *float64) billingexpr.TieredResult {
		params := service.BuildTieredTokenParams(usage, usage.UsageSemantic == "anthropic", billingexpr.UsedVars(expression))
		result, err := billingexpr.ComputeTieredQuotaWithRequest(&billingexpr.BillingSnapshot{
			ExprString: expression, ExprHash: billingexpr.ExprHashString(expression), GroupRatio: 1, QuotaPerUnit: 500000,
		}, params, billingexpr.RequestInput{BillingQuantity: qty})
		require.NoError(t, err)
		return result
	}
	for model, want := range map[string]map[string]int{
		// flash/chat/reasoner: off-peak 1000*1 + 2000*0.02 + 500*4 = ¥0.00304 (1520 quota); peak = 3040 quota.
		"deepseek-chat":                {"off_peak": 1520, "peak": 3040},
		"deepseek-reasoner":            {"off_peak": 1520, "peak": 3040},
		"deepseek-flash":               {"off_peak": 1520, "peak": 3040},
		"deepseek-v4-flash":            {"off_peak": 1520, "peak": 3040},
		"deepseek-v4-flash-vision-exp": {"off_peak": 1520, "peak": 3040},
		// pro: off-peak 1000*4.5 + 2000*0.15 + 500*13.5 = ¥0.01155 (5775 quota); peak = 11550 quota.
		"deepseek-v4-pro": {"off_peak": 5775, "peak": 11550},
	} {
		t.Run(model, func(t *testing.T) {
			assert.Equal(t, billing_setting.BillingModeTieredExpr, billing_setting.GetBillingMode(model))
			expression, ok := billing_setting.GetBillingExpr(model)
			require.True(t, ok)
			for name, usage := range map[string]*dto.Usage{"chat": chat, "responses": responses, "anthropic": anthropic} {
				result := quota(expression, usage, nil)
				require.Contains(t, want, result.MatchedTier, name)
				assert.Equal(t, want[result.MatchedTier], result.ActualQuotaAfterGroup, name)
			}
		})
	}

	// Search & Fetch: ¥5 / 1,000 successful requests -> 1 request = ¥0.005 (2,500 quota), failed (0) = ¥0.
	for _, model := range []string{"deepseek-search", "deepseek-fetch"} {
		expression, ok := billing_setting.GetBillingExpr(model)
		require.True(t, ok, model)
		one := 1.0
		result := quota(expression, &dto.Usage{}, &one)
		assert.Equal(t, billingexpr.BillingUnitPer1KReqs, result.BillingUnit, model)
		assert.Equal(t, 2500, result.ActualQuotaAfterGroup, model)
		zero := 0.0
		failed := quota(expression, &dto.Usage{}, &zero)
		assert.Equal(t, 0, failed.ActualQuotaAfterGroup, model)
	}

	// Files OCR: ¥1.5 / 1,000 pages -> 10 pages = ¥0.015 (7,500 quota), 1,000 pages = ¥1.50 (750,000 quota).
	filesOCRExpr, ok := billing_setting.GetBillingExpr("deepseek-files-ocr")
	require.True(t, ok)
	for _, tc := range []struct {
		pages float64
		quota int
	}{
		{1, 750},
		{10, 7500},
		{1000, 750000},
	} {
		p := tc.pages
		result := quota(filesOCRExpr, &dto.Usage{}, &p)
		assert.Equal(t, billingexpr.BillingUnitPer1KPages, result.BillingUnit)
		assert.Equal(t, tc.quota, result.ActualQuotaAfterGroup, "pages=%v", tc.pages)
	}

	// TTS: default 50% rate ¥1.5 / 10,000 chars (10,000 -> ¥1.50 = 750,000; 1,000 -> ¥0.15 = 75,000);
	// admin override to list price ¥3.0 / 10,000 chars takes effect immediately.
	ttsExpr, ok := billing_setting.GetBillingExpr("deepseek-tts")
	require.True(t, ok)
	for _, tc := range []struct {
		chars float64
		quota int
	}{
		{1000, 75000},
		{10000, 750000},
	} {
		c := tc.chars
		result := quota(ttsExpr, &dto.Usage{}, &c)
		assert.Equal(t, billingexpr.BillingUnitPer10KChars, result.BillingUnit)
		assert.Equal(t, tc.quota, result.ActualQuotaAfterGroup, "chars=%v", tc.chars)
	}
	settings.BillingMode["deepseek-tts"] = billing_setting.BillingModeTieredExpr
	settings.BillingExpr["deepseek-tts"] = `tier("base", per_10k_chars(3))`
	ttsListExpr, ok := billing_setting.GetBillingExpr("deepseek-tts")
	require.True(t, ok)
	chars10k, chars1k := 10000.0, 1000.0
	assert.Equal(t, 1500000, quota(ttsListExpr, &dto.Usage{}, &chars10k).ActualQuotaAfterGroup)
	assert.Equal(t, 150000, quota(ttsListExpr, &dto.Usage{}, &chars1k).ActualQuotaAfterGroup)

	// ASR: default 50% rate ¥0.39 / audio hour (3,600s -> ¥0.39 = 195,000; 60s -> ¥0.0065 = 3,250);
	// admin override to list price ¥0.78 / audio hour takes effect immediately.
	asrExpr, ok := billing_setting.GetBillingExpr("deepseek-asr")
	require.True(t, ok)
	for _, tc := range []struct {
		seconds float64
		quota   int
	}{
		{60, 3250},
		{3600, 195000},
	} {
		s := tc.seconds
		result := quota(asrExpr, &dto.Usage{}, &s)
		assert.Equal(t, billingexpr.BillingUnitPerAudioHour, result.BillingUnit)
		assert.Equal(t, tc.quota, result.ActualQuotaAfterGroup, "seconds=%v", tc.seconds)
	}
	settings.BillingMode["deepseek-asr"] = billing_setting.BillingModeTieredExpr
	settings.BillingExpr["deepseek-asr"] = `tier("base", per_audio_hour(0.78))`
	asrListExpr, ok := billing_setting.GetBillingExpr("deepseek-asr")
	require.True(t, ok)
	sec3600, sec60 := 3600.0, 60.0
	assert.Equal(t, 390000, quota(asrListExpr, &dto.Usage{}, &sec3600).ActualQuotaAfterGroup)
	assert.Equal(t, 6500, quota(asrListExpr, &dto.Usage{}, &sec60).ActualQuotaAfterGroup)
}
