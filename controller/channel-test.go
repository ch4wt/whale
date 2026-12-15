package controller

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/relay"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	hosttypes "github.com/QuantumNous/new-api/types"

	"github.com/MoeForge/moego/ojson"
	"github.com/samber/lo"

	"github.com/gin-gonic/gin"
)

type testResult struct {
	context     *gin.Context
	localErr    error
	newAPIError *types.NewAPIError
}

func normalizeChannelTestEndpoint(channel *model.Channel, endpointType string) string {
	normalized := strings.TrimSpace(endpointType)
	if normalized != "" {
		return normalized
	}
	if channel != nil && channel.Type == constant.ChannelTypeCodex {
		return string(constant.EndpointTypeOpenAIResponse)
	}
	return normalized
}

func resolveChannelTestUserID(c *gin.Context) (int, error) {
	if c != nil {
		if userID := c.GetInt("id"); userID > 0 {
			return userID, nil
		}
	}

	var rootUser model.User
	if err := model.DB.Select("id").Where("role = ?", common.RoleRootUser).First(&rootUser).Error; err != nil {
		return 0, fmt.Errorf("failed to resolve channel test user: %w", err)
	}
	if rootUser.Id == 0 {
		return 0, errors.New("failed to resolve channel test user")
	}
	return rootUser.Id, nil
}

func testChannel(ctx context.Context, channel *model.Channel, testUserID int, testModel string, endpointType string, isStream bool) testResult {
	if ctx == nil {
		ctx = context.Background()
	}
	tik := time.Now()
	var unsupportedTestChannelTypes = []int{
		constant.ChannelTypeMidjourney,
		constant.ChannelTypeMidjourneyPlus,
		constant.ChannelTypeSunoAPI,
		constant.ChannelTypeKling,
		constant.ChannelTypeJimeng,
		constant.ChannelTypeDoubaoVideo,
		constant.ChannelTypeVidu,
		constant.ChannelTypeTaskPlugin,
	}
	if lo.Contains(unsupportedTestChannelTypes, channel.Type) {
		channelTypeName := constant.GetChannelTypeName(channel.Type)
		return testResult{
			localErr: fmt.Errorf("%s channel test is not supported", channelTypeName),
		}
	}
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)

	testModel = strings.TrimSpace(testModel)
	if testModel == "" {
		if channel.TestModel != nil && *channel.TestModel != "" {
			testModel = strings.TrimSpace(*channel.TestModel)
		} else {
			models := channel.GetModels()
			if len(models) > 0 {
				testModel = strings.TrimSpace(models[0])
			}
			if testModel == "" {
				testModel = "gpt-4o-mini"
			}
		}
	}

	endpointType = normalizeChannelTestEndpoint(channel, endpointType)

	requestPath := "/v1/chat/completions"

	// 如果指定了端点类型，使用指定的端点类型
	if endpointType != "" {
		if endpointInfo, ok := common.GetDefaultEndpointInfo(constant.EndpointType(endpointType)); ok {
			requestPath = endpointInfo.Path
		}
	} else {
		// 如果没有指定端点类型，使用原有的自动检测逻辑

		if strings.Contains(strings.ToLower(testModel), "rerank") {
			requestPath = "/v1/rerank"
		}

		// 先判断是否为 Embedding 模型
		if strings.Contains(strings.ToLower(testModel), "embedding") ||
			strings.HasPrefix(testModel, "m3e") || // m3e 系列模型
			strings.Contains(testModel, "bge-") || // bge 系列模型
			strings.Contains(testModel, "embed") ||
			channel.Type == constant.ChannelTypeMokaAI { // 其他 embedding 模型
			requestPath = "/v1/embeddings" // 修改请求路径
		}

		// VolcEngine 图像生成模型
		if channel.Type == constant.ChannelTypeVolcEngine && strings.Contains(testModel, "seedream") {
			requestPath = "/v1/images/generations"
		}

		// responses-only models
		if strings.Contains(strings.ToLower(testModel), "codex") {
			requestPath = "/v1/responses"
		}

		// DeepSeek Tools endpoints (/v1/tools/{search,fetch,asr,tts})
		switch strings.ToLower(testModel) {
		case constant.DeepSeekSearchModel:
			requestPath = "/v1/tools/search"
		case constant.DeepSeekFetchModel:
			requestPath = "/v1/tools/fetch"
		case constant.DeepSeekASRModel:
			requestPath = "/v1/tools/asr"
		case constant.DeepSeekTTSModel:
			requestPath = "/v1/tools/tts"
		case constant.DeepSeekFilesOCRModel:
			requestPath = "/v1/files"
		}

	}
	// Gemini 原生流式通过 URL action（:streamGenerateContent）表达而非请求体字段，
	// GeminiChatRequest.IsStream 依据请求 URL 判定，合成请求路径需与生产入口保持一致
	if isStream && constant.EndpointType(endpointType) == constant.EndpointTypeGemini {
		requestPath = strings.Replace(requestPath, ":generateContent", ":streamGenerateContent", 1)
	}
	isDeepSeekFilesTest := constant.EndpointType(endpointType) == constant.EndpointTypeDeepSeekFilesOCR || requestPath == "/v1/files"
	reqMethod := http.MethodPost
	reqTarget := requestPath
	if isDeepSeekFilesTest {
		reqMethod = http.MethodGet
		reqTarget = "/v1/files?limit=1"
	}
	c.Request = httptest.NewRequestWithContext(ctx, reqMethod, reqTarget, nil)

	cache, err := model.GetUserCache(testUserID)
	if err != nil {
		return testResult{
			localErr:    err,
			newAPIError: nil,
		}
	}
	cache.WriteContext(c)
	c.Set("id", testUserID)

	//c.Request.Header.Set("Authorization", "Bearer "+channel.Key)
	if !isDeepSeekFilesTest {
		c.Request.Header.Set("Content-Type", "application/json")
	}
	c.Set("channel", channel.Type)
	c.Set("base_url", channel.GetBaseURL())
	group, _ := model.GetUserGroup(testUserID, false)
	c.Set("group", group)

	newAPIError := middleware.SetupContextForSelectedChannel(c, channel, testModel)
	if newAPIError != nil {
		return testResult{
			context:     c,
			localErr:    newAPIError,
			newAPIError: newAPIError,
		}
	}
	if isDeepSeekFilesTest {
		return testDeepSeekFilesChannel(c, channel, testUserID, testModel, endpointType, tik)
	}

	// Determine relay format based on endpoint type or request path
	var relayFormat types.RelayFormat
	if endpointType != "" {
		// 根据指定的端点类型设置 relayFormat
		switch constant.EndpointType(endpointType) {
		case constant.EndpointTypeOpenAI:
			relayFormat = types.RelayFormatOpenAI
		case constant.EndpointTypeOpenAIResponse:
			relayFormat = types.RelayFormatOpenAIResponses
		case constant.EndpointTypeOpenAIResponseCompact:
			relayFormat = types.RelayFormatOpenAIResponsesCompaction
		case constant.EndpointTypeAnthropic:
			relayFormat = types.RelayFormatClaude
		case constant.EndpointTypeGemini:
			relayFormat = types.RelayFormatGemini
		case constant.EndpointTypeJinaRerank:
			relayFormat = types.RelayFormatRerank
		case constant.EndpointTypeImageGeneration:
			relayFormat = types.RelayFormatOpenAIImage
		case constant.EndpointTypeEmbeddings:
			relayFormat = types.RelayFormatEmbedding
		case constant.EndpointTypeDeepSeekToolsSearch,
			constant.EndpointTypeDeepSeekToolsFetch,
			constant.EndpointTypeDeepSeekToolsASR,
			constant.EndpointTypeDeepSeekToolsTTS:
			relayFormat = types.RelayFormatDeepSeekTools
		default:
			relayFormat = types.RelayFormatOpenAI
		}
	} else {
		// 根据请求路径自动检测
		relayFormat = types.RelayFormatOpenAI
		if c.Request.URL.Path == "/v1/embeddings" {
			relayFormat = types.RelayFormatEmbedding
		}
		if c.Request.URL.Path == "/v1/images/generations" {
			relayFormat = types.RelayFormatOpenAIImage
		}
		if c.Request.URL.Path == "/v1/messages" {
			relayFormat = types.RelayFormatClaude
		}
		if strings.Contains(c.Request.URL.Path, "/v1beta/models") {
			relayFormat = types.RelayFormatGemini
		}
		if c.Request.URL.Path == "/v1/rerank" || c.Request.URL.Path == "/rerank" {
			relayFormat = types.RelayFormatRerank
		}
		if c.Request.URL.Path == "/v1/responses" {
			relayFormat = types.RelayFormatOpenAIResponses
		}
		if strings.HasPrefix(c.Request.URL.Path, "/v1/responses/compact") {
			relayFormat = types.RelayFormatOpenAIResponsesCompaction
		}
		if strings.HasPrefix(c.Request.URL.Path, "/v1/tools/") {
			relayFormat = types.RelayFormatDeepSeekTools
		}
	}

	request := buildTestRequest(testModel, endpointType, channel, isStream)
	var asrMultipartBody []byte
	if requestPath == "/v1/tools/asr" {
		multipartBody, multipartContentType, wavSize, multipartErr := buildDeepSeekASRTestMultipart()
		if multipartErr != nil {
			return testResult{
				context:     c,
				localErr:    multipartErr,
				newAPIError: types.NewError(multipartErr, types.ErrorCodeConvertRequestFailed),
			}
		}
		asrMultipartBody = multipartBody
		c.Request.Header.Set("Content-Type", multipartContentType)
		if asrReq, ok := request.(*dto.DeepSeekToolsASRRequest); ok {
			asrReq.FileSize = wavSize
		}
	}

	info, err := relaycommon.GenRelayInfo(c, relayFormat, request, nil)

	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeGenRelayInfoFailed),
		}
	}

	info.IsChannelTest = true
	info.InitChannelMeta(c)

	err = attachTestBillingRequestInput(info, request)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeJsonMarshalFailed),
		}
	}

	err = helper.ModelMappedHelper(c, info, request)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeChannelModelMappedError),
		}
	}
	if err := helper.ApplyReasoningModelSuffix(c, info, request); err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewErrorWithStatusCode(err, types.ErrorCodeConvertRequestFailed, http.StatusBadRequest, types.ErrOptionWithSkipRetry()),
		}
	}

	testModel = info.UpstreamModelName
	// 更新请求中的模型名称
	request.SetModelName(testModel)

	apiType, _ := common.ChannelType2APIType(channel.Type)
	if info.RelayFormat == types.RelayFormatDeepSeekTools && !relay.SupportsDeepSeekToolsChannel(channel.Type) {
		err := fmt.Errorf("channel does not support %s", requestPath)
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeInvalidRequest),
		}
	}
	if info.RelayMode == relayconstant.RelayModeResponsesCompact &&
		!common.SupportsResponsesCompact(channel.Type, apiType) {
		return testResult{
			context:     c,
			localErr:    fmt.Errorf("responses compaction test is not supported for api type %d", apiType),
			newAPIError: types.NewError(fmt.Errorf("unsupported api type: %d", apiType), types.ErrorCodeInvalidApiType),
		}
	}
	adaptor := relay.GetAdaptor(apiType)
	if adaptor == nil {
		return testResult{
			context:     c,
			localErr:    fmt.Errorf("invalid api type: %d, adaptor is nil", apiType),
			newAPIError: types.NewError(fmt.Errorf("invalid api type: %d, adaptor is nil", apiType), types.ErrorCodeInvalidApiType),
		}
	}

	//// 创建一个用于日志的 info 副本，移除 ApiKey
	//logInfo := info
	//logInfo.ApiKey = ""
	common.SysLog(common.LogText("testing channel %d with model %s , info %+v ", channel.Id, testModel, info.ToString()))

	priceData, err := helper.ModelPriceHelper(c, info, 0, request.GetTokenCountMeta())
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeModelPriceError, types.ErrOptionWithStatusCode(http.StatusBadRequest)),
		}
	}

	adaptor.Init(info)

	var requestBody io.Reader
	if info.RelayMode == relayconstant.RelayModeToolsASR {
		requestBody = bytes.NewReader(asrMultipartBody)
		c.Request.Body = io.NopCloser(bytes.NewReader(asrMultipartBody))
	} else {
		var jsonData []byte
		if info.RelayFormat == types.RelayFormatDeepSeekTools {
			jsonData, err = extractDeepSeekToolsTestBody(request)
			if err != nil {
				return testResult{
					context:     c,
					localErr:    err,
					newAPIError: types.NewError(err, types.ErrorCodeConvertRequestFailed),
				}
			}
		} else {
			var convertedRequest any
			// 根据 RelayMode 选择正确的转换函数
			switch info.RelayMode {
			case relayconstant.RelayModeEmbeddings:
				// Embedding 请求 - request 已经是正确的类型
				if embeddingReq, ok := request.(*dto.EmbeddingRequest); ok {
					convertedRequest, err = adaptor.ConvertEmbeddingRequest(c, info, *embeddingReq)
				} else {
					return testResult{
						context:     c,
						localErr:    errors.New("invalid embedding request type"),
						newAPIError: types.NewError(errors.New("invalid embedding request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			case relayconstant.RelayModeImagesGenerations:
				// 图像生成请求 - request 已经是正确的类型
				if imageReq, ok := request.(*dto.ImageRequest); ok {
					convertedRequest, err = adaptor.ConvertImageRequest(c, info, *imageReq)
				} else {
					return testResult{
						context:     c,
						localErr:    errors.New("invalid image request type"),
						newAPIError: types.NewError(errors.New("invalid image request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			case relayconstant.RelayModeRerank:
				// Rerank 请求 - request 已经是正确的类型
				if rerankReq, ok := request.(*dto.RerankRequest); ok {
					convertedRequest, err = adaptor.ConvertRerankRequest(c, info.RelayMode, *rerankReq)
				} else {
					return testResult{
						context:     c,
						localErr:    errors.New("invalid rerank request type"),
						newAPIError: types.NewError(errors.New("invalid rerank request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			case relayconstant.RelayModeResponses:
				// Response 请求 - request 已经是正确的类型
				if responseReq, ok := request.(*dto.OpenAIResponsesRequest); ok {
					convertedRequest, err = adaptor.ConvertOpenAIResponsesRequest(c, info, *responseReq)
				} else {
					return testResult{
						context:     c,
						localErr:    errors.New("invalid response request type"),
						newAPIError: types.NewError(errors.New("invalid response request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			case relayconstant.RelayModeResponsesCompact:
				// Response compaction request - convert to OpenAIResponsesRequest before adapting
				switch req := request.(type) {
				case *dto.OpenAIResponsesCompactionRequest:
					convertedRequest, err = adaptor.ConvertOpenAIResponsesRequest(c, info, dto.OpenAIResponsesRequest{
						Model:              req.Model,
						Input:              req.Input,
						Instructions:       req.Instructions,
						PreviousResponseID: req.PreviousResponseID,
					})
				case *dto.OpenAIResponsesRequest:
					convertedRequest, err = adaptor.ConvertOpenAIResponsesRequest(c, info, *req)
				default:
					return testResult{
						context:     c,
						localErr:    errors.New("invalid response compaction request type"),
						newAPIError: types.NewError(errors.New("invalid response compaction request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			default:
				switch req := request.(type) {
				case *dto.GeneralOpenAIRequest:
					convertedRequest, err = adaptor.ConvertOpenAIRequest(c, info, req)
				case *dto.ClaudeRequest:
					convertedRequest, err = adaptor.ConvertClaudeRequest(c, info, req)
				case *dto.GeminiChatRequest:
					convertedRequest, err = adaptor.ConvertGeminiRequest(c, info, req)
				default:
					return testResult{
						context:     c,
						localErr:    errors.New("invalid chat request type"),
						newAPIError: types.NewError(errors.New("invalid chat request type"), types.ErrorCodeConvertRequestFailed),
					}
				}
			}

			if err != nil {
				return testResult{
					context:     c,
					localErr:    err,
					newAPIError: types.NewError(err, types.ErrorCodeConvertRequestFailed),
				}
			}
			jsonData, err = common.Marshal(convertedRequest)
			if err != nil {
				return testResult{
					context:     c,
					localErr:    err,
					newAPIError: types.NewError(err, types.ErrorCodeJsonMarshalFailed),
				}
			}
		}

		//jsonData, err = relaycommon.RemoveDisabledFields(jsonData, info.ChannelOtherSettings)
		//if err != nil {
		//	return testResult{
		//		context:     c,
		//		localErr:    err,
		//		newAPIError: types.NewError(err, types.ErrorCodeConvertRequestFailed),
		//	}
		//}

		if len(info.ParamOverride) > 0 {
			jsonData, err = relaycommon.ApplyParamOverrideWithRelayInfo(jsonData, info)
			if err != nil {
				if fixedErr, ok := relaycommon.AsParamOverrideReturnError(err); ok {
					return testResult{
						context:     c,
						localErr:    fixedErr,
						newAPIError: relaycommon.NewAPIErrorFromParamOverride(fixedErr),
					}
				}
				return testResult{
					context:     c,
					localErr:    err,
					newAPIError: types.NewError(err, types.ErrorCodeChannelParamOverrideInvalid),
				}
			}
		}

		requestBody = bytes.NewBuffer(jsonData)
		c.Request.Body = io.NopCloser(bytes.NewBuffer(jsonData))
	}
	resp, err := adaptor.DoRequest(c, info, requestBody)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError),
		}
	}
	var httpResp *http.Response
	if resp != nil {
		httpResp = resp.(*http.Response)
		if httpResp.StatusCode < http.StatusOK || httpResp.StatusCode >= http.StatusMultipleChoices {
			err := service.RelayErrorHandler(c.Request.Context(), httpResp, true)
			common.SysError(common.LogText(
				"channel test bad response: channel_id=%d name=%s type=%d model=%s endpoint_type=%s status=%d err=%v",
				channel.Id,
				channel.Name,
				channel.Type,
				testModel,
				endpointType,
				httpResp.StatusCode,
				err,
			))
			return testResult{
				context:     c,
				localErr:    err,
				newAPIError: types.NewOpenAIError(err, types.ErrorCodeBadResponse, http.StatusInternalServerError),
			}
		}
	}
	var (
		usage    *dto.Usage
		respBody []byte
		billable = true
	)
	if info.RelayFormat == types.RelayFormatDeepSeekTools {
		if httpResp == nil || httpResp.Body == nil {
			err := errors.New("invalid http response")
			return testResult{
				context:     c,
				localErr:    err,
				newAPIError: types.NewOpenAIError(err, types.ErrorCodeBadResponse, http.StatusInternalServerError),
			}
		}
		var readErr error
		respBody, readErr = readTestResponseBody(httpResp.Body, false)
		if readErr != nil {
			return testResult{
				context:     c,
				localErr:    readErr,
				newAPIError: types.NewOpenAIError(readErr, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError),
			}
		}
		var bodyErr error
		usage, billable, bodyErr = validateDeepSeekToolsTestResponse(info, httpResp.Header.Get("Content-Type"), respBody, request)
		if bodyErr != nil {
			return testResult{
				context:     c,
				localErr:    bodyErr,
				newAPIError: types.NewOpenAIError(bodyErr, types.ErrorCodeBadResponseBody, http.StatusInternalServerError),
			}
		}
	} else {
		usageA, respErr := adaptor.DoResponse(c, httpResp, info)
		if respErr != nil {
			return testResult{
				context:     c,
				localErr:    respErr,
				newAPIError: respErr,
			}
		}
		var usageErr error
		usage, usageErr = coerceTestUsage(usageA, isStream, info.GetEstimatePromptTokens())
		if usageErr != nil {
			return testResult{
				context:     c,
				localErr:    usageErr,
				newAPIError: types.NewOpenAIError(usageErr, types.ErrorCodeBadResponseBody, http.StatusInternalServerError),
			}
		}
		result := w.Result()
		respBody, err = readTestResponseBody(result.Body, isStream)
		if err != nil {
			return testResult{
				context:     c,
				localErr:    err,
				newAPIError: types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError),
			}
		}
		if bodyErr := validateTestResponseBody(respBody, isStream); bodyErr != nil {
			return testResult{
				context:     c,
				localErr:    bodyErr,
				newAPIError: types.NewOpenAIError(bodyErr, types.ErrorCodeBadResponseBody, http.StatusInternalServerError),
			}
		}
	}
	info.SetEstimatePromptTokens(usage.PromptTokens)

	var (
		quota        int
		tieredResult *billingexpr.TieredResult
	)
	if billable {
		quota, tieredResult = settleTestQuota(info, priceData, usage)
	}
	tok := time.Now()
	milliseconds := tok.Sub(tik).Milliseconds()
	consumedTime := float64(milliseconds) / 1000.0
	other := buildTestLogOther(c, info, priceData, usage, tieredResult)
	actualCostQuota := model.ComputeActualCostQuota(quota, channel.GetCostRatio())
	model.RecordConsumeLog(c, testUserID, model.RecordConsumeLogParams{
		ChannelId:        channel.Id,
		PromptTokens:     usage.PromptTokens,
		CompletionTokens: usage.CompletionTokens,
		ModelName:        info.OriginModelName,
		TokenName:        "Model test",
		Quota:            quota,
		BaseQuota:        quota,
		ActualCostQuota:  actualCostQuota,
		CostRatioApplied: true,
		PaidQuotaUsed:    0,
		GiftQuotaUsed:    0,
		CostCategory:     model.LogCostCategorySystemTest,
		Content:          []*common.Message{common.NewMessage("Model test")},
		UseTimeSeconds:   int(consumedTime),
		IsStream:         info.IsStream,
		Group:            info.UsingGroup,
		Other:            other,
	})
	loggedResp := string(respBody)
	if info.RelayMode == relayconstant.RelayModeToolsTTS {
		loggedResp = fmt.Sprintf("[audio bytes: %d]", len(respBody))
	}
	common.SysLog(common.LogText("testing channel #%d, response: \n%s", channel.Id, loggedResp))
	return testResult{
		context:     c,
		localErr:    nil,
		newAPIError: nil,
	}
}

func testDeepSeekFilesChannel(c *gin.Context, channel *model.Channel, testUserID int, testModel string, endpointType string, tik time.Time) testResult {
	if !slices.Contains(deepSeekFilesCapableChannelTypes, channel.Type) {
		err := errors.New("channel does not support /v1/files")
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeInvalidRequest),
		}
	}

	c.Request.Header.Set("Accept", "application/json")
	c.Request.Header.Set("anthropic-beta", "files-api-2025-04-14")

	info, err := relaycommon.GenRelayInfo(c, types.RelayFormatDeepSeekTools, nil, nil)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeGenRelayInfoFailed),
		}
	}
	info.OriginModelName = testModel
	info.IsChannelTest = true
	info.InitChannelMeta(c)

	if err := helper.ModelMappedHelper(c, info, nil); err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeChannelModelMappedError),
		}
	}

	common.SysLog(common.LogText("testing channel %d with model %s , info %+v ", channel.Id, info.UpstreamModelName, info.ToString()))

	priceData, err := helper.ModelPriceHelper(c, info, 0, nil)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewError(err, types.ErrorCodeModelPriceError, types.ErrOptionWithStatusCode(http.StatusBadRequest)),
		}
	}

	apiKey := common.GetContextKeyString(c, constant.ContextKeyChannelKey)
	if apiKey == "" {
		var apiErr *types.NewAPIError
		apiKey, _, apiErr = channel.GetNextEnabledKey()
		if apiErr != nil {
			return testResult{
				context:     c,
				localErr:    apiErr,
				newAPIError: apiErr,
			}
		}
	}

	upstreamURL := buildFilesUpstreamURL(channel, c, "", false)
	resp, err := doFilesUpstreamRequest(c, channel, apiKey, http.MethodGet, upstreamURL, nil)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError),
		}
	}
	defer resp.Body.Close()

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		err := service.RelayErrorHandler(c.Request.Context(), resp, true)
		common.SysError(common.LogText(
			"channel test bad response: channel_id=%d name=%s type=%d model=%s endpoint_type=%s status=%d err=%v",
			channel.Id,
			channel.Name,
			channel.Type,
			info.UpstreamModelName,
			endpointType,
			resp.StatusCode,
			err,
		))
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewOpenAIError(err, types.ErrorCodeBadResponse, http.StatusInternalServerError),
		}
	}

	respBody, err := readBoundedFilesMetadata(resp.Body)
	if err != nil {
		return testResult{
			context:     c,
			localErr:    err,
			newAPIError: types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError),
		}
	}
	if bodyErr := detectErrorFromTestResponseBody(respBody); bodyErr != nil {
		return testResult{
			context:     c,
			localErr:    bodyErr,
			newAPIError: types.NewOpenAIError(bodyErr, types.ErrorCodeBadResponseBody, http.StatusInternalServerError),
		}
	}
	trimmed := bytes.TrimSpace(respBody)
	if len(trimmed) == 0 || !ojson.ValidBytes(trimmed) || !ojson.GetBytes(trimmed, "data").IsArray() {
		bodyErr := errors.New("upstream returned invalid files list response")
		return testResult{
			context:     c,
			localErr:    bodyErr,
			newAPIError: types.NewOpenAIError(bodyErr, types.ErrorCodeBadResponseBody, http.StatusInternalServerError),
		}
	}

	tok := time.Now()
	consumedTime := float64(tok.Sub(tik).Milliseconds()) / 1000.0
	emptyUsage := &dto.Usage{}
	other := buildTestLogOther(c, info, priceData, emptyUsage, nil)
	model.RecordConsumeLog(c, testUserID, model.RecordConsumeLogParams{
		ChannelId:        channel.Id,
		ModelName:        info.OriginModelName,
		TokenName:        "Model test",
		Quota:            0,
		BaseQuota:        0,
		ActualCostQuota:  0,
		CostRatioApplied: true,
		PaidQuotaUsed:    0,
		GiftQuotaUsed:    0,
		CostCategory:     model.LogCostCategorySystemTest,
		Content:          []*common.Message{common.NewMessage("Model test")},
		UseTimeSeconds:   int(consumedTime),
		Group:            info.UsingGroup,
		Other:            other,
	})
	common.SysLog(common.LogText("testing channel #%d, response: \n%s", channel.Id, string(respBody)))
	return testResult{
		context: c,
	}
}

func attachTestBillingRequestInput(info *relaycommon.RelayInfo, request dto.Request) error {
	if info == nil {
		return nil
	}

	input, err := helper.BuildBillingExprRequestInputFromRequest(request, info.RequestHeaders)
	if err != nil {
		return err
	}
	switch req := request.(type) {
	case *dto.DeepSeekToolsRequest:
		if len(req.RawBody) > 0 {
			input.Body = append([]byte(nil), req.RawBody...)
		}
	case *dto.DeepSeekToolsTTSRequest:
		if len(req.RawBody) > 0 {
			input.Body = append([]byte(nil), req.RawBody...)
		}
	}
	info.BillingRequestInput = &input
	return nil
}

const (
	deepSeekASRTestSampleRate  uint32  = 16000
	deepSeekASRTestDurationSec float64 = 0.5
)

func buildDeepSeekASRTestWAV(sampleRate uint32, durationSec float64) []byte {
	numSamples := uint32(float64(sampleRate) * durationSec)
	dataSize := numSamples * 2 // 16-bit mono PCM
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

func buildDeepSeekASRTestMultipart() ([]byte, string, int64, error) {
	wavBytes := buildDeepSeekASRTestWAV(deepSeekASRTestSampleRate, deepSeekASRTestDurationSec)
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	part, err := writer.CreateFormFile("file", "test.wav")
	if err != nil {
		return nil, "", 0, err
	}
	if _, err := part.Write(wavBytes); err != nil {
		return nil, "", 0, err
	}
	if err := writer.Close(); err != nil {
		return nil, "", 0, err
	}
	return buf.Bytes(), writer.FormDataContentType(), int64(len(wavBytes)), nil
}

func extractDeepSeekToolsTestBody(request dto.Request) ([]byte, error) {
	switch req := request.(type) {
	case *dto.DeepSeekToolsRequest:
		if len(req.RawBody) == 0 {
			return nil, errors.New("empty DeepSeek tools test request body")
		}
		return req.RawBody, nil
	case *dto.DeepSeekToolsTTSRequest:
		if len(req.RawBody) == 0 {
			return nil, errors.New("empty DeepSeek TTS test request body")
		}
		return req.RawBody, nil
	default:
		return nil, fmt.Errorf("invalid DeepSeek tools request type: %T", request)
	}
}

func validateDeepSeekToolsTestResponse(info *relaycommon.RelayInfo, contentType string, respBody []byte, request dto.Request) (*dto.Usage, bool, error) {
	if info.RelayMode == relayconstant.RelayModeToolsTTS {
		lowerType := strings.ToLower(contentType)
		if strings.Contains(lowerType, "application/json") || strings.Contains(lowerType, "text/") {
			if bodyErr := detectErrorFromTestResponseBody(respBody); bodyErr != nil {
				return nil, false, bodyErr
			}
		}
		if len(respBody) == 0 {
			return nil, false, errors.New("upstream returned empty audio response")
		}
		ttsReq, _ := request.(*dto.DeepSeekToolsTTSRequest)
		billedChars := 0
		if ttsReq != nil {
			billedChars = ttsReq.BilledChars
		}
		info.SetBillingQuantity(float64(billedChars))
		return &dto.Usage{}, billedChars > 0, nil
	}

	if bodyErr := detectErrorFromTestResponseBody(respBody); bodyErr != nil {
		return nil, false, bodyErr
	}
	trimmed := bytes.TrimSpace(respBody)
	if len(trimmed) == 0 || !ojson.ValidBytes(trimmed) {
		return nil, false, errors.New("upstream returned invalid JSON response")
	}

	if info.RelayMode == relayconstant.RelayModeToolsASR {
		fallbackSec := deepSeekASRTestDurationSec
		if asrReq, ok := request.(*dto.DeepSeekToolsASRRequest); ok && asrReq.AudioDurationSec > 0 {
			fallbackSec = asrReq.AudioDurationSec
		}
		billedSec := relay.ResolveDeepSeekASRBilledSeconds(trimmed, fallbackSec)
		info.SetBillingQuantity(float64(billedSec))
		return &dto.Usage{}, billedSec > 0, nil
	}

	billable := relay.IsDeepSeekToolsJSONBillable(info.RelayMode, trimmed)
	if billable {
		info.SetBillingQuantity(1)
	} else {
		info.SetBillingQuantity(0)
	}
	return &dto.Usage{}, billable, nil
}

func settleTestQuota(info *relaycommon.RelayInfo, priceData hosttypes.PriceData, usage *dto.Usage) (int, *billingexpr.TieredResult) {
	if usage != nil && info != nil && info.TieredBillingSnapshot != nil {
		isClaudeUsageSemantic := usage.UsageSemantic == "anthropic" || info.GetFinalRequestRelayFormat() == types.RelayFormatClaude
		usedVars := billingexpr.UsedVars(info.TieredBillingSnapshot.ExprString)
		if ok, _, result := service.TryTieredSettle(info, service.BuildTieredTokenParams(usage, isClaudeUsageSemantic, usedVars)); ok {
			if result != nil {
				return common.QuotaRound(result.ActualQuotaBeforeGroup), result
			}
			return common.QuotaRound(info.TieredBillingSnapshot.EstimatedQuotaBeforeGroup), nil
		}
	}

	if !priceData.UsePrice {
		cachedTokens := usage.PromptTokensDetails.CachedTokens
		promptTokens := usage.PromptTokens
		isClaudeUsageSemantic := usage.UsageSemantic == "anthropic" || (info != nil && info.GetFinalRequestRelayFormat() == types.RelayFormatClaude)
		uncachedPrompt := promptTokens
		if !isClaudeUsageSemantic {
			uncachedPrompt = max(promptTokens-cachedTokens, 0)
		}
		promptFloat := float64(uncachedPrompt) + float64(cachedTokens)*priceData.CacheRatio
		completionFloat := float64(usage.CompletionTokens) * priceData.CompletionRatio
		quota := common.QuotaRound((promptFloat + completionFloat) * priceData.ModelRatio)
		if priceData.ModelRatio != 0 && quota <= 0 {
			quota = 1
		}
		return quota, nil
	}

	return common.QuotaFromFloat(priceData.ModelPrice * common.QuotaPerUnit), nil
}

func buildTestLogOther(c *gin.Context, info *relaycommon.RelayInfo, priceData hosttypes.PriceData, usage *dto.Usage, tieredResult *billingexpr.TieredResult) *model.LogOther {
	other := service.GenerateTextOtherInfo(c, info, priceData.ModelRatio, priceData.GroupRatioInfo.GroupRatio, priceData.CompletionRatio,
		usage.PromptTokensDetails.CachedTokens, priceData.CacheRatio, priceData.ModelPrice, priceData.GroupRatioInfo.GroupSpecialRatio)
	other.SetPublic("is_system_cost", true)
	if tieredResult != nil {
		service.InjectTieredBillingInfo(other, info, tieredResult)
	}
	return other
}

func coerceTestUsage(usageAny any, isStream bool, estimatePromptTokens int) (*dto.Usage, error) {
	switch u := usageAny.(type) {
	case *dto.Usage:
		return u, nil
	case dto.Usage:
		return &u, nil
	case nil:
		if !isStream {
			return nil, errors.New("usage is nil")
		}
		usage := &dto.Usage{
			PromptTokens: estimatePromptTokens,
		}
		usage.TotalTokens = usage.PromptTokens
		return usage, nil
	default:
		if !isStream {
			return nil, fmt.Errorf("invalid usage type: %T", usageAny)
		}
		usage := &dto.Usage{
			PromptTokens: estimatePromptTokens,
		}
		usage.TotalTokens = usage.PromptTokens
		return usage, nil
	}
}

func readTestResponseBody(body io.ReadCloser, isStream bool) ([]byte, error) {
	defer func() { _ = body.Close() }()
	const maxStreamLogBytes = 8 << 10
	if isStream {
		return io.ReadAll(io.LimitReader(body, maxStreamLogBytes))
	}
	return io.ReadAll(body)
}

func detectErrorFromTestResponseBody(respBody []byte) error {
	b := bytes.TrimSpace(respBody)
	if len(b) == 0 {
		return nil
	}
	if message := detectErrorMessageFromJSONBytes(b); message != "" {
		return fmt.Errorf("upstream error: %s", message)
	}

	for line := range bytes.SplitSeq(b, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		if !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		payload := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
		if len(payload) == 0 || bytes.Equal(payload, []byte("[DONE]")) {
			continue
		}
		if message := detectErrorMessageFromJSONBytes(payload); message != "" {
			return fmt.Errorf("upstream error: %s", message)
		}
	}

	return nil
}

func validateStreamTestResponseBody(respBody []byte) error {
	b := bytes.TrimSpace(respBody)
	if len(b) == 0 {
		return errors.New("stream response body is empty")
	}

	for line := range bytes.SplitSeq(b, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 || !bytes.HasPrefix(line, []byte("data:")) {
			continue
		}
		payload := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
		if len(payload) == 0 || bytes.Equal(payload, []byte("[DONE]")) {
			continue
		}

		return nil
	}

	return errors.New("stream response body does not contain a valid stream event")
}

func validateTestResponseBody(respBody []byte, isStream bool) error {
	if bodyErr := detectErrorFromTestResponseBody(respBody); bodyErr != nil {
		return bodyErr
	}
	if isStream {
		return validateStreamTestResponseBody(respBody)
	}
	return nil
}

func shouldUseStreamForAutomaticChannelTest(channel *model.Channel) bool {
	return channel != nil && channel.Type == constant.ChannelTypeCodex
}

func detectErrorMessageFromJSONBytes(jsonBytes []byte) string {
	if len(jsonBytes) == 0 {
		return ""
	}
	if jsonBytes[0] != '{' && jsonBytes[0] != '[' {
		return ""
	}
	errVal := ojson.GetBytes(jsonBytes, "error")
	if !errVal.Exists() || errVal.Type == ojson.Null {
		return ""
	}

	message := ojson.GetBytes(jsonBytes, "error.message").String()
	if message == "" {
		message = ojson.GetBytes(jsonBytes, "error.error.message").String()
	}
	if message == "" && errVal.Type == ojson.String {
		message = errVal.String()
	}
	if message == "" {
		message = errVal.Raw
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return "upstream returned error payload"
	}
	return message
}

func buildTestRequest(model string, endpointType string, channel *model.Channel, isStream bool) dto.Request {
	testResponsesInput := json.RawMessage(`[{"role":"user","content":"hi"}]`)

	// 根据端点类型构建不同的测试请求
	if endpointType != "" {
		switch constant.EndpointType(endpointType) {
		case constant.EndpointTypeEmbeddings:
			// 返回 EmbeddingRequest
			return &dto.EmbeddingRequest{
				Model: model,
				Input: []any{"hello world"},
			}
		case constant.EndpointTypeImageGeneration:
			// 返回 ImageRequest
			return &dto.ImageRequest{
				Model:  model,
				Prompt: "a cute cat",
				N:      lo.ToPtr(uint(1)),
				Size:   "1024x1024",
			}
		case constant.EndpointTypeJinaRerank:
			// 返回 RerankRequest
			return &dto.RerankRequest{
				Model:     model,
				Query:     "What is Deep Learning?",
				Documents: []any{"Deep Learning is a subset of machine learning.", "Machine learning is a field of artificial intelligence."},
				TopN:      lo.ToPtr(2),
			}
		case constant.EndpointTypeOpenAIResponse:
			// 返回 OpenAIResponsesRequest
			return &dto.OpenAIResponsesRequest{
				Model:  model,
				Input:  json.RawMessage(`[{"role":"user","content":"hi"}]`),
				Stream: lo.ToPtr(isStream),
			}
		case constant.EndpointTypeOpenAIResponseCompact:
			// 返回 OpenAIResponsesCompactionRequest
			return &dto.OpenAIResponsesCompactionRequest{
				Model: model,
				Input: testResponsesInput,
			}
		case constant.EndpointTypeAnthropic:
			return &dto.ClaudeRequest{
				Model:     model,
				Stream:    lo.ToPtr(isStream),
				MaxTokens: lo.ToPtr(uint(16)),
				Messages: []dto.ClaudeMessage{
					{
						Role:    "user",
						Content: "hi",
					},
				},
			}
		case constant.EndpointTypeGemini:
			return &dto.GeminiChatRequest{
				Contents: []dto.GeminiChatContent{
					{
						Role:  "user",
						Parts: []dto.GeminiPart{{Text: "hi"}},
					},
				},
				GenerationConfig: dto.GeminiChatGenerationConfig{
					MaxOutputTokens: lo.ToPtr(uint(3000)),
				},
			}
		case constant.EndpointTypeOpenAI:
			req := &dto.GeneralOpenAIRequest{
				Model:  model,
				Stream: lo.ToPtr(isStream),
				Messages: []dto.Message{
					{
						Role:    "user",
						Content: "hi",
					},
				},
				MaxTokens: lo.ToPtr(uint(16)),
			}
			if isStream {
				req.StreamOptions = &dto.StreamOptions{IncludeUsage: true}
			}
			return req
		case constant.EndpointTypeDeepSeekToolsSearch:
			return buildDeepSeekToolsSearchTestRequest(model)
		case constant.EndpointTypeDeepSeekToolsFetch:
			return buildDeepSeekToolsFetchTestRequest(model)
		case constant.EndpointTypeDeepSeekToolsASR:
			return buildDeepSeekToolsASRTestRequest(model)
		case constant.EndpointTypeDeepSeekToolsTTS:
			return buildDeepSeekToolsTTSTestRequest(model)
		}
	}

	// 自动检测逻辑（保持原有行为）
	switch strings.ToLower(model) {
	case constant.DeepSeekSearchModel:
		return buildDeepSeekToolsSearchTestRequest(model)
	case constant.DeepSeekFetchModel:
		return buildDeepSeekToolsFetchTestRequest(model)
	case constant.DeepSeekASRModel:
		return buildDeepSeekToolsASRTestRequest(model)
	case constant.DeepSeekTTSModel:
		return buildDeepSeekToolsTTSTestRequest(model)
	}

	if strings.Contains(strings.ToLower(model), "rerank") {
		return &dto.RerankRequest{
			Model:     model,
			Query:     "What is Deep Learning?",
			Documents: []any{"Deep Learning is a subset of machine learning.", "Machine learning is a field of artificial intelligence."},
			TopN:      lo.ToPtr(2),
		}
	}

	// 先判断是否为 Embedding 模型
	if strings.Contains(strings.ToLower(model), "embedding") ||
		strings.HasPrefix(model, "m3e") ||
		strings.Contains(model, "bge-") {
		// 返回 EmbeddingRequest
		return &dto.EmbeddingRequest{
			Model: model,
			Input: []any{"hello world"},
		}
	}

	// Responses-only models (e.g. codex series)
	if strings.Contains(strings.ToLower(model), "codex") {
		return &dto.OpenAIResponsesRequest{
			Model:  model,
			Input:  json.RawMessage(`[{"role":"user","content":"hi"}]`),
			Stream: lo.ToPtr(isStream),
		}
	}

	// Chat/Completion 请求 - 返回 GeneralOpenAIRequest
	testRequest := &dto.GeneralOpenAIRequest{
		Model:  model,
		Stream: lo.ToPtr(isStream),
		Messages: []dto.Message{
			{
				Role:    "user",
				Content: "hi",
			},
		},
	}
	if isStream {
		testRequest.StreamOptions = &dto.StreamOptions{IncludeUsage: true}
	}

	if dto.IsOpenAIReasoningOModel(model) {
		testRequest.MaxCompletionTokens = lo.ToPtr(uint(16))
	} else if strings.Contains(model, "thinking") {
		if !strings.Contains(model, "claude") {
			testRequest.MaxTokens = lo.ToPtr(uint(50))
		}
	} else if strings.Contains(model, "gemini") {
		testRequest.MaxTokens = lo.ToPtr(uint(3000))
	} else {
		testRequest.MaxTokens = lo.ToPtr(uint(16))
	}

	return testRequest
}

func buildDeepSeekToolsSearchTestRequest(model string) *dto.DeepSeekToolsRequest {
	return &dto.DeepSeekToolsRequest{
		Model:   model,
		RawBody: json.RawMessage(`{"query":"deepseek","count":1}`),
	}
}

func buildDeepSeekToolsFetchTestRequest(model string) *dto.DeepSeekToolsRequest {
	return &dto.DeepSeekToolsRequest{
		Model:   model,
		RawBody: json.RawMessage(`{"url":"https://example.com/"}`),
	}
}

func buildDeepSeekToolsASRTestRequest(model string) *dto.DeepSeekToolsASRRequest {
	return &dto.DeepSeekToolsASRRequest{
		Model:            model,
		AudioDurationSec: deepSeekASRTestDurationSec,
	}
}

func buildDeepSeekToolsTTSTestRequest(model string) *dto.DeepSeekToolsTTSRequest {
	const text = "hi"
	return &dto.DeepSeekToolsTTSRequest{
		Model:       model,
		Text:        text,
		VoiceID:     "stella",
		Format:      "pcm",
		RawBody:     json.RawMessage(`{"text":"hi","voice_id":"stella","format":"pcm"}`),
		BilledChars: helper.CountDeepSeekTTSBilledChars(text),
	}
}

func TestChannel(c *gin.Context) {
	channelId, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	channel, err := model.CacheGetChannel(channelId)
	if err != nil {
		channel, err = model.GetChannelById(channelId, true)
		if err != nil {
			common.ApiError(c, err)
			return
		}
	}
	//defer func() {
	//	if channel.ChannelInfo.IsMultiKey {
	//		go func() { _ = channel.SaveChannelInfo() }()
	//	}
	//}()
	testModel := c.Query("model")
	endpointType := c.Query("endpoint_type")
	isStream, _ := strconv.ParseBool(c.Query("stream"))
	testUserID, err := resolveChannelTestUserID(c)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	tik := time.Now()
	requestCtx := context.Background()
	if c.Request != nil {
		requestCtx = c.Request.Context()
	}
	result := testChannel(requestCtx, channel, testUserID, testModel, endpointType, isStream)
	if result.localErr != nil {
		resp := gin.H{
			"success": false,
			"message": result.localErr.Error(),
			"time":    0.0,
		}
		if result.newAPIError != nil {
			resp["error_code"] = result.newAPIError.GetErrorCode()
		}
		c.JSON(http.StatusOK, resp)
		return
	}
	tok := time.Now()
	milliseconds := tok.Sub(tik).Milliseconds()
	go channel.UpdateResponseTime(milliseconds)
	consumedTime := float64(milliseconds) / 1000.0
	if result.newAPIError != nil {
		c.JSON(http.StatusOK, gin.H{
			"success":    false,
			"message":    result.newAPIError.Error(),
			"time":       consumedTime,
			"error_code": result.newAPIError.GetErrorCode(),
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"time":    consumedTime,
	})
}

// channelTestSummary records the outcome of one channel test cycle so the
// system task can persist a per-run result for history.
type channelTestSummary struct {
	Tested    int `json:"tested"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
	Disabled  int `json:"disabled"`
	Enabled   int `json:"enabled"`
}

func testChannelForHealthCheck(ctx context.Context, channel *model.Channel, testUserID int, allowDisable bool, disableThreshold int64) channelTestSummary {
	summary := channelTestSummary{}
	isChannelEnabled := channel.Status == common.ChannelStatusEnabled
	tik := time.Now()
	result := testChannel(ctx, channel, testUserID, "", "", shouldUseStreamForAutomaticChannelTest(channel))
	milliseconds := time.Since(tik).Milliseconds()
	if ctx.Err() != nil {
		return summary
	}

	summary.Tested++

	shouldBanChannel := false
	newAPIError := result.newAPIError
	if newAPIError != nil {
		shouldBanChannel = service.ShouldDisableChannel(result.newAPIError)
	}

	if common.AutomaticDisableChannelEnabled && !shouldBanChannel {
		if milliseconds > disableThreshold {
			// The reason is stored with the channel and sent in the disable
			// notice; no request states a language here.
			err := errors.New(i18n.Translate("", i18n.MsgChannelResponseTimeExceeded, map[string]any{
				"Seconds":   fmt.Sprintf("%.2f", float64(milliseconds)/1000.0),
				"Threshold": fmt.Sprintf("%.2f", float64(disableThreshold)/1000.0),
			}))
			newAPIError = types.NewOpenAIError(err, types.ErrorCodeChannelResponseTimeExceeded, http.StatusRequestTimeout)
			shouldBanChannel = true
		}
	}

	if newAPIError == nil {
		summary.Succeeded++
	} else {
		summary.Failed++
	}

	if allowDisable && isChannelEnabled && shouldBanChannel && channel.GetAutoBan() {
		processChannelError(result.context, *types.NewChannelError(channel.Id, channel.Type, channel.Name, channel.ChannelInfo.IsMultiKey, common.GetContextKeyString(result.context, constant.ContextKeyChannelKey), channel.GetAutoBan()), newAPIError, nil)
		summary.Disabled++
	}

	if result.localErr == nil && !isChannelEnabled && service.ShouldEnableChannel(newAPIError, channel.Status) {
		service.EnableChannel(channel.Id, common.GetContextKeyString(result.context, constant.ContextKeyChannelKey), channel.Name)
		summary.Enabled++
	}

	channel.UpdateResponseTime(milliseconds)
	return summary
}

// runChannelTestWorkers executes independent channel tests with bounded
// concurrency. Results and progress are reduced by the caller goroutine, so
// summary counts and the progress reporter remain serialized.
func runChannelTestWorkers(
	ctx context.Context,
	channels []*model.Channel,
	concurrency int,
	run func(context.Context, *model.Channel) channelTestSummary,
	report func(processed, total int),
) channelTestSummary {
	if ctx == nil {
		ctx = context.Background()
	}
	total := len(channels)
	if report != nil {
		report(0, total)
	}
	if total == 0 {
		return channelTestSummary{}
	}

	workerCount := min(operation_setting.NormalizeChannelTestConcurrency(concurrency), total)
	jobs := make(chan *model.Channel)
	results := make(chan channelTestSummary)

	var workers sync.WaitGroup
	workers.Add(workerCount)
	for range workerCount {
		go func() {
			defer workers.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case channel, ok := <-jobs:
					if !ok {
						return
					}
					if ctx.Err() != nil {
						return
					}

					result := channelTestSummary{}
					if channel != nil && channel.Status != common.ChannelStatusManuallyDisabled {
						result = run(ctx, channel)
					}

					results <- result

					if common.RequestInterval > 0 {
						select {
						case <-ctx.Done():
							return
						case <-time.After(common.RequestInterval):
						}
					}
				}
			}
		}()
	}

	go func() {
		defer close(jobs)
		for _, channel := range channels {
			select {
			case <-ctx.Done():
				return
			case jobs <- channel:
			}
		}
	}()

	go func() {
		workers.Wait()
		close(results)
	}()

	summary := channelTestSummary{}
	processed := 0
	for result := range results {
		summary.Tested += result.Tested
		summary.Succeeded += result.Succeeded
		summary.Failed += result.Failed
		summary.Disabled += result.Disabled
		summary.Enabled += result.Enabled
		processed++
		if report != nil && ctx.Err() == nil {
			report(processed, total)
		}
	}
	return summary
}

// performChannelTests runs channel health checks with the configured bounded
// concurrency and honors cancellation when a system-task runner loses its
// lease.
func performChannelTests(ctx context.Context, channels []*model.Channel, testUserID int, allowDisable bool, concurrency int, report func(processed, total int)) channelTestSummary {
	if ctx == nil {
		ctx = context.Background()
	}
	disableThreshold := int64(common.ChannelDisableThreshold * 1000)
	if disableThreshold == 0 {
		disableThreshold = 10000000 // an impossible value
	}
	return runChannelTestWorkers(
		ctx,
		channels,
		concurrency,
		func(ctx context.Context, channel *model.Channel) channelTestSummary {
			return testChannelForHealthCheck(ctx, channel, testUserID, allowDisable, disableThreshold)
		},
		report,
	)
}

// runChannelTestTask runs one synchronous channel test cycle for the system task
// runner (both the scheduled job and the manual "test all channels" trigger go
// through here). It honors ctx cancellation so a runner that loses its lease
// stops promptly. mode selects the channel set: an empty mode falls back to the
// configured monitor ChannelTestMode (scheduled behavior), while a manual
// trigger passes ChannelTestModeScheduledAll to test every channel. When notify
// is set, the administrators who receive channel notices are notified on
// completion. Cross-instance execution is guarded by the system task per-type
// lock, so no process-local guard is needed.
func runChannelTestTask(ctx context.Context, mode string, notify bool, report func(processed, total int)) (channelTestSummary, error) {
	testUserID, err := resolveChannelTestUserID(nil)
	if err != nil {
		return channelTestSummary{}, err
	}
	channels, err := model.GetAllChannels(0, 0, true, false)
	if err != nil {
		return channelTestSummary{}, err
	}
	if strings.TrimSpace(mode) == "" {
		mode = operation_setting.GetMonitorSetting().ChannelTestMode
	}
	selected := selectChannelsForAutomaticTest(channels, mode)
	allowDisable := mode != operation_setting.ChannelTestModePassiveRecovery
	concurrency := operation_setting.GetMonitorSetting().ChannelTestConcurrency
	summary := performChannelTests(ctx, selected, testUserID, allowDisable, concurrency, report)
	if notify && (ctx == nil || ctx.Err() == nil) {
		service.NotifyChannelWatchers(dto.NotifyTypeChannelTest, func(lang string) (string, string) {
			return i18n.Translate(lang, i18n.MsgChannelTestCompletedSubject), i18n.Translate(lang, i18n.MsgChannelTestCompletedContent)
		})
	}
	return summary, nil
}

func selectChannelsForAutomaticTest(channels []*model.Channel, mode string) []*model.Channel {
	selected := make([]*model.Channel, 0, len(channels))
	for _, channel := range channels {
		if channel.Status == common.ChannelStatusManuallyDisabled {
			continue
		}
		if mode == operation_setting.ChannelTestModeAutoBanOnly && !channel.GetAutoBan() {
			continue
		}
		if mode == operation_setting.ChannelTestModePassiveRecovery && channel.Status != common.ChannelStatusAutoDisabled {
			continue
		}
		selected = append(selected, channel)
	}
	return selected
}

// TestAllChannels enqueues a channel_test system task instead of running the
// test loop inline. If any channel_test task is already active, the manual run is
// rejected so the caller does not mistake a scheduled run for this manual one.
func TestAllChannels(c *gin.Context) {
	task, created, err := service.EnqueueSystemTask(model.SystemTaskTypeChannelTest, channelTestTaskPayload{
		Mode:   operation_setting.ChannelTestModeScheduledAll,
		Notify: true,
	})
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if !created {
		msg := common.NewMessage("A channel test task is already running or queued. Cannot start this manual task")
		common.ApiErrorStatus(c, http.StatusConflict, msg, gin.H{"data": gin.H{
			"task_id": task.TaskID,
			"status":  task.Status,
			"type":    task.Type,
		}})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"task_id": task.TaskID,
			"status":  task.Status,
		},
	})
}
