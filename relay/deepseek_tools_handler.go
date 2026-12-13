package relay

import (
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"

	"github.com/MoeForge/moego/ojson"
	"github.com/gin-gonic/gin"
)

// DeepSeekToolsHelper relays the DeepSeek Search, Fetch, ASR, and TTS APIs:
// Search/Fetch forward raw JSON and settle at their per-request price;
// ASR forwards raw multipart/form-data preserving the boundary and settles
// by clamped billed seconds (ceil(duration_ms/1000));
// TTS forwards raw JSON, streams upstream audio bytes, and settles by
// validated billed characters.
// SupportsDeepSeekToolsChannel reports whether channelType supports the
// /v1/tools/{search,fetch,asr,tts} endpoints.
func SupportsDeepSeekToolsChannel(channelType int) bool {
	switch channelType {
	case constant.ChannelTypeDeepSeek,
		constant.ChannelTypeNewAPI,
		constant.ChannelTypeSub2API,
		constant.ChannelTypeAdvancedCustom:
		return true
	default:
		return false
	}
}

// IsDeepSeekToolsJSONBillable reports whether a 2xx /v1/tools/search or
// /v1/tools/fetch response carries billable results or page content.
func IsDeepSeekToolsJSONBillable(relayMode int, responseBody []byte) bool {
	switch relayMode {
	case relayconstant.RelayModeToolsFetch:
		return ojson.GetBytes(responseBody, "content").String() != ""
	default:
		results := ojson.GetBytes(responseBody, "results")
		return results.IsArray() && len(results.Array()) > 0
	}
}

func DeepSeekToolsHelper(c *gin.Context, info *relaycommon.RelayInfo) (newAPIError *types.NewAPIError) {
	info.InitChannelMeta(c)

	if !SupportsDeepSeekToolsChannel(info.ChannelType) {
		// Allow retry onto another channel that may support this endpoint.
		return types.NewError(
			fmt.Errorf("channel does not support %s", c.Request.URL.Path),
			types.ErrorCodeInvalidRequest,
		)
	}

	switch info.RelayMode {
	case relayconstant.RelayModeToolsASR:
		return deepSeekToolsASRHelper(c, info)
	case relayconstant.RelayModeToolsTTS:
		return deepSeekToolsTTSHelper(c, info)
	}

	request, ok := info.Request.(*dto.DeepSeekToolsRequest)
	if !ok {
		return types.NewErrorWithStatusCode(
			fmt.Errorf("invalid request type, expected *dto.DeepSeekToolsRequest, got %T", info.Request),
			types.ErrorCodeInvalidRequest,
			http.StatusBadRequest,
			types.ErrOptionWithSkipRetry(),
		)
	}

	err := helper.ModelMappedHelper(c, info, request)
	if err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}

	jsonData, err := buildAlphaSearchRequestBody(request.RawBody, info.OriginModelName, info.UpstreamModelName)
	if err != nil {
		return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
	}

	if len(info.ParamOverride) > 0 {
		jsonData, err = relaycommon.ApplyParamOverrideWithRelayInfo(jsonData, info)
		if err != nil {
			return newAPIErrorFromParamOverride(err)
		}
	}

	logger.LogDebug(c, "requestBody: %s", jsonData)
	body, closer, err := relaycommon.NewOutboundJSONBody(jsonData)
	if err != nil {
		return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
	}
	defer closer.Close()

	adaptor := GetAdaptor(info.ApiType)
	if adaptor == nil {
		return types.NewError(fmt.Errorf("invalid api type: %d", info.ApiType), types.ErrorCodeInvalidApiType, types.ErrOptionWithSkipRetry())
	}
	adaptor.Init(info)

	resp, err := adaptor.DoRequest(c, info, body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}

	statusCodeMappingStr := c.GetString("status_code_mapping")
	httpResp, ok := resp.(*http.Response)
	if !ok || httpResp == nil {
		return types.NewOpenAIError(errors.New("invalid http response"), types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		newAPIError = service.RelayErrorHandler(c.Request.Context(), httpResp, false)
		service.ResetStatusCode(newAPIError, statusCodeMappingStr)
		return newAPIError
	}

	responseBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError, types.ErrOptionWithSkipRetry())
	}
	service.IOCopyBytesGracefully(c, httpResp, responseBody)

	// DeepSeek bills a successful request only when it returns something: a
	// non-empty results array for Search, page content for Fetch. A billable
	// call settles at the routing name's request price; any other response
	// releases the reservation.
	if !IsDeepSeekToolsJSONBillable(info.RelayMode, responseBody) {
		if info.Billing != nil {
			info.Billing.Refund(c)
		}
		return nil
	}

	service.PostTextConsumeQuota(c, info, &dto.Usage{}, nil)
	return nil
}

func deepSeekToolsASRHelper(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	request, ok := info.Request.(*dto.DeepSeekToolsASRRequest)
	if !ok {
		return types.NewErrorWithStatusCode(
			fmt.Errorf("invalid request type, expected *dto.DeepSeekToolsASRRequest, got %T", info.Request),
			types.ErrorCodeInvalidRequest,
			http.StatusBadRequest,
			types.ErrOptionWithSkipRetry(),
		)
	}

	if err := helper.ModelMappedHelper(c, info, request); err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}

	storage, err := common.GetBodyStorage(c)
	if err != nil {
		return types.NewErrorWithStatusCode(err, types.ErrorCodeReadRequestBodyFailed, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
	}
	body := common.NewReplayableBodyReader(storage)

	adaptor := GetAdaptor(info.ApiType)
	if adaptor == nil {
		return types.NewError(fmt.Errorf("invalid api type: %d", info.ApiType), types.ErrorCodeInvalidApiType, types.ErrOptionWithSkipRetry())
	}
	adaptor.Init(info)

	resp, err := adaptor.DoRequest(c, info, body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}

	statusCodeMappingStr := c.GetString("status_code_mapping")
	httpResp, ok := resp.(*http.Response)
	if !ok || httpResp == nil {
		return types.NewOpenAIError(errors.New("invalid http response"), types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		newAPIError := service.RelayErrorHandler(c.Request.Context(), httpResp, false)
		service.ResetStatusCode(newAPIError, statusCodeMappingStr)
		return newAPIError
	}

	responseBody, err := io.ReadAll(httpResp.Body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError, types.ErrOptionWithSkipRetry())
	}
	service.IOCopyBytesGracefully(c, httpResp, responseBody)

	billedSec := ResolveDeepSeekASRBilledSeconds(responseBody, request.AudioDurationSec)
	if billedSec <= 0 {
		if info.Billing != nil {
			info.Billing.Refund(c)
		}
		return nil
	}

	service.PostTextConsumeQuota(c, info, &dto.Usage{
		PromptTokens: billedSec,
		TotalTokens:  billedSec,
	}, nil)
	return nil
}

// ResolveDeepSeekASRBilledSeconds derives billed seconds from DeepSeek's
// duration_ms response field, clamped to [0, DeepSeekASRMaxDurationMs],
// falling back to the validated request duration when absent or non-numeric.
func ResolveDeepSeekASRBilledSeconds(responseBody []byte, fallbackSec float64) int {
	res := ojson.GetBytes(responseBody, "duration_ms")
	if res.Exists() && res.Type == ojson.Number {
		ms := res.Float()
		if !math.IsNaN(ms) {
			if ms <= 0 {
				return 0
			}
			maxMs := float64(helper.DeepSeekASRMaxDurationMs)
			if ms > maxMs {
				ms = maxMs
			}
			return common.QuotaRound(math.Ceil(ms / 1000.0))
		}
	}
	if math.IsNaN(fallbackSec) || math.IsInf(fallbackSec, 0) || fallbackSec <= 0 {
		return 0
	}
	if fallbackSec > helper.DeepSeekASRMaxDurationSeconds {
		fallbackSec = helper.DeepSeekASRMaxDurationSeconds
	}
	return common.QuotaRound(math.Ceil(fallbackSec))
}

func deepSeekToolsTTSHelper(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	request, ok := info.Request.(*dto.DeepSeekToolsTTSRequest)
	if !ok {
		return types.NewErrorWithStatusCode(
			fmt.Errorf("invalid request type, expected *dto.DeepSeekToolsTTSRequest, got %T", info.Request),
			types.ErrorCodeInvalidRequest,
			http.StatusBadRequest,
			types.ErrOptionWithSkipRetry(),
		)
	}

	if err := helper.ModelMappedHelper(c, info, request); err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}

	jsonData, err := buildAlphaSearchRequestBody(request.RawBody, info.OriginModelName, info.UpstreamModelName)
	if err != nil {
		return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
	}

	if len(info.ParamOverride) > 0 {
		jsonData, err = relaycommon.ApplyParamOverrideWithRelayInfo(jsonData, info)
		if err != nil {
			return newAPIErrorFromParamOverride(err)
		}
	}

	body, closer, err := relaycommon.NewOutboundJSONBody(jsonData)
	if err != nil {
		return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
	}
	defer closer.Close()

	adaptor := GetAdaptor(info.ApiType)
	if adaptor == nil {
		return types.NewError(fmt.Errorf("invalid api type: %d", info.ApiType), types.ErrorCodeInvalidApiType, types.ErrOptionWithSkipRetry())
	}
	adaptor.Init(info)

	resp, err := adaptor.DoRequest(c, info, body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}

	statusCodeMappingStr := c.GetString("status_code_mapping")
	httpResp, ok := resp.(*http.Response)
	if !ok || httpResp == nil {
		return types.NewOpenAIError(errors.New("invalid http response"), types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		newAPIError := service.RelayErrorHandler(c.Request.Context(), httpResp, false)
		service.ResetStatusCode(newAPIError, statusCodeMappingStr)
		return newAPIError
	}

	copyHeaders := func() {
		for k, v := range httpResp.Header {
			if len(v) == 0 || !service.ShouldCopyUpstreamHeader(c, k, v) {
				continue
			}
			c.Writer.Header().Set(k, v[0])
		}
		c.Writer.WriteHeader(httpResp.StatusCode)
	}

	buf := make([]byte, 32*1024)
	var wroteHeader bool
	var writtenBytes int64
	for {
		n, readErr := httpResp.Body.Read(buf)
		if n > 0 {
			if !wroteHeader {
				copyHeaders()
				wroteHeader = true
			}
			if _, writeErr := c.Writer.Write(buf[:n]); writeErr != nil {
				logger.LogError(c, common.LogText("failed to write TTS response: %s", writeErr.Error()))
				break
			}
			c.Writer.Flush()
			writtenBytes += int64(n)
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				if !wroteHeader {
					return types.NewOpenAIError(readErr, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError)
				}
				logger.LogError(c, common.LogText("failed to read TTS response stream: %s", readErr.Error()))
			}
			break
		}
	}

	if !wroteHeader {
		copyHeaders()
		c.Writer.Flush()
	}

	if writtenBytes == 0 || request.BilledChars <= 0 {
		if info.Billing != nil {
			info.Billing.Refund(c)
		}
		return nil
	}

	service.PostTextConsumeQuota(c, info, &dto.Usage{
		PromptTokens: request.BilledChars,
		TotalTokens:  request.BilledChars,
	}, nil)
	return nil
}
