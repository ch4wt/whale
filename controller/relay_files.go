package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/MoeForge/moego/ojson"
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relay/channel"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

const (
	maxFilesMetadataResponseBytes = 10 << 20 // 10 MiB cap for JSON metadata responses
	maxFileIDLength               = 256
)

var deepSeekFilesCapableChannelTypes = []int{
	constant.ChannelTypeDeepSeek,
	constant.ChannelTypeNewAPI,
	constant.ChannelTypeSub2API,
	constant.ChannelTypeAdvancedCustom,
}

var deepSeekFilesCandidateModels = []string{
	constant.DeepSeekFilesOCRModel,
	"deepseek-flash",
	"deepseek-v4-flash",
	"deepseek-v4-pro",
	"deepseek-chat",
}

// RelayUploadFile proxies POST /v1/files multipart uploads to an enabled
// DeepSeek-capable channel in the token's group, performs local page-based
// pre-consume/settlement for OCR uploads, and records file_id affinity.
func RelayUploadFile(c *gin.Context) {
	userID := c.GetInt("id")
	if userID <= 0 {
		writeFilesError(c, http.StatusUnauthorized, "authentication_error", "authentication required")
		return
	}

	storage, err := common.GetBodyStorage(c)
	if err != nil {
		status := http.StatusBadRequest
		if common.IsRequestBodyTooLargeError(err) || errors.Is(err, common.ErrRequestBodyTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeFilesError(c, status, "invalid_request_error", err.Error())
		return
	}

	inspection, err := inspectFilesUpload(c)
	if err != nil {
		writeFilesError(c, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}

	ch, err := selectFilesChannel(c)
	if err != nil {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", err.Error())
		return
	}

	apiKey, keyIndex, apiErr := ch.GetNextEnabledKey()
	if apiErr != nil {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", apiErr.Error())
		return
	}

	var ocrInfo *relaycommon.RelayInfo
	if inspection.RequiresOCR {
		ocrInfo, apiErr = prepareFilesOCRBilling(c, ch, keyIndex, inspection.Pages)
		if apiErr != nil {
			writeFilesError(c, apiErr.StatusCode, filesErrorTypeFromAPIError(apiErr), apiErr.Error())
			return
		}
		defer func() {
			if ocrInfo != nil && ocrInfo.Billing != nil {
				ocrInfo.Billing.Refund(c)
			}
		}()
	}

	body := common.NewReplayableBodyReader(storage)

	upstreamURL := buildFilesUpstreamURL(ch, c, "", false)
	resp, err := doFilesUpstreamRequest(c, ch, apiKey, http.MethodPost, upstreamURL, body)
	if err != nil {
		logger.LogError(c, common.LogText("relay files upload failed: %s", err.Error()))
		writeFilesError(c, http.StatusBadGateway, "api_error", "upstream files request failed")
		return
	}
	defer resp.Body.Close()

	respBody, err := readBoundedFilesMetadata(resp.Body)
	if err != nil {
		writeFilesError(c, http.StatusBadGateway, "api_error", err.Error())
		return
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if fileID := strings.TrimSpace(ojson.GetBytes(respBody, "id").String()); fileID != "" {
			service.SaveFileChannelBinding(fileID, service.FileChannelBinding{
				ChannelId: ch.Id,
				KeyIndex:  keyIndex,
				UserId:    userID,
				TokenId:   c.GetInt("token_id"),
			})
		}
		if ocrInfo != nil {
			billedPages := resolveFilesOCRBilledPages(respBody, inspection.Pages)
			ocrInfo.FirstResponseTime = time.Now()
			ocrInfo.SetBillingQuantity(float64(billedPages))
			service.PostTextConsumeQuota(c, ocrInfo, &dto.Usage{}, nil)
		}
	}

	copyFilesResponseHeaders(c, resp, false)
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Data(resp.StatusCode, contentType, respBody)
}

func inspectFilesUpload(c *gin.Context) (common.FileOCRInspection, error) {
	if c == nil || c.Request == nil || !strings.Contains(strings.ToLower(c.Request.Header.Get("Content-Type")), "multipart/form-data") {
		return common.FileOCRInspection{}, nil
	}
	form, err := common.ParseMultipartFormReusable(c)
	if err != nil {
		return common.FileOCRInspection{}, fmt.Errorf("failed to parse multipart form: %w", err)
	}
	defer func() {
		_ = form.RemoveAll()
	}()

	var purpose string
	if purposes := form.Value["purpose"]; len(purposes) > 0 {
		purpose = purposes[0]
	}
	fileHeaders := form.File["file"]
	if len(fileHeaders) == 0 || fileHeaders[0] == nil {
		return common.FileOCRInspection{}, nil
	}
	fileHeader := fileHeaders[0]
	file, err := fileHeader.Open()
	if err != nil {
		return common.FileOCRInspection{}, fmt.Errorf("failed to open uploaded file: %w", err)
	}
	defer file.Close()

	return common.InspectFilesUploadForOCR(purpose, fileHeader.Filename, fileHeader.Header.Get("Content-Type"), fileHeader.Size, file)
}

func prepareFilesOCRBilling(c *gin.Context, ch *model.Channel, keyIndex int, pages int) (*relaycommon.RelayInfo, *types.NewAPIError) {
	info, err := relaycommon.GenRelayInfo(c, types.RelayFormatDeepSeekTools, nil, nil)
	if err != nil {
		return nil, types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	info.OriginModelName = constant.DeepSeekFilesOCRModel
	info.RelayMode = relayconstant.RelayModeUnknown
	if info.UsingGroup == "" {
		info.UsingGroup = "default"
	}
	if ch != nil {
		info.ChannelMeta = &relaycommon.ChannelMeta{
			ChannelType:          ch.Type,
			ChannelId:            ch.Id,
			ChannelIsMultiKey:    ch.ChannelInfo.IsMultiKey,
			ChannelMultiKeyIndex: keyIndex,
			ChannelBaseUrl:       ch.GetBaseURL(),
			UpstreamModelName:    constant.DeepSeekFilesOCRModel,
		}
	}
	info.SetBillingQuantity(float64(pages))
	info.SetEstimatePromptTokens(0)

	priceData, err := helper.ModelPriceHelper(c, info, 0, &types.TokenCountMeta{
		TokenType: types.TokenTypeTextNumber,
	})
	if err != nil {
		return nil, types.NewErrorWithStatusCode(err, types.ErrorCodeModelPriceError, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
	}
	if priceData.FreeModel {
		return info, nil
	}
	if apiErr := service.PreConsumeBilling(c, priceData.QuotaToPreConsume, info); apiErr != nil {
		return nil, apiErr
	}
	return info, nil
}

func resolveFilesOCRBilledPages(respBody []byte, localPages int) int {
	res := ojson.GetBytes(respBody, "page_count")
	if res.Exists() && res.Type == ojson.Number {
		val := res.Float()
		if val >= 1 && val <= common.MaxDocumentOCRPages && val == math.Trunc(val) {
			return int(val)
		}
	}
	return localPages
}

func filesErrorTypeFromAPIError(apiErr *types.NewAPIError) string {
	if apiErr == nil {
		return "api_error"
	}
	switch apiErr.StatusCode {
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusBadRequest:
		return "invalid_request_error"
	default:
		return "api_error"
	}
}

// RelayListFiles proxies GET /v1/files to an enabled DeepSeek-capable channel
// and filters the returned list so callers only see files they own.
func RelayListFiles(c *gin.Context) {
	userID := c.GetInt("id")
	if userID <= 0 {
		writeFilesError(c, http.StatusUnauthorized, "authentication_error", "authentication required")
		return
	}

	ch, err := selectFilesChannel(c)
	if err != nil {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", err.Error())
		return
	}

	apiKey, _, apiErr := ch.GetNextEnabledKey()
	if apiErr != nil {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", apiErr.Error())
		return
	}

	upstreamURL := buildFilesUpstreamURL(ch, c, "", false)
	resp, err := doFilesUpstreamRequest(c, ch, apiKey, http.MethodGet, upstreamURL, nil)
	if err != nil {
		logger.LogError(c, common.LogText("relay files list failed: %s", err.Error()))
		writeFilesError(c, http.StatusBadGateway, "api_error", "upstream files request failed")
		return
	}
	defer resp.Body.Close()

	respBody, err := readBoundedFilesMetadata(resp.Body)
	if err != nil {
		writeFilesError(c, http.StatusBadGateway, "api_error", err.Error())
		return
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		filteredBody, filterErr := filterOwnedFilesListResponse(respBody, userID)
		if filterErr != nil {
			writeFilesError(c, http.StatusBadGateway, "api_error", "failed to filter upstream files list")
			return
		}
		respBody = filteredBody
	}

	copyFilesResponseHeaders(c, resp, false)
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Data(resp.StatusCode, contentType, respBody)
}

// RelayDeleteFile enforces file ownership and proxies DELETE /v1/files/:id to
// the originating channel/key, removing the binding on success.
func RelayDeleteFile(c *gin.Context) {
	fileID, ch, apiKey, ok := resolveOwnedFileTarget(c)
	if !ok {
		return
	}

	upstreamURL := buildFilesUpstreamURL(ch, c, fileID, false)
	resp, err := doFilesUpstreamRequest(c, ch, apiKey, http.MethodDelete, upstreamURL, nil)
	if err != nil {
		logger.LogError(c, common.LogText("relay files delete failed: %s", err.Error()))
		writeFilesError(c, http.StatusBadGateway, "api_error", "upstream files request failed")
		return
	}
	defer resp.Body.Close()

	respBody, err := readBoundedFilesMetadata(resp.Body)
	if err != nil {
		writeFilesError(c, http.StatusBadGateway, "api_error", err.Error())
		return
	}

	if (resp.StatusCode >= 200 && resp.StatusCode < 300) || resp.StatusCode == http.StatusNotFound {
		service.DeleteFileChannelBinding(fileID)
	}

	copyFilesResponseHeaders(c, resp, false)
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Data(resp.StatusCode, contentType, respBody)
}

// RelayGetFileContent enforces file ownership and streams GET /v1/files/:id/content
// from the originating channel/key.
func RelayGetFileContent(c *gin.Context) {
	fileID, ch, apiKey, ok := resolveOwnedFileTarget(c)
	if !ok {
		return
	}

	upstreamURL := buildFilesUpstreamURL(ch, c, fileID, true)
	resp, err := doFilesUpstreamRequest(c, ch, apiKey, http.MethodGet, upstreamURL, nil)
	if err != nil {
		logger.LogError(c, common.LogText("relay files content failed: %s", err.Error()))
		writeFilesError(c, http.StatusBadGateway, "api_error", "upstream files request failed")
		return
	}
	defer resp.Body.Close()

	copyFilesResponseHeaders(c, resp, true)
	c.Status(resp.StatusCode)
	_, _ = io.Copy(c.Writer, resp.Body)
}

func resolveOwnedFileTarget(c *gin.Context) (string, *model.Channel, string, bool) {
	fileID := c.Param("id")
	if !isValidFileID(fileID) {
		writeFilesError(c, http.StatusBadRequest, "invalid_request_error", "invalid file id")
		return "", nil, "", false
	}

	binding, found := service.GetFileChannelBinding(fileID)
	if !found {
		writeFilesError(c, http.StatusNotFound, "not_found_error", "file not found")
		return "", nil, "", false
	}

	userID := c.GetInt("id")
	if userID <= 0 || binding.UserId <= 0 || binding.UserId != userID {
		writeFilesError(c, http.StatusForbidden, "permission_error", "file does not belong to current user")
		return "", nil, "", false
	}

	ch, err := model.CacheGetChannel(binding.ChannelId)
	if err != nil || ch == nil || ch.Status != common.ChannelStatusEnabled {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", "originating channel is unavailable")
		return "", nil, "", false
	}

	apiKey, err := resolveFilesChannelKey(ch, binding.KeyIndex)
	if err != nil {
		writeFilesError(c, http.StatusServiceUnavailable, "api_error", err.Error())
		return "", nil, "", false
	}
	return fileID, ch, apiKey, true
}

func resolveFilesChannelKey(ch *model.Channel, keyIndex int) (string, error) {
	if ch.ChannelInfo.IsMultiKey && keyIndex >= 0 {
		keys := ch.GetKeys()
		if keyIndex < len(keys) {
			status, exists := ch.ChannelInfo.MultiKeyStatusList[keyIndex]
			if !exists || status == common.ChannelStatusEnabled {
				return keys[keyIndex], nil
			}
		}
	}
	key, _, apiErr := ch.GetNextEnabledKey()
	if apiErr != nil {
		return "", errors.New(apiErr.Error())
	}
	return key, nil
}

func selectFilesChannel(c *gin.Context) (*model.Channel, error) {
	if pin, found, _ := service.GetChannelConstraints(c).ResolvedPin(); found {
		ch, err := model.CacheGetChannel(pin.ChannelId)
		if err != nil || ch == nil {
			return nil, errors.New("pinned channel not found")
		}
		if ch.Status != common.ChannelStatusEnabled {
			return nil, errors.New("pinned channel is disabled")
		}
		return ch, nil
	}

	usingGroup := common.GetContextKeyString(c, constant.ContextKeyUsingGroup)
	if usingGroup == "" {
		usingGroup = "default"
	}

	groups := []string{usingGroup}
	if usingGroup == "auto" {
		userGroup := common.GetContextKeyString(c, constant.ContextKeyUserGroup)
		groups = service.GetRequestAutoGroups(c, userGroup)
	}

	for _, group := range groups {
		for _, candidateModel := range deepSeekFilesCandidateModels {
			ch, err := model.GetRandomSatisfiedChannel(group, candidateModel, 0, nil)
			if err == nil && ch != nil && ch.Status == common.ChannelStatusEnabled && slices.Contains(deepSeekFilesCapableChannelTypes, ch.Type) {
				if usingGroup == "auto" {
					c.Set("auto_group", group)
				}
				return ch, nil
			}
		}
		if model.DB != nil {
			var ch model.Channel
			query := model.DB.Model(&model.Channel{}).
				Where("status = ? AND type IN ?", common.ChannelStatusEnabled, deepSeekFilesCapableChannelTypes)
			query = model.ApplyChannelGroupFilter(query, group)
			err := query.Order("COALESCE(priority, 0) DESC, weight DESC, id ASC").First(&ch).Error
			if err == nil && ch.Id > 0 {
				if usingGroup == "auto" {
					c.Set("auto_group", group)
				}
				return &ch, nil
			}
		}
	}

	return nil, fmt.Errorf("no available DeepSeek files channel for group %s", usingGroup)
}

func buildFilesUpstreamURL(ch *model.Channel, c *gin.Context, fileID string, content bool) string {
	baseURL := strings.TrimRight(ch.GetBaseURL(), "/")
	if baseURL == "" {
		baseURL = strings.TrimRight(constant.GetChannelBaseURL(ch.Type), "/")
	}

	var path string
	switch ch.Type {
	case constant.ChannelTypeNewAPI, constant.ChannelTypeSub2API:
		path = "/v1/files"
	default:
		path = "/anthropic/v1/files"
	}
	if fileID != "" {
		path += "/" + url.PathEscape(fileID)
		if content {
			path += "/content"
		}
	}

	fullURL := baseURL + path
	if c != nil && c.Request != nil && c.Request.URL.RawQuery != "" && fileID == "" {
		fullURL += "?" + c.Request.URL.RawQuery
	}
	return fullURL
}

func doFilesUpstreamRequest(c *gin.Context, ch *model.Channel, apiKey string, method string, upstreamURL string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(c.Request.Context(), method, upstreamURL, body)
	if err != nil {
		return nil, err
	}
	channel.ApplyUpstreamBodyMetadata(req, body)

	req.Header.Set("Authorization", "Bearer "+apiKey)
	if contentType := c.Request.Header.Get("Content-Type"); contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if accept := c.Request.Header.Get("Accept"); accept != "" {
		req.Header.Set("Accept", accept)
	}
	if anthropicVersion := c.Request.Header.Get("anthropic-version"); anthropicVersion != "" {
		req.Header.Set("anthropic-version", anthropicVersion)
	}
	anthropicBeta := strings.Join(c.Request.Header.Values("anthropic-beta"), ",")
	if anthropicBeta != "" {
		req.Header.Set("anthropic-beta", anthropicBeta)
	}

	channelSetting := ch.GetSetting()
	client, err := service.GetHttpClientWithProxySettings(channelSetting.Proxy, channelSetting)
	if err != nil {
		return nil, err
	}
	if client == nil {
		client = http.DefaultClient
	}
	filesClient := *client
	filesClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return filesClient.Do(req)
}

func copyFilesResponseHeaders(c *gin.Context, resp *http.Response, includeLength bool) {
	headers := []string{"Content-Type", "Content-Disposition"}
	if includeLength {
		headers = append(headers, "Content-Length")
	}
	for _, header := range headers {
		if value := resp.Header.Get(header); value != "" {
			c.Header(header, value)
		}
	}
}

func writeFilesError(c *gin.Context, status int, errType string, message string) {
	c.JSON(status, gin.H{
		"type": "error",
		"error": gin.H{
			"type":    errType,
			"message": message,
		},
	})
}

func isValidFileID(fileID string) bool {
	if len(fileID) == 0 || len(fileID) > maxFileIDLength || fileID == "." || fileID == ".." {
		return false
	}
	for i := range len(fileID) {
		ch := fileID[i]
		isAlphaNum := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
		if !isAlphaNum && ch != '.' && ch != '_' && ch != '-' {
			return false
		}
	}
	return true
}

func readBoundedFilesMetadata(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxFilesMetadataResponseBytes+1))
	if err != nil {
		return nil, errors.New("failed to read upstream response")
	}
	if len(data) > maxFilesMetadataResponseBytes {
		return nil, errors.New("upstream response exceeds size limit")
	}
	return data, nil
}

func filterOwnedFilesListResponse(respBody []byte, userID int) ([]byte, error) {
	var envelope map[string]json.RawMessage
	if err := common.Unmarshal(respBody, &envelope); err != nil {
		return nil, err
	}
	var entries []json.RawMessage
	if rawData, ok := envelope["data"]; ok && len(rawData) > 0 && common.GetJsonType(rawData) != "null" {
		if err := common.Unmarshal(rawData, &entries); err != nil {
			return nil, err
		}
	}

	filtered := make([]json.RawMessage, 0, len(entries))
	var firstID, lastID string
	for _, entry := range entries {
		id := strings.TrimSpace(ojson.GetBytes(entry, "id").String())
		if id == "" {
			continue
		}
		binding, found := service.GetFileChannelBinding(id)
		if !found || binding.UserId <= 0 || binding.UserId != userID {
			continue
		}
		if firstID == "" {
			firstID = id
		}
		lastID = id
		filtered = append(filtered, entry)
	}

	encodedData, err := common.Marshal(filtered)
	if err != nil {
		return nil, err
	}
	envelope["data"] = encodedData

	if _, hasFirst := envelope["first_id"]; hasFirst || firstID != "" {
		if firstID == "" {
			envelope["first_id"] = json.RawMessage("null")
		} else {
			raw, err := common.Marshal(firstID)
			if err != nil {
				return nil, err
			}
			envelope["first_id"] = raw
		}
	}
	if _, hasLast := envelope["last_id"]; hasLast || lastID != "" {
		if lastID == "" {
			envelope["last_id"] = json.RawMessage("null")
		} else {
			raw, err := common.Marshal(lastID)
			if err != nil {
				return nil, err
			}
			envelope["last_id"] = raw
		}
	}

	return common.Marshal(envelope)
}
