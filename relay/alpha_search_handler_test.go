package relay

import (
	"bytes"
	"encoding/binary"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildAlphaSearchRequestBodyPreservesUnknownFields(t *testing.T) {
	raw := []byte(`{
		"id":"req_1",
		"model":"gpt-5.1",
		"input":[{"role":"user","content":"hi"}],
		"commands":{"search_query":[{"q":"weather","recency":1}]},
		"settings":{"locale":"en"},
		"future_field":{"nested":true}
	}`)

	out, err := buildAlphaSearchRequestBody(raw, "gpt-5.1", "gpt-5.1-mapped")
	require.NoError(t, err)

	var body map[string]any
	require.NoError(t, common.Unmarshal(out, &body))
	assert.Equal(t, "gpt-5.1-mapped", body["model"])
	assert.Equal(t, "req_1", body["id"])
	require.Contains(t, body, "commands")
	require.Contains(t, body, "settings")
	require.Contains(t, body, "future_field")
	require.Contains(t, body, "input")

	commands, ok := body["commands"].(map[string]any)
	require.True(t, ok)
	require.Contains(t, commands, "search_query")

	future, ok := body["future_field"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, true, future["nested"])
}

func TestBuildAlphaSearchRequestBodyNoMappingKeepsRawBytes(t *testing.T) {
	raw := []byte(`{"model":"gpt-5.1","commands":{"search_query":[{"q":"x"}]},"future_field":1}`)
	out, err := buildAlphaSearchRequestBody(raw, "gpt-5.1", "gpt-5.1")
	require.NoError(t, err)
	assert.Equal(t, raw, out)
}

// A single model is rewritten where it stands. Routing reads the first
// "model" and most upstreams read the last, so a repeated model comes out as
// one member carrying the mapped value.
func TestBuildAlphaSearchRequestBodyRewritesModel(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{"single model keeps its place", `{"model":"gpt-5.1","input":[]}`, `{"model":"gpt-5.1-mapped","input":[]}`},
		{"repeated model collapses", `{"model":"gpt-5.1","input":[],"model":"gpt-5.5-pro"}`, `{"input":[],"model":"gpt-5.1-mapped"}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			out, err := buildAlphaSearchRequestBody([]byte(tt.raw), "gpt-5.1", "gpt-5.1-mapped")
			require.NoError(t, err)
			assert.Equal(t, tt.want, string(out))
		})
	}
}

type recordedSettlement struct {
	settled  []int
	refunded bool
}

func (s *recordedSettlement) Settle(quota int) error {
	s.settled = append(s.settled, quota)
	return nil
}
func (s *recordedSettlement) Refund(*gin.Context)    { s.refunded = true }
func (*recordedSettlement) NeedsRefund() bool        { return false }
func (*recordedSettlement) GetPreConsumedQuota() int { return 0 }
func (*recordedSettlement) Reserve(int) error        { return nil }

func (*recordedSettlement) ReserveBeforeSubmit(int) error { return nil }
func (*recordedSettlement) WalletBreakdown() (int, int)   { return 0, 0 }

// /v1/tools/search and /v1/tools/fetch follow /v1/alpha/search: the raw body
// reaches /v1/tools/* unchanged and the response returns unchanged. With only
// the built-in prices, a response DeepSeek bills (results, page content)
// settles one call at the routing name's request price and no tokens, an
// empty one releases the reservation, an upstream error keeps its status, and
// a channel that cannot relay the endpoint fails retryably without sending
// anything.
func TestDeepSeekToolsHelper(t *testing.T) {
	service.InitHttpClient()
	gin.SetMode(gin.TestMode)
	batch, logConsume := common.BatchUpdateEnabled, common.LogConsumeEnabled
	common.BatchUpdateEnabled, common.LogConsumeEnabled = true, false
	t.Cleanup(func() { common.BatchUpdateEnabled, common.LogConsumeEnabled = batch, logConsume })

	const search, fetch = "/v1/tools/search", "/v1/tools/fetch"
	const results = `{"results":[{"title":"DeepSeek","url":"https://deepseek.com/","rerank_score":2.1}]}`
	tests := []struct {
		name, path, body, response string
		channelType, status        int
		settled                    []int
		refunded                   bool
	}{
		{name: "search with results", path: search, body: `{"query":"deepseek","count":2,"future_field":{"nested":true}}`,
			response: results, channelType: constant.ChannelTypeDeepSeek, status: http.StatusOK, settled: []int{2500}},
		{name: "search without results", path: search, body: `{"query":"site:none.invalid deepseek"}`,
			response: `{"results":[]}`, channelType: constant.ChannelTypeDeepSeek, status: http.StatusOK, refunded: true},
		{name: "fetch with page content", path: fetch, body: `{"url":"https://example.com/"}`,
			response: `{"title":"Example Domain","content":"# Example Domain"}`, channelType: constant.ChannelTypeDeepSeek, status: http.StatusOK, settled: []int{2500}},
		{name: "fetch failure keeps its status", path: fetch, body: `{"url":"https://example.com/missing"}`,
			response:    `{"error":{"message":"failed to fetch URL","type":"not_found_error","param":null,"code":"invalid_request_error"}}`,
			channelType: constant.ChannelTypeDeepSeek, status: http.StatusNotFound},
		{name: "search through a New API channel", path: search, body: `{"query":"deepseek"}`,
			response: results, channelType: constant.ChannelTypeNewAPI, status: http.StatusOK, settled: []int{2500}},
		{name: "channel without the endpoint", path: search, body: `{"query":"deepseek"}`, channelType: constant.ChannelTypeOpenAI},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var gotPath string
			var gotBody []byte
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotPath = r.URL.Path
				gotBody, _ = io.ReadAll(r.Body)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.response)
			}))
			t.Cleanup(upstream.Close)
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")
			routingName := map[string]string{search: constant.DeepSeekSearchModel, fetch: constant.DeepSeekFetchModel}[tc.path]
			common.SetContextKey(c, constant.ContextKeyOriginalModel, routingName)
			common.SetContextKey(c, constant.ContextKeyUsingGroup, "default")
			common.SetContextKey(c, constant.ContextKeyUserGroup, "default")
			common.SetContextKey(c, constant.ContextKeyChannelType, tc.channelType)
			common.SetContextKey(c, constant.ContextKeyChannelBaseUrl, upstream.URL)
			common.SetContextKey(c, constant.ContextKeyChannelKey, "sk-test")

			request, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.NoError(t, err)
			info, err := relaycommon.GenRelayInfo(c, types.RelayFormatDeepSeekTools, request, nil)
			require.NoError(t, err)
			info.BillingRequestInput = &billingexpr.RequestInput{Body: []byte(tc.body)}
			_, err = helper.ModelPriceHelper(c, info, 0, request.GetTokenCountMeta())
			require.NoError(t, err, "the routing name is priced out of the box")
			settlement := &recordedSettlement{}
			info.Billing = settlement

			apiErr := DeepSeekToolsHelper(c, info)
			if tc.status == 0 {
				require.NotNil(t, apiErr)
				assert.False(t, types.IsSkipRetryError(apiErr))
				assert.Empty(t, gotPath)
				return
			}
			assert.Equal(t, tc.path, gotPath)
			assert.Equal(t, tc.body, string(gotBody))
			assert.Equal(t, tc.settled, settlement.settled)
			assert.Equal(t, tc.refunded, settlement.refunded)
			if tc.status != http.StatusOK {
				require.NotNil(t, apiErr)
				assert.Equal(t, tc.status, apiErr.StatusCode)
				return
			}
			require.Nil(t, apiErr)
			assert.Equal(t, tc.status, recorder.Code)
			assert.Equal(t, tc.response, recorder.Body.String())
		})
	}
}

func buildTestPCMWav(sampleRate uint32, durationSec float64) []byte {
	numSamples := uint32(float64(sampleRate) * durationSec)
	dataSize := numSamples * 2 // 16-bit mono
	buf := bytes.NewBuffer(make([]byte, 0, 44+dataSize))
	buf.WriteString("RIFF")
	_ = binary.Write(buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(buf, binary.LittleEndian, uint16(1)) // mono
	_ = binary.Write(buf, binary.LittleEndian, sampleRate)
	_ = binary.Write(buf, binary.LittleEndian, sampleRate*2) // byte rate
	_ = binary.Write(buf, binary.LittleEndian, uint16(2))    // block align
	_ = binary.Write(buf, binary.LittleEndian, uint16(16))   // bits per sample
	buf.WriteString("data")
	_ = binary.Write(buf, binary.LittleEndian, dataSize)
	buf.Write(make([]byte, dataSize))
	return buf.Bytes()
}

func buildASRMultipartBody(t *testing.T, fieldName, filename string, payload []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if fieldName != "" {
		part, err := writer.CreateFormFile(fieldName, filename)
		require.NoError(t, err)
		_, err = part.Write(payload)
		require.NoError(t, err)
	}
	require.NoError(t, writer.Close())
	return buf.Bytes(), writer.FormDataContentType()
}

func TestDeepSeekToolsASRHelper(t *testing.T) {
	service.InitHttpClient()
	gin.SetMode(gin.TestMode)
	batch, logConsume := common.BatchUpdateEnabled, common.LogConsumeEnabled
	common.BatchUpdateEnabled, common.LogConsumeEnabled = true, false
	t.Cleanup(func() { common.BatchUpdateEnabled, common.LogConsumeEnabled = batch, logConsume })

	wavBytes := buildTestPCMWav(16000, 3.2)

	t.Run("relay and settlement cases", func(t *testing.T) {
		tests := []struct {
			name        string
			channelType int
			status      int
			response    string
			settled     []int
			refunded    bool
		}{
			{
				name:        "valid wav settles ceil(duration_ms/1000) seconds",
				channelType: constant.ChannelTypeDeepSeek,
				status:      http.StatusOK,
				response:    `{"request_id":"req_1","text":"你好世界","duration_ms":3200}`,
				settled:     []int{217},
			},
			{
				name:        "relay via New API channel",
				channelType: constant.ChannelTypeNewAPI,
				status:      http.StatusOK,
				response:    `{"request_id":"req_2","text":"hello","duration_ms":1000}`,
				settled:     []int{54},
			},
			{
				name:        "negative upstream duration_ms clamps to 0 and refunds",
				channelType: constant.ChannelTypeDeepSeek,
				status:      http.StatusOK,
				response:    `{"request_id":"req_3","text":"","duration_ms":-500}`,
				refunded:    true,
			},
			{
				name:        "absurd upstream duration_ms clamps to 120s max",
				channelType: constant.ChannelTypeDeepSeek,
				status:      http.StatusOK,
				response:    `{"request_id":"req_4","text":"long","duration_ms":999999999}`,
				settled:     []int{6500},
			},
			{
				name:        "upstream error preserves status without settlement",
				channelType: constant.ChannelTypeDeepSeek,
				status:      http.StatusTooManyRequests,
				response:    `{"error":{"message":"rate limited","type":"rate_limit_error"}}`,
			},
			{
				name:        "unsupported channel fails retryably without sending",
				channelType: constant.ChannelTypeOpenAI,
			},
		}

		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				rawMultipart, contentType := buildASRMultipartBody(t, "file", "recording.wav", wavBytes)
				var gotPath, gotContentType string
				var gotBody []byte
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					gotPath = r.URL.Path
					gotContentType = r.Header.Get("Content-Type")
					gotBody, _ = io.ReadAll(r.Body)
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = io.WriteString(w, tc.response)
				}))
				t.Cleanup(upstream.Close)

				recorder := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(recorder)
				c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/asr", bytes.NewReader(rawMultipart))
				c.Request.Header.Set("Content-Type", contentType)
				common.SetContextKey(c, constant.ContextKeyOriginalModel, constant.DeepSeekASRModel)
				common.SetContextKey(c, constant.ContextKeyUsingGroup, "default")
				common.SetContextKey(c, constant.ContextKeyUserGroup, "default")
				common.SetContextKey(c, constant.ContextKeyChannelType, tc.channelType)
				common.SetContextKey(c, constant.ContextKeyChannelBaseUrl, upstream.URL)
				common.SetContextKey(c, constant.ContextKeyChannelKey, "sk-test")

				request, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
				require.NoError(t, err)
				info, err := relaycommon.GenRelayInfo(c, types.RelayFormatDeepSeekTools, request, nil)
				require.NoError(t, err)
				tokens, err := service.CountRequestToken(c, request.GetTokenCountMeta(), info)
				require.NoError(t, err)
				assert.Equal(t, 0, tokens)
				info.SetBillingQuantity(4)
				_, err = helper.ModelPriceHelper(c, info, tokens, request.GetTokenCountMeta())
				require.NoError(t, err)

				settlement := &recordedSettlement{}
				info.Billing = settlement

				apiErr := DeepSeekToolsHelper(c, info)
				if tc.status == 0 {
					require.NotNil(t, apiErr)
					assert.False(t, types.IsSkipRetryError(apiErr))
					assert.Empty(t, gotPath)
					return
				}
				assert.Equal(t, "/v1/tools/asr", gotPath)
				assert.Equal(t, contentType, gotContentType)
				assert.Equal(t, rawMultipart, gotBody)
				assert.Equal(t, tc.settled, settlement.settled)
				assert.Equal(t, tc.refunded, settlement.refunded)
				if tc.status != http.StatusOK {
					require.NotNil(t, apiErr)
					assert.Equal(t, tc.status, apiErr.StatusCode)
					return
				}
				require.Nil(t, apiErr)
				assert.Equal(t, http.StatusOK, recorder.Code)
				assert.Equal(t, tc.response, recorder.Body.String())
			})
		}
	})

	t.Run("validation rejects invalid inputs before upstream", func(t *testing.T) {
		t.Run("non-multipart content type", func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/asr", strings.NewReader(`{}`))
			c.Request.Header.Set("Content-Type", "application/json")
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.False(t, common.IsRequestBodyTooLargeError(err))
		})

		t.Run("missing file part", func(t *testing.T) {
			rawMultipart, contentType := buildASRMultipartBody(t, "other", "recording.wav", wavBytes)
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/asr", bytes.NewReader(rawMultipart))
			c.Request.Header.Set("Content-Type", contentType)
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "file is required")
		})

		t.Run("exceeds 8 MiB returns RequestBodyTooLarge (413)", func(t *testing.T) {
			oversized := make([]byte, helper.DeepSeekASRMaxFileBytes+1)
			rawMultipart, contentType := buildASRMultipartBody(t, "file", "recording.wav", oversized)
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/asr", bytes.NewReader(rawMultipart))
			c.Request.Header.Set("Content-Type", contentType)
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.True(t, common.IsRequestBodyTooLargeError(err))
		})

		t.Run("exceeds 120 seconds rejected with 400", func(t *testing.T) {
			tooLong := buildTestPCMWav(8000, 121)
			rawMultipart, contentType := buildASRMultipartBody(t, "file", "long.wav", tooLong)
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/asr", bytes.NewReader(rawMultipart))
			c.Request.Header.Set("Content-Type", contentType)
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "120 seconds")
			assert.False(t, common.IsRequestBodyTooLargeError(err))
		})
	})
}

func TestDeepSeekToolsTTSHelper(t *testing.T) {
	service.InitHttpClient()
	gin.SetMode(gin.TestMode)
	batch, logConsume := common.BatchUpdateEnabled, common.LogConsumeEnabled
	common.BatchUpdateEnabled, common.LogConsumeEnabled = true, false
	t.Cleanup(func() { common.BatchUpdateEnabled, common.LogConsumeEnabled = batch, logConsume })

	t.Run("relay and settlement cases", func(t *testing.T) {
		pcmSample := []byte{0x01, 0x02, 0x03, 0x04, 0x05, 0x06}
		tests := []struct {
			name        string
			channelType int
			body        string
			wantTokens  int
			status      int
			contentType string
			response    []byte
			settled     []int
			refunded    bool
		}{
			{
				name:        "streams pcm audio and settles billed chars (Han=2)",
				channelType: constant.ChannelTypeDeepSeek,
				body:        `{"text":"你好hi","voice_id":"stella","format":"pcm","filter_markdown":true}`,
				wantTokens:  0,
				status:      http.StatusOK,
				contentType: "audio/pcm",
				response:    pcmSample,
				settled:     []int{450},
			},
			{
				name:        "relay via New API channel",
				channelType: constant.ChannelTypeNewAPI,
				body:        `{"text":"hello","voice_id":"tide","format":"pcm"}`,
				wantTokens:  0,
				status:      http.StatusOK,
				contentType: "audio/pcm",
				response:    pcmSample,
				settled:     []int{375},
			},
			{
				name:        "empty upstream audio refunds reservation",
				channelType: constant.ChannelTypeDeepSeek,
				body:        `{"text":"hello"}`,
				wantTokens:  0,
				status:      http.StatusOK,
				contentType: "audio/pcm",
				response:    nil,
				refunded:    true,
			},
			{
				name:        "upstream 400 error preserves status without settlement",
				channelType: constant.ChannelTypeDeepSeek,
				body:        "{\"text\":\"```code```\"}",
				wantTokens:  0,
				status:      http.StatusBadRequest,
				contentType: "application/json",
				response:    []byte(`{"error":{"message":"no readable text","type":"invalid_request_error"}}`),
			},
			{
				name:        "unsupported channel fails retryably without sending",
				channelType: constant.ChannelTypeOpenAI,
				body:        `{"text":"hello"}`,
				wantTokens:  0,
			},
		}

		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				var gotPath, gotContentType string
				var gotBody []byte
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					gotPath = r.URL.Path
					gotContentType = r.Header.Get("Content-Type")
					gotBody, _ = io.ReadAll(r.Body)
					if tc.contentType != "" {
						w.Header().Set("Content-Type", tc.contentType)
					}
					w.WriteHeader(tc.status)
					if len(tc.response) > 0 {
						_, _ = w.Write(tc.response)
					}
				}))
				t.Cleanup(upstream.Close)

				recorder := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(recorder)
				c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/tts", strings.NewReader(tc.body))
				c.Request.Header.Set("Content-Type", "application/json")
				common.SetContextKey(c, constant.ContextKeyOriginalModel, constant.DeepSeekTTSModel)
				common.SetContextKey(c, constant.ContextKeyUsingGroup, "default")
				common.SetContextKey(c, constant.ContextKeyUserGroup, "default")
				common.SetContextKey(c, constant.ContextKeyChannelType, tc.channelType)
				common.SetContextKey(c, constant.ContextKeyChannelBaseUrl, upstream.URL)
				common.SetContextKey(c, constant.ContextKeyChannelKey, "sk-test")

				request, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
				require.NoError(t, err)
				info, err := relaycommon.GenRelayInfo(c, types.RelayFormatDeepSeekTools, request, nil)
				require.NoError(t, err)
				tokens, err := service.CountRequestToken(c, request.GetTokenCountMeta(), info)
				require.NoError(t, err)
				assert.Equal(t, tc.wantTokens, tokens)
				_, err = helper.ModelPriceHelper(c, info, tokens, request.GetTokenCountMeta())
				require.NoError(t, err)

				settlement := &recordedSettlement{}
				info.Billing = settlement

				apiErr := DeepSeekToolsHelper(c, info)
				if tc.status == 0 {
					require.NotNil(t, apiErr)
					assert.False(t, types.IsSkipRetryError(apiErr))
					assert.Empty(t, gotPath)
					return
				}
				assert.Equal(t, "/v1/tools/tts", gotPath)
				assert.Equal(t, "application/json", gotContentType)
				assert.Equal(t, tc.body, string(gotBody))
				assert.Equal(t, tc.settled, settlement.settled)
				assert.Equal(t, tc.refunded, settlement.refunded)
				if tc.status != http.StatusOK {
					require.NotNil(t, apiErr)
					assert.Equal(t, tc.status, apiErr.StatusCode)
					return
				}
				require.Nil(t, apiErr)
				assert.Equal(t, http.StatusOK, recorder.Code)
				assert.Equal(t, tc.contentType, recorder.Header().Get("Content-Type"))
				assert.Equal(t, tc.response, recorder.Body.Bytes())
			})
		}
	})

	t.Run("validation rejects invalid inputs before upstream", func(t *testing.T) {
		t.Run("empty text returns 400 error", func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/tts", strings.NewReader(`{"text":"   "}`))
			c.Request.Header.Set("Content-Type", "application/json")
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "text is required")
			assert.False(t, common.IsRequestBodyTooLargeError(err))
		})

		t.Run("exceeds 10000 billed chars with Han weighting returns 400 error", func(t *testing.T) {
			body := `{"text":"` + strings.Repeat("中", 5001) + `"}`
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/tts", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "10000 billed characters")
			assert.False(t, common.IsRequestBodyTooLargeError(err))
		})

		t.Run("exceeds 64 KiB body returns RequestBodyTooLarge (413)", func(t *testing.T) {
			oversized := `{"text":"hi","extra":"` + strings.Repeat("a", helper.DeepSeekTTSMaxBodyBytes) + `"}`
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/tools/tts", strings.NewReader(oversized))
			c.Request.Header.Set("Content-Type", "application/json")
			_, err := helper.GetAndValidateRequest(c, types.RelayFormatDeepSeekTools)
			require.Error(t, err)
			assert.True(t, common.IsRequestBodyTooLargeError(err))
		})
	})
}
