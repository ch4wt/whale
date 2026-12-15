package middleware

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
)

const (
	autoTitleDefaultModel = "deepseek-chat"
	autoTitleTokenName    = "AutoTitle"
)

// AutoTitleChargeUser 控制自动生成会话标题的费用归属：
// false（默认）：由平台承担体验开销，仅写入带 is_system_cost=true 的消费日志，不扣减用户余额；
// true：按上游折算 quota 从触发用户的钱包余额扣减并计入其 used_quota。
var AutoTitleChargeUser = false

var autoTitleHTTPClient = &http.Client{
	Timeout:   20 * time.Second,
	Transport: &http.Transport{Proxy: nil},
}

type titleRequest struct {
	Title *struct {
		Enabled bool `json:"enabled"`
	} `json:"title"`
	Messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	} `json:"messages"`
}

func extractText(raw json.RawMessage) string {
	var s string
	if err := common.Unmarshal(raw, &s); err == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := common.Unmarshal(raw, &blocks); err == nil {
		for _, b := range blocks {
			if b.Type == "text" && b.Text != "" {
				return b.Text
			}
		}
	}
	return ""
}

func computeAutoTitleQuota(modelName string, usage *dto.Usage) (int, *billingexpr.TieredResult) {
	if usage == nil {
		return 0, nil
	}
	if usage.PromptTokens <= 0 && usage.CompletionTokens <= 0 {
		return 0, nil
	}
	if exprStr, ok := billing_setting.GetBillingExpr(modelName); ok && exprStr != "" {
		exprHash := billingexpr.ExprHashString(exprStr)
		usedVars := billingexpr.UsedVarsByHash(exprStr, exprHash)
		params := service.BuildTieredTokenParams(usage, false, usedVars)
		snap := &billingexpr.BillingSnapshot{
			BillingMode:  "tiered_expr",
			ExprString:   exprStr,
			ExprHash:     exprHash,
			GroupRatio:   1.0,
			QuotaPerUnit: common.QuotaPerUnit,
		}
		if res, err := billingexpr.ComputeTieredQuota(snap, params); err == nil {
			return res.ActualQuotaAfterGroup, &res
		}
	}
	modelRatio, _, _ := ratio_setting.GetModelRatio(modelName)
	completionRatio := ratio_setting.GetCompletionRatio(modelName)
	cacheRatio, _ := ratio_setting.GetCacheRatio(modelName)
	cachedTokens := usage.PromptTokensDetails.CachedTokens
	uncachedPrompt := max(usage.PromptTokens-cachedTokens, 0)
	quotaFloat := (float64(uncachedPrompt) + float64(cachedTokens)*cacheRatio + float64(usage.CompletionTokens)*completionRatio) * modelRatio
	quota, _ := common.QuotaFromFloatChecked(quotaFloat)
	return quota, nil
}

// askUpstreamTitle 用渠道 Key 调一次上游，让模型给会话起标题，并记录真实的消费日志与成本
func askUpstreamTitle(c *gin.Context, question, answer string) string {
	channel, err := model.GetEnabledChannelForBalance()
	if err != nil {
		return ""
	}
	base := "https://api.deepseek.com"
	if channel.BaseURL != nil && *channel.BaseURL != "" {
		base = strings.TrimRight(*channel.BaseURL, "/")
	}
	hint := "用户：" + truncateRunes(question, 200)
	if answer != "" {
		hint += "\n助手：" + truncateRunes(answer, 300)
	}
	payload := map[string]any{
		"model": autoTitleDefaultModel,
		"messages": []map[string]string{
			{"role": "system", "content": "根据这轮问答概括会话主题，只输出不超过 12 个汉字，不要标点，不要解释。"},
			{"role": "user", "content": hint},
		},
		"max_tokens": 32,
		"stream":     false,
	}
	body, err := common.Marshal(payload)
	if err != nil {
		return ""
	}
	req, err := http.NewRequest(http.MethodPost, base+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return ""
	}
	req.Header.Set("Authorization", "Bearer "+channel.Key)
	req.Header.Set("Content-Type", "application/json")
	startTime := time.Now()
	resp, err := autoTitleHTTPClient.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return ""
	}
	var out struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage *dto.Usage `json:"usage"`
	}
	if common.DecodeJson(resp.Body, &out) != nil || len(out.Choices) == 0 {
		return ""
	}

	modelName := strings.TrimSpace(out.Model)
	if modelName == "" {
		modelName = autoTitleDefaultModel
	}
	usage := out.Usage
	if usage == nil {
		usage = &dto.Usage{}
	}
	if usage.PromptTokensDetails.CachedTokens == 0 && usage.PromptCacheHitTokens > 0 {
		usage.PromptTokensDetails.CachedTokens = usage.PromptCacheHitTokens
	}
	quota, tieredResult := computeAutoTitleQuota(modelName, usage)

	other := model.NewLogOther()
	other.SetPublic("source", "auto_title")
	other.SetPublic("is_system_cost", !AutoTitleChargeUser)
	other.SetPublic("usage_semantic", "openai")
	other.SetPublic("group_ratio", 1.0)
	if usage.PromptTokensDetails.CachedTokens > 0 {
		other.SetPublic("cache_tokens", usage.PromptTokensDetails.CachedTokens)
	}
	if usage.CompletionTokenDetails.ReasoningTokens > 0 {
		other.SetPublic("reasoning_tokens", usage.CompletionTokenDetails.ReasoningTokens)
	}
	if tieredResult != nil {
		other.SetPublic("billing_mode", "tiered_expr")
		other.SetPublic("billing_unit", "token")
		if tieredResult.MatchedTier != "" {
			other.SetPublic("matched_tier", tieredResult.MatchedTier)
		}
		if tieredResult.Clamp != nil {
			other.SetAdmin("quota_saturation", tieredResult.Clamp)
		}
	}

	userId := c.GetInt("id")
	baseQuota := quota
	actualCostQuota := model.ComputeActualCostQuota(baseQuota, channel.GetCostRatio())
	paidUsed, giftUsed := 0, 0
	costCategory := model.LogCostCategorySystemFeature
	if AutoTitleChargeUser && userId > 0 && quota > 0 {
		deduction, err := model.ConsumeWalletQuotaForce(userId, quota)
		if err != nil {
			logger.LogError(c, common.LogText("failed to decrease user quota for auto title: %s", err.Error()))
		} else {
			paidUsed = deduction.PaidDeducted
			giftUsed = deduction.GiftDeducted
			model.UpdateUserUsedQuotaAndRequestCount(userId, quota)
			role := c.GetInt("role")
			if role >= common.RoleAdminUser || (role == 0 && model.IsAdmin(userId)) {
				costCategory = model.LogCostCategoryInternalAdmin
			} else {
				costCategory = model.LogCostCategoryBusiness
			}
		}
	}

	model.RecordConsumeLog(c, userId, model.RecordConsumeLogParams{
		ChannelId:        channel.Id,
		PromptTokens:     usage.PromptTokens,
		CompletionTokens: usage.CompletionTokens,
		ModelName:        modelName,
		TokenName:        autoTitleTokenName,
		Quota:            quota,
		BaseQuota:        baseQuota,
		ActualCostQuota:  actualCostQuota,
		CostRatioApplied: true,
		PaidQuotaUsed:    paidUsed,
		GiftQuotaUsed:    giftUsed,
		CostCategory:     costCategory,
		Content:          []*common.Message{common.NewMessage("AutoTitle")},
		TokenId:          c.GetInt("token_id"),
		UseTimeSeconds:   int(time.Since(startTime).Seconds()),
		IsStream:         false,
		Group:            c.GetString("group"),
		Other:            other,
	})

	title := strings.TrimSpace(out.Choices[0].Message.Content)
	title = strings.Map(func(r rune) rune {
		if strings.ContainsRune("\n\r\"“”《》【】", r) {
			return -1
		}
		return r
	}, title)
	if len([]rune(title)) > 14 {
		title = string([]rune(title)[:14])
	}
	return title
}

// teeWriter 把流内容同时写进缓冲区，用来提取首轮回答并检测上游是否已原生返回 title
type teeWriter struct {
	gin.ResponseWriter
	buf            bytes.Buffer
	lineBuf        bytes.Buffer
	sawNativeTitle bool
}

func (w *teeWriter) inspectSSELine(line string) {
	if w.sawNativeTitle {
		return
	}
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSuffix(line, "\r"), "data:"))
	if trimmed == "" || !strings.Contains(trimmed, `"title"`) {
		return
	}
	var ev struct {
		Title string `json:"title"`
		Delta struct {
			Title string `json:"title"`
		} `json:"delta"`
	}
	if common.Unmarshal([]byte(trimmed), &ev) == nil {
		if strings.TrimSpace(ev.Delta.Title) != "" || strings.TrimSpace(ev.Title) != "" {
			w.sawNativeTitle = true
		}
	}
}

func (w *teeWriter) Write(data []byte) (int, error) {
	if w.buf.Len() < 64*1024 {
		w.buf.Write(data)
	}
	if !w.sawNativeTitle {
		rest := data
		for len(rest) > 0 {
			idx := bytes.IndexByte(rest, '\n')
			if idx < 0 {
				w.lineBuf.Write(rest)
				break
			}
			w.lineBuf.Write(rest[:idx])
			w.inspectSSELine(w.lineBuf.String())
			w.lineBuf.Reset()
			rest = rest[idx+1:]
		}
	}
	return w.ResponseWriter.Write(data)
}

// extractReply 从 SSE 里取出回答文本（Anthropic 的 text_delta）
func extractReply(raw string) string {
	var out strings.Builder
	for line := range strings.SplitSeq(raw, "\n") {
		line = strings.TrimPrefix(line, "data: ")
		if !strings.Contains(line, "text_delta") {
			continue
		}
		var event struct {
			Delta struct {
				Text string `json:"text"`
			} `json:"delta"`
		}
		if common.Unmarshal([]byte(line), &event) == nil {
			out.WriteString(event.Delta.Text)
		}
	}
	return out.String()
}

// AutoTitle 处理 title.enabled：
// 1. 仅首轮生效：已有标题会话或 messages 中已有多轮用户消息时，标记 ContextKeyDisableNativeTitle 阻止透传给上游（避免 DeepSeek 次轮等待最多 5 秒）；
// 2. DeepSeek 渠道走官方原生免费 title 参数透传，若上游已返回 title 直接放行、零额外调用与零 AutoTitle 日志；若遇拒答/超时未返回则本地截取首条提问兜底；
// 3. 非 DeepSeek 渠道（不支持原生 title）保留二次上游请求并记录 token_name='AutoTitle' 系统成本日志，失败时同样本地截取兜底。
func AutoTitle() gin.HandlerFunc {
	return func(c *gin.Context) {
		raw, err := io.ReadAll(c.Request.Body)
		if err != nil {
			c.Next()
			return
		}
		c.Request.Body = io.NopCloser(bytes.NewReader(raw))

		var req titleRequest
		if common.Unmarshal(raw, &req) != nil || req.Title == nil || !req.Title.Enabled {
			c.Next()
			return
		}

		question := ""
		userMsgCount := 0
		for _, msg := range req.Messages {
			if msg.Role == "user" {
				userMsgCount++
				if question == "" {
					if text := extractText(msg.Content); text != "" {
						question = text
					}
				}
			}
		}

		// 仅首轮开启：已有标题或超过 1 条用户消息时关闭原生 title 透传，也不再补发标题
		if common.GetContextKeyBool(c, constant.ContextKeyDisableNativeTitle) || userMsgCount > 1 {
			common.SetContextKey(c, constant.ContextKeyDisableNativeTitle, true)
			c.Next()
			return
		}

		tee := &teeWriter{ResponseWriter: c.Writer}
		c.Writer = tee
		c.Next()

		if tee.lineBuf.Len() > 0 {
			tee.inspectSSELine(tee.lineBuf.String())
			tee.lineBuf.Reset()
		}

		if question == "" || tee.sawNativeTitle || c.Writer.Status() != http.StatusOK || !strings.Contains(c.Writer.Header().Get("Content-Type"), "text/event-stream") {
			return
		}

		var title string
		if common.GetContextKeyInt(c, constant.ContextKeyChannelType) == constant.ChannelTypeDeepSeek {
			// DeepSeek 原生渠道未返回标题（如拒答/超时），严禁额外发付费请求，直接截取首条提问兜底
			title = truncateRunes(question, 14)
		} else {
			answer := extractReply(tee.buf.String())
			title = askUpstreamTitle(c, question, answer)
			if title == "" {
				title = truncateRunes(question, 14)
			}
		}
		if title == "" {
			return
		}
		payload, _ := common.Marshal(gin.H{
			"type":  "message_delta",
			"delta": gin.H{"title": title},
		})
		_, _ = c.Writer.Write([]byte("\nevent: message_delta\ndata: " + string(payload) + "\n\n"))
		c.Writer.Flush()
	}
}

func truncateRunes(text string, limit int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= limit {
		return string(runes)
	}
	return string(runes[:limit])
}
