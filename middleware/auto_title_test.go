package middleware

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestAutoTitleDeepSeekNativeAndFallbackAndNonDeepSeek(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.Channel{}, &model.Log{}, &model.QuotaData{}))

	prevDB, prevLogDB := model.DB, model.LOG_DB
	prevRedis := common.RedisEnabled
	prevLogConsume := common.LogConsumeEnabled
	prevChargeUser := AutoTitleChargeUser
	prevClient := autoTitleHTTPClient
	model.DB, model.LOG_DB = db, db
	common.RedisEnabled = false
	common.LogConsumeEnabled = true
	AutoTitleChargeUser = false

	extraUpstreamCalls := 0
	autoTitleHTTPClient = &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			extraUpstreamCalls++
			require.Equal(t, "/chat/completions", r.URL.Path)
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body: io.NopCloser(strings.NewReader(`{
					"id": "chatcmpl-title-1",
					"model": "deepseek-chat",
					"choices": [{"message": {"role": "assistant", "content": "量子计算基础简介"}}],
					"usage": {
						"prompt_tokens": 180,
						"completion_tokens": 12,
						"total_tokens": 192,
						"prompt_cache_hit_tokens": 64,
						"prompt_cache_miss_tokens": 116
					}
				}`)),
			}, nil
		}),
	}
	t.Cleanup(func() {
		model.DB, model.LOG_DB = prevDB, prevLogDB
		common.RedisEnabled = prevRedis
		common.LogConsumeEnabled = prevLogConsume
		AutoTitleChargeUser = prevChargeUser
		autoTitleHTTPClient = prevClient
	})

	baseURL := "https://mock-deepseek.local"
	ch := &model.Channel{
		Name:    "test-ds",
		Type:    constant.ChannelTypeDeepSeek,
		Key:     "sk-test-key",
		Status:  common.ChannelStatusEnabled,
		BaseURL: &baseURL,
	}
	require.NoError(t, db.Create(ch).Error)

	user := &model.User{
		Username:  "title_user",
		Password:  "hashed",
		Role:      common.RoleCommonUser,
		Status:    common.UserStatusEnabled,
		Quota:     500000,
		UsedQuota: 1000,
	}
	require.NoError(t, db.Create(user).Error)

	// 1. DeepSeek native title returned in stream: zero extra call, zero AutoTitle log.
	t.Run("deepseek_native_title_no_extra_call", func(t *testing.T) {
		extraUpstreamCalls = 0
		r := gin.New()
		r.POST("/v1/messages", func(c *gin.Context) {
			c.Set("id", user.Id)
			c.Set("username", user.Username)
			common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeDeepSeek)
			c.Next()
		}, AutoTitle(), func(c *gin.Context) {
			assert.False(t, common.GetContextKeyBool(c, constant.ContextKeyDisableNativeTitle))
			c.Header("Content-Type", "text/event-stream")
			_, _ = c.Writer.Write([]byte("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"光合作用将光能转化为化学能。\"}}\n\n"))
			_, _ = c.Writer.Write([]byte("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"title\":\"光合作用原理\"}}\n\n"))
			c.Writer.Flush()
		})

		reqBody := `{"model":"deepseek-flash","stream":true,"title":{"enabled":true},"messages":[{"role":"user","content":"介绍一下光合作用"}]}`
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewBufferString(reqBody)))

		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, 0, extraUpstreamCalls)
		assert.Equal(t, 1, strings.Count(rec.Body.String(), `"title":"光合作用原理"`))
		var count int64
		require.NoError(t, db.Model(&model.Log{}).Where("token_name = ?", "AutoTitle").Count(&count).Error)
		assert.Equal(t, int64(0), count)
	})

	// 2. DeepSeek native title missing (e.g. refusal/timeout): local truncation fallback, zero extra call.
	t.Run("deepseek_missing_title_local_fallback", func(t *testing.T) {
		extraUpstreamCalls = 0
		r := gin.New()
		r.POST("/v1/messages", func(c *gin.Context) {
			c.Set("id", user.Id)
			c.Set("username", user.Username)
			common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeDeepSeek)
			c.Next()
		}, AutoTitle(), func(c *gin.Context) {
			c.Header("Content-Type", "text/event-stream")
			_, _ = c.Writer.Write([]byte("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\n"))
			c.Writer.Flush()
		})

		reqBody := `{"model":"deepseek-flash","stream":true,"title":{"enabled":true},"messages":[{"role":"user","content":"这是一条很长的首轮用户提问用于测试本地兜底截取"}]}`
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewBufferString(reqBody)))

		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, 0, extraUpstreamCalls)
		assert.Contains(t, rec.Body.String(), `"title":"这是一条很长的首轮用户提问用"`)
	})

	// 3. Turn 2+ (multiple user messages): sets ContextKeyDisableNativeTitle and does not emit title.
	t.Run("turn_two_disables_native_title", func(t *testing.T) {
		extraUpstreamCalls = 0
		disabledSeen := false
		r := gin.New()
		r.POST("/v1/messages", func(c *gin.Context) {
			c.Set("id", user.Id)
			common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeDeepSeek)
			c.Next()
		}, AutoTitle(), func(c *gin.Context) {
			disabledSeen = common.GetContextKeyBool(c, constant.ContextKeyDisableNativeTitle)
			c.Header("Content-Type", "text/event-stream")
			_, _ = c.Writer.Write([]byte("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"第二轮回答\"}}\n\n"))
			c.Writer.Flush()
		})

		reqBody := `{"model":"deepseek-flash","stream":true,"title":{"enabled":true},"messages":[{"role":"user","content":"第一轮"},{"role":"assistant","content":"回复"},{"role":"user","content":"第二轮"}]}`
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewBufferString(reqBody)))

		require.Equal(t, http.StatusOK, rec.Code)
		assert.True(t, disabledSeen)
		assert.Equal(t, 0, extraUpstreamCalls)
		assert.NotContains(t, rec.Body.String(), `"title":`)
	})

	// 4. Non-DeepSeek channel: falls back to secondary call and records AutoTitle system log without charging user.
	t.Run("non_deepseek_fallback_records_system_log", func(t *testing.T) {
		extraUpstreamCalls = 0
		r := gin.New()
		r.POST("/v1/messages", func(c *gin.Context) {
			c.Set("id", user.Id)
			c.Set("username", user.Username)
			c.Set("token_id", 7)
			c.Set("group", "default")
			common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeAnthropic)
			c.Next()
		}, AutoTitle(), func(c *gin.Context) {
			c.Header("Content-Type", "text/event-stream")
			_, _ = c.Writer.Write([]byte("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"量子计算利用叠加和纠缠。\"}}\n\n"))
			c.Writer.Flush()
		})

		reqBody := `{"model":"claude-sonnet-4","stream":true,"title":{"enabled":true},"messages":[{"role":"user","content":"介绍一下量子计算"}]}`
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewBufferString(reqBody)))

		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, 1, extraUpstreamCalls)
		assert.Contains(t, rec.Body.String(), `"title":"量子计算基础简介"`)

		var logs []model.Log
		require.NoError(t, db.Where("token_name = ?", "AutoTitle").Find(&logs).Error)
		require.Len(t, logs, 1)
		assert.Equal(t, model.LogTypeConsume, logs[0].Type)
		assert.Equal(t, 180, logs[0].PromptTokens)
		assert.Equal(t, 12, logs[0].CompletionTokens)
		assert.Greater(t, logs[0].Quota, 0)

		var other map[string]any
		require.NoError(t, common.UnmarshalJsonStr(logs[0].Other, &other))
		assert.Equal(t, "auto_title", other["source"])
		assert.Equal(t, true, other["is_system_cost"])
		assert.Equal(t, float64(64), other["cache_tokens"])

		var refreshed model.User
		require.NoError(t, db.First(&refreshed, user.Id).Error)
		assert.Equal(t, 500000, refreshed.Quota)
		assert.Equal(t, 1000, refreshed.UsedQuota)
	})
}
