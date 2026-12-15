package controller

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

var shanghaiLocation = time.FixedZone("Asia/Shanghai", 8*3600)

const (
	usageRangeToday     = "today"
	usageRangeYesterday = "yesterday"
	usageRange7d        = "7d"
	usageRange30d       = "30d"
	usageRangeMonth     = "month"
	usageRangeAll       = "all"
	usageRangeCustom    = "custom"

	usageGranularityHour = "hour"
	usageGranularityDay  = "day"

	usageSystemUserKey   = "system"
	usageOthersSeriesKey = "others"

	usageCostModePricing = "pricing"
	usageCostModeCost    = "cost"
)

type usageMeta struct {
	Timezone      string `json:"timezone"`
	TimezoneLabel string `json:"timezone_label"`
	Range         string `json:"range"`
	StartDate     string `json:"start_date"`
	EndDate       string `json:"end_date"`
	Granularity   string `json:"granularity"`
	IncludeSystem bool   `json:"include_system"`
	CostMode      string `json:"cost_mode"`
	Currency      string `json:"currency"`
}

type usageSummary struct {
	TotalCostCNY            float64  `json:"total_cost_cny"`
	TotalCostCNYExact       float64  `json:"total_cost_cny_exact"`
	TotalQuota              int64    `json:"total_quota"`
	PricingTotalCNY         float64  `json:"pricing_total_cny"`
	PricingTotalCNYExact    float64  `json:"pricing_total_cny_exact"`
	ActualCostTotalCNY      float64  `json:"actual_cost_total_cny"`
	ActualCostTotalCNYExact float64  `json:"actual_cost_total_cny_exact"`
	BaseCostTotalCNY        float64  `json:"base_cost_total_cny"`
	PaidUsedCNY             float64  `json:"paid_used_cny"`
	GiftUsedCNY             float64  `json:"gift_used_cny"`
	BusinessActualCostCNY   float64  `json:"business_actual_cost_cny"`
	InternalActualCostCNY   float64  `json:"internal_actual_cost_cny"`
	TotalCalls              int64    `json:"total_calls"`
	FailedCalls             int64    `json:"failed_calls"`
	SuccessRate             *float64 `json:"success_rate"`
	TotalTokens             int64    `json:"total_tokens"`
	InputCacheHitTokens     int64    `json:"input_cache_hit_tokens"`
	InputCacheMissTokens    int64    `json:"input_cache_miss_tokens"`
	CacheWriteTokens        int64    `json:"cache_write_tokens"`
	OutputTokens            int64    `json:"output_tokens"`
	ReasoningTokens         int64    `json:"reasoning_tokens"`
	CacheHitRate            *float64 `json:"cache_hit_rate"`
}

type usageCostSeriesItem struct {
	Key               string  `json:"key"`
	Label             string  `json:"label"`
	UserId            *int    `json:"user_id,omitempty"`
	IsOthers          bool    `json:"is_others,omitempty"`
	TotalCostCNY      float64 `json:"total_cost_cny"`
	TotalCostCNYExact float64 `json:"total_cost_cny_exact"`
}

type usageCostTrendPoint struct {
	Bucket            string             `json:"bucket"`
	TotalCostCNY      float64            `json:"total_cost_cny"`
	TotalCostCNYExact float64            `json:"total_cost_cny_exact"`
	Breakdown         map[string]float64 `json:"breakdown"`
}

type usageCostTrendGroup struct {
	Series []usageCostSeriesItem `json:"series"`
	Points []usageCostTrendPoint `json:"points"`
}

type usageCostTrend struct {
	Buckets []string            `json:"buckets"`
	ByAPI   usageCostTrendGroup `json:"by_api"`
	ByUser  usageCostTrendGroup `json:"by_user"`
}

type usageApiTimeSeriesPoint struct {
	Bucket               string  `json:"bucket"`
	Calls                int64   `json:"calls"`
	FailedCalls          int64   `json:"failed_calls"`
	CostCNY              float64 `json:"cost_cny"`
	SecondaryValue       float64 `json:"secondary_value"`
	TotalTokens          int64   `json:"total_tokens"`
	InputCacheHitTokens  int64   `json:"input_cache_hit_tokens"`
	InputCacheMissTokens int64   `json:"input_cache_miss_tokens"`
	CacheWriteTokens     int64   `json:"cache_write_tokens"`
	OutputTokens         int64   `json:"output_tokens"`
	ReasoningTokens      int64   `json:"reasoning_tokens"`
}

type usageApiDetailItem struct {
	ApiID                string                    `json:"api_id"`
	DisplayName          string                    `json:"display_name"`
	Category             string                    `json:"category"`
	BillingUnitType      string                    `json:"billing_unit_type"`
	SecondaryMetricLabel string                    `json:"secondary_metric_label"`
	SecondaryMetricUnit  string                    `json:"secondary_metric_unit"`
	TotalCalls           int64                     `json:"total_calls"`
	FailedCalls          int64                     `json:"failed_calls"`
	TotalCostCNY         float64                   `json:"total_cost_cny"`
	TotalCostCNYExact    float64                   `json:"total_cost_cny_exact"`
	SecondaryTotal       float64                   `json:"secondary_total"`
	TotalTokens          int64                     `json:"total_tokens"`
	InputCacheHitTokens  int64                     `json:"input_cache_hit_tokens"`
	InputCacheMissTokens int64                     `json:"input_cache_miss_tokens"`
	CacheWriteTokens     int64                     `json:"cache_write_tokens"`
	OutputTokens         int64                     `json:"output_tokens"`
	ReasoningTokens      int64                     `json:"reasoning_tokens"`
	CacheHitRate         *float64                  `json:"cache_hit_rate"`
	TimeSeries           []usageApiTimeSeriesPoint `json:"time_series"`
}

type usageApiFilterOption struct {
	ApiID           string `json:"api_id"`
	DisplayName     string `json:"display_name"`
	Category        string `json:"category"`
	BillingUnitType string `json:"billing_unit_type"`
	TotalCalls      int64  `json:"total_calls"`
}

type usageUserFilterOption struct {
	Id         int    `json:"id"`
	Key        string `json:"key"`
	Username   string `json:"username"`
	Phone      string `json:"phone"`
	AuthingId  string `json:"authing_id"`
	Role       int    `json:"role"`
	Status     int    `json:"status"`
	IsDeleted  bool   `json:"is_deleted"`
	IsDisabled bool   `json:"is_disabled"`
	IsSystem   bool   `json:"is_system"`
	Label      string `json:"label"`
}

type usageFilterOptions struct {
	APIs  []usageApiFilterOption  `json:"apis"`
	Users []usageUserFilterOption `json:"users"`
}

type usageStatsResponse struct {
	Meta          usageMeta            `json:"meta"`
	Summary       usageSummary         `json:"summary"`
	CostTrend     usageCostTrend       `json:"cost_trend"`
	ApiDetails    []usageApiDetailItem `json:"api_details"`
	FilterOptions usageFilterOptions   `json:"filter_options"`
}

type usageQueryParams struct {
	Range         string
	StartDate     time.Time
	EndDate       time.Time
	StartUnix     int64
	EndUnix       int64
	Granularity   string
	IncludeSystem bool
	CostMode      string
	SelectedAPIs  map[string]struct{}
	SelectedUsers map[string]struct{}
	NumericUsers  []int
	SelectSystem  bool
}

type usageDBUser struct {
	Id        int            `gorm:"column:id"`
	Username  string         `gorm:"column:username"`
	Phone     *string        `gorm:"column:phone"`
	AuthingId *string        `gorm:"column:authing_id"`
	Role      int            `gorm:"column:role"`
	Status    int            `gorm:"column:status"`
	DeletedAt gorm.DeletedAt `gorm:"column:deleted_at"`
}

type usageRawLog struct {
	Id               int    `gorm:"column:id"`
	UserId           int    `gorm:"column:user_id"`
	CreatedAt        int64  `gorm:"column:created_at"`
	Type             int    `gorm:"column:type"`
	ChannelId        int    `gorm:"column:channel_id"`
	Username         string `gorm:"column:username"`
	TokenName        string `gorm:"column:token_name"`
	ModelName        string `gorm:"column:model_name"`
	Quota            int    `gorm:"column:quota"`
	BaseQuota        int    `gorm:"column:base_quota"`
	ActualCostQuota  int    `gorm:"column:actual_cost_quota"`
	PaidQuotaUsed    int    `gorm:"column:paid_quota_used"`
	GiftQuotaUsed    int    `gorm:"column:gift_quota_used"`
	CostCategory     string `gorm:"column:cost_category"`
	PromptTokens     int    `gorm:"column:prompt_tokens"`
	CompletionTokens int    `gorm:"column:completion_tokens"`
	Other            string `gorm:"column:other"`
}

type usageToolSurcharge struct {
	Name   string  `json:"name"`
	Count  int     `json:"count"`
	Price  float64 `json:"price"`
	Source string  `json:"source"`
}

type usageLogOther struct {
	IsSystemCost          bool                 `json:"is_system_cost"`
	UsageSemantic         string               `json:"usage_semantic"`
	Claude                bool                 `json:"claude"`
	CacheTokens           int                  `json:"cache_tokens"`
	CacheWriteTokens      int                  `json:"cache_write_tokens"`
	CacheCreationTokens   int                  `json:"cache_creation_tokens"`
	CacheCreationTokens5m int                  `json:"cache_creation_tokens_5m"`
	CacheCreationTokens1h int                  `json:"cache_creation_tokens_1h"`
	ReasoningTokens       int                  `json:"reasoning_tokens"`
	BillingUnit           string               `json:"billing_unit"`
	BillingQuantity       *float64             `json:"billing_quantity"`
	BillingQuantityUnit   string               `json:"billing_quantity_unit"`
	GroupRatio            float64              `json:"group_ratio"`
	ToolSurcharges        []usageToolSurcharge `json:"tool_surcharges"`
}

type usageAPISchema struct {
	ApiID                string
	DisplayName          string
	Category             string
	BillingUnitType      string
	SecondaryMetricLabel string
	SecondaryMetricUnit  string
}

type usageAPILogHint struct {
	BillingUnit         string
	BillingQuantityUnit string
}

type usageServerToolSlice struct {
	ApiID           string
	Count           int64
	Quota           int64 // active mode quota
	PricingQuota    int64
	ActualCostQuota int64
}

type usageParsedLog struct {
	Log                   usageRawLog
	Other                 usageLogOther
	Bucket                string
	UserKey               string
	IsSystemTag           bool
	IsSystemCost          bool
	ParentAPI             string
	BaseQuota             int64
	ActualCostQuota       int64
	ParentQuota           int64 // active mode quota
	ParentPricingQuota    int64
	ParentActualCostQuota int64
	ServerTools           []usageServerToolSlice
}

type usageBucketAgg struct {
	Calls           int64
	FailedCalls     int64
	Quota           int64 // active mode quota
	PricingQuota    int64
	ActualCostQuota int64
	SecondaryValue  float64
	InputCacheHit   int64
	InputCacheMiss  int64
	CacheWrite      int64
	Output          int64
	Reasoning       int64
}

type usageCSVGroupKey struct {
	Bucket  string
	ApiID   string
	UserKey string
}

type usageUserIdentity struct {
	UserID   string
	Username string
	Status   string
}

func parseUsageQueryParams(c *gin.Context, now time.Time) (usageQueryParams, error) {
	nowSH := now.In(shanghaiLocation)
	todayStart := time.Date(nowSH.Year(), nowSH.Month(), nowSH.Day(), 0, 0, 0, 0, shanghaiLocation)

	rangeParam := strings.ToLower(strings.TrimSpace(c.DefaultQuery("range", usageRange30d)))
	switch rangeParam {
	case usageRangeToday, usageRangeYesterday, usageRange7d, usageRange30d, usageRangeMonth, usageRangeAll, usageRangeCustom:
	default:
		rangeParam = usageRange30d
	}

	costMode := strings.ToLower(strings.TrimSpace(c.DefaultQuery("cost_mode", usageCostModePricing)))
	if costMode != usageCostModeCost {
		costMode = usageCostModePricing
	}

	params := usageQueryParams{
		Range:         rangeParam,
		IncludeSystem: strings.EqualFold(strings.TrimSpace(c.Query("include_system")), "true"),
		CostMode:      costMode,
		SelectedAPIs:  parseCSVQuerySet(c.Query("api_ids")),
		SelectedUsers: parseCSVQuerySet(c.Query("user_ids")),
	}

	for key := range params.SelectedUsers {
		if key == usageSystemUserKey {
			params.SelectSystem = true
			continue
		}
		if uid, err := strconv.Atoi(key); err == nil && uid > 0 {
			params.NumericUsers = append(params.NumericUsers, uid)
		}
	}
	slices.Sort(params.NumericUsers)

	switch rangeParam {
	case usageRangeToday:
		params.StartDate = todayStart
		params.EndDate = todayStart
		params.StartUnix = todayStart.Unix()
		params.EndUnix = todayStart.AddDate(0, 0, 1).Unix() - 1
		params.Granularity = usageGranularityHour
	case usageRangeYesterday:
		yest := todayStart.AddDate(0, 0, -1)
		params.StartDate = yest
		params.EndDate = yest
		params.StartUnix = yest.Unix()
		params.EndUnix = todayStart.Unix() - 1
		params.Granularity = usageGranularityHour
	case usageRange7d:
		params.StartDate = todayStart.AddDate(0, 0, -6)
		params.EndDate = todayStart
		params.StartUnix = params.StartDate.Unix()
		params.EndUnix = todayStart.AddDate(0, 0, 1).Unix() - 1
		params.Granularity = usageGranularityDay
	case usageRange30d:
		params.StartDate = todayStart.AddDate(0, 0, -29)
		params.EndDate = todayStart
		params.StartUnix = params.StartDate.Unix()
		params.EndUnix = todayStart.AddDate(0, 0, 1).Unix() - 1
		params.Granularity = usageGranularityDay
	case usageRangeMonth:
		params.StartDate = time.Date(nowSH.Year(), nowSH.Month(), 1, 0, 0, 0, 0, shanghaiLocation)
		params.EndDate = todayStart
		params.StartUnix = params.StartDate.Unix()
		params.EndUnix = todayStart.AddDate(0, 0, 1).Unix() - 1
		params.Granularity = usageGranularityDay
	case usageRangeCustom:
		startStr := strings.TrimSpace(c.Query("start_date"))
		endStr := strings.TrimSpace(c.Query("end_date"))
		if startStr == "" && endStr == "" {
			return params, fmt.Errorf("missing custom date range")
		}
		if startStr == "" {
			startStr = endStr
		}
		if endStr == "" {
			endStr = startStr
		}
		startDate, err := time.ParseInLocation("2006-01-02", startStr, shanghaiLocation)
		if err != nil {
			return params, err
		}
		endDate, err := time.ParseInLocation("2006-01-02", endStr, shanghaiLocation)
		if err != nil {
			return params, err
		}
		if endDate.Before(startDate) {
			return params, fmt.Errorf("end_date before start_date")
		}
		params.StartDate = startDate
		params.EndDate = endDate
		params.StartUnix = startDate.Unix()
		params.EndUnix = endDate.AddDate(0, 0, 1).Unix() - 1
		if startDate.Equal(endDate) {
			params.Granularity = usageGranularityHour
		} else {
			params.Granularity = usageGranularityDay
		}
	case usageRangeAll:
		params.StartDate = todayStart
		params.EndDate = todayStart
		params.Granularity = usageGranularityDay
	}

	return params, nil
}

func parseCSVQuerySet(raw string) map[string]struct{} {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	set := make(map[string]struct{})
	for part := range strings.SplitSeq(raw, ",") {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			set[trimmed] = struct{}{}
		}
	}
	if len(set) == 0 {
		return nil
	}
	return set
}

func loadAllUsageUsers() (map[int]usageDBUser, []usageDBUser, error) {
	if model.DB == nil {
		return map[int]usageDBUser{}, nil, nil
	}
	var users []usageDBUser
	err := model.DB.Unscoped().
		Table("users").
		Select("id, username, phone, authing_id, role, status, deleted_at").
		Order("id ASC").
		Find(&users).Error
	if err != nil {
		return nil, nil, err
	}
	userMap := make(map[int]usageDBUser, len(users))
	for _, u := range users {
		userMap[u.Id] = u
	}
	return userMap, users, nil
}

func findDeletedUsersWithLogs(users []usageDBUser) (map[int]bool, error) {
	result := make(map[int]bool)
	if model.LOG_DB == nil {
		return result, nil
	}
	var deletedIDs []int
	for _, u := range users {
		if u.DeletedAt.Valid {
			deletedIDs = append(deletedIDs, u.Id)
		}
	}
	if len(deletedIDs) == 0 {
		return result, nil
	}
	const chunkSize = 500
	for start := 0; start < len(deletedIDs); start += chunkSize {
		end := min(start+chunkSize, len(deletedIDs))
		var foundIDs []int
		err := model.LOG_DB.Table("logs").
			Select("DISTINCT user_id").
			Where("type IN ? AND user_id IN ?", []int{model.LogTypeConsume, model.LogTypeError}, deletedIDs[start:end]).
			Pluck("user_id", &foundIDs).Error
		if err != nil {
			return nil, err
		}
		for _, id := range foundIDs {
			result[id] = true
		}
	}
	return result, nil
}

func queryUsageLogs(params usageQueryParams) ([]usageRawLog, error) {
	if model.LOG_DB == nil {
		return nil, nil
	}
	tx := model.LOG_DB.Table("logs").
		Select("id, user_id, created_at, type, channel_id, username, token_name, model_name, quota, base_quota, actual_cost_quota, paid_quota_used, gift_quota_used, cost_category, prompt_tokens, completion_tokens, other").
		Where("type IN ?", []int{model.LogTypeConsume, model.LogTypeError})

	if params.Range != usageRangeAll {
		tx = tx.Where("created_at >= ? AND created_at <= ?", params.StartUnix, params.EndUnix)
	}
	if !params.IncludeSystem {
		tx = tx.Where("user_id > 0 AND token_name NOT IN ?", []string{"Model test", "AutoTitle"})
	}
	if len(params.SelectedUsers) > 0 && !params.SelectSystem {
		if len(params.NumericUsers) == 0 {
			return nil, nil
		}
		tx = tx.Where("user_id IN ?", params.NumericUsers)
	}

	if common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		tx = tx.Order("created_at ASC")
	} else {
		tx = tx.Order("created_at ASC, id ASC")
	}

	var rows []usageRawLog
	if err := tx.Find(&rows).Error; err != nil {
		return nil, err
	}
	return rows, nil
}

func parseUsageLogOther(raw string) usageLogOther {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		return usageLogOther{}
	}
	var parsed usageLogOther
	_ = common.UnmarshalJsonStr(trimmed, &parsed)
	return parsed
}

func mapServerToolAPIID(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "server-tool-") {
		return trimmed
	}
	switch trimmed {
	case "deepseek_search":
		return "server-tool-search"
	case "deepseek_fetch":
		return "server-tool-fetch"
	default:
		return "server-tool-" + trimmed
	}
}

func computeServerToolSlices(quota int, other usageLogOther) ([]usageServerToolSlice, int64) {
	if len(other.ToolSurcharges) == 0 {
		return nil, 0
	}
	groupRatio := other.GroupRatio
	if groupRatio <= 0 {
		groupRatio = 1
	}
	remaining := int64(max(0, quota))
	var slicesOut []usageServerToolSlice
	var surchargeTotal int64
	for _, item := range other.ToolSurcharges {
		if item.Source == "direct" || item.Name == "" || item.Count <= 0 {
			continue
		}
		apiID := mapServerToolAPIID(item.Name)
		if apiID == "" {
			continue
		}
		var itemQuota int64
		if item.Price > 0 && remaining > 0 {
			rawQuota := float64(common.QuotaRound(item.Price * float64(item.Count) / 1000.0 * groupRatio * perYuanQuota()))
			computed := int64(max(0, rawQuota))
			itemQuota = min(computed, remaining)
			remaining -= itemQuota
			surchargeTotal += itemQuota
		}
		slicesOut = append(slicesOut, usageServerToolSlice{
			ApiID: apiID,
			Count: int64(item.Count),
			Quota: itemQuota,
		})
	}
	return slicesOut, surchargeTotal
}

func buildParsedLog(row usageRawLog, userMap map[int]usageDBUser, costMode string, channelCostRatio map[int]float64, defaultGroupRatio float64) usageParsedLog {
	other := parseUsageLogOther(row.Other)
	isSystemTag := row.UserId <= 0 ||
		row.TokenName == "Model test" ||
		row.TokenName == "AutoTitle" ||
		other.IsSystemCost ||
		row.CostCategory == model.LogCostCategorySystemTest ||
		row.CostCategory == model.LogCostCategorySystemFeature

	userRole := 0
	isAdmin := false
	if row.UserId > 0 {
		if u, ok := userMap[row.UserId]; ok {
			userRole = u.Role
			if u.Role >= common.RoleAdminUser {
				isAdmin = true
			}
		}
	}
	if row.CostCategory == model.LogCostCategoryInternalAdmin {
		isAdmin = true
	}

	userKey := strconv.Itoa(row.UserId)
	if isSystemTag {
		userKey = usageSystemUserKey
	}

	cat := classifyConsumeLogCategory(row.TokenName, row.UserId, userRole, row.Other, row.CostCategory)
	cRatio := 1.0
	if r, ok := channelCostRatio[row.ChannelId]; ok {
		cRatio = r
	}
	effBase, effActual := effectiveLogCosts(row.Quota, row.BaseQuota, row.ActualCostQuota, cat, row.Other, cRatio, defaultGroupRatio)
	pricingTotal := int64(max(0, row.Quota))
	baseTotal := int64(max(0, effBase))
	actualTotal := int64(max(0, effActual))

	var serverTools []usageServerToolSlice
	var pricingSurchargeTotal int64
	var actualSurchargeTotal int64
	if row.Type == model.LogTypeConsume {
		serverTools, pricingSurchargeTotal = computeServerToolSlices(row.Quota, other)
		remActual := actualTotal
		for i := range serverTools {
			serverTools[i].PricingQuota = serverTools[i].Quota
			var scaledActual int64
			if pricingTotal > 0 && serverTools[i].PricingQuota > 0 && remActual > 0 {
				raw := int64(common.QuotaRound(float64(serverTools[i].PricingQuota) * float64(actualTotal) / float64(pricingTotal)))
				scaledActual = min(max(int64(0), raw), remActual)
				remActual -= scaledActual
				actualSurchargeTotal += scaledActual
			}
			serverTools[i].ActualCostQuota = scaledActual
			if costMode == usageCostModeCost {
				serverTools[i].Quota = scaledActual
			} else {
				serverTools[i].Quota = serverTools[i].PricingQuota
			}
		}
	}
	parentPricing := max(int64(0), pricingTotal-pricingSurchargeTotal)
	parentActual := max(int64(0), actualTotal-actualSurchargeTotal)
	parentActive := parentPricing
	if costMode == usageCostModeCost {
		parentActive = parentActual
	}

	return usageParsedLog{
		Log:                   row,
		Other:                 other,
		UserKey:               userKey,
		IsSystemTag:           isSystemTag,
		IsSystemCost:          isSystemTag || isAdmin,
		ParentAPI:             strings.TrimSpace(row.ModelName),
		BaseQuota:             baseTotal,
		ActualCostQuota:       actualTotal,
		ParentQuota:           parentActive,
		ParentPricingQuota:    parentPricing,
		ParentActualCostQuota: parentActual,
		ServerTools:           serverTools,
	}
}

func matchesSelectedUsers(p usageParsedLog, params usageQueryParams) bool {
	if len(params.SelectedUsers) == 0 {
		return true
	}
	if params.SelectSystem && p.IsSystemTag {
		return true
	}
	if p.Log.UserId > 0 {
		if _, ok := params.SelectedUsers[strconv.Itoa(p.Log.UserId)]; ok {
			return true
		}
	}
	return false
}

func discoverConfiguredAPIs(observedAPIs map[string]usageAPILogHint) map[string]usageAPISchema {
	apiHints := make(map[string]usageAPILogHint, len(observedAPIs))
	for k, v := range observedAPIs {
		apiHints[k] = v
	}

	ensureAPI := func(apiID string) {
		trimmed := strings.TrimSpace(apiID)
		if trimmed == "" {
			return
		}
		if _, exists := apiHints[trimmed]; !exists {
			apiHints[trimmed] = usageAPILogHint{}
		}
	}

	if model.DB != nil {
		var channels []struct {
			Id     int    `gorm:"column:id"`
			Type   int    `gorm:"column:type"`
			Models string `gorm:"column:models"`
		}
		if err := model.DB.Table("channels").Select("id, type, models").Find(&channels).Error; err == nil {
			hasDeepSeek := false
			for _, ch := range channels {
				if ch.Type == constant.ChannelTypeDeepSeek {
					hasDeepSeek = true
				}
				for part := range strings.SplitSeq(ch.Models, ",") {
					ensureAPI(part)
				}
			}
			if hasDeepSeek {
				ensureAPI("server-tool-search")
				ensureAPI("server-tool-fetch")
			}
		}

		var modelNames []string
		if err := model.DB.Model(&model.Model{}).Where("name_rule = ?", model.NameRuleExact).Pluck("model_name", &modelNames).Error; err == nil {
			for _, name := range modelNames {
				ensureAPI(name)
			}
		}
	}

	builtinExprs := billing_setting.GetBuiltinBillingExprCopy()
	for name, expr := range billing_setting.GetBillingExprCopy() {
		if builtinExpr, isBuiltin := builtinExprs[name]; isBuiltin && expr == builtinExpr {
			continue
		}
		ensureAPI(name)
	}

	schemas := make(map[string]usageAPISchema, len(apiHints))
	for apiID, hint := range apiHints {
		schemas[apiID] = classifyAPISchema(apiID, hint)
	}
	return schemas
}

func classifyAPISchema(apiID string, hint usageAPILogHint) usageAPISchema {
	if strings.HasPrefix(apiID, "server-tool-") {
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "server_tool",
			BillingUnitType:      "request",
			SecondaryMetricLabel: "计费次数",
			SecondaryMetricUnit:  "次",
		}
	}

	// 1. Check observed log billing_unit / billing_quantity_unit (excluding "token").
	if schema, ok := classifyByBillingUnit(apiID, hint.BillingUnit, hint.BillingQuantityUnit); ok {
		return schema
	}

	// 2. Check configured or built-in billing expression via AST inspection.
	if expr, ok := billing_setting.GetBillingExpr(apiID); ok && strings.TrimSpace(expr) != "" {
		unit, _ := billingexpr.InspectBillingUnit(expr)
		if schema, ok := classifyByBillingUnit(apiID, string(unit), unit.QuantityUnitName()); ok {
			return schema
		}
	}

	// 3. Legacy model name pattern fallback.
	lower := strings.ToLower(apiID)
	switch {
	case strings.Contains(lower, "asr") || strings.Contains(lower, "whisper") || strings.Contains(lower, "transcription"):
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费时长",
			SecondaryMetricUnit:  "秒",
		}
	case strings.Contains(lower, "tts") || strings.Contains(lower, "speech"):
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费字数",
			SecondaryMetricUnit:  "字符",
		}
	case strings.Contains(lower, "ocr"):
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费页数",
			SecondaryMetricUnit:  "页",
		}
	case lower == constant.DeepSeekSearchModel || lower == constant.DeepSeekFetchModel || strings.HasPrefix(lower, "tool-"):
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "tool",
			BillingUnitType:      "request",
			SecondaryMetricLabel: "计费次数",
			SecondaryMetricUnit:  "次",
		}
	default:
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "llm",
			BillingUnitType:      "token",
			SecondaryMetricLabel: "Tokens(令牌)",
			SecondaryMetricUnit:  "token",
		}
	}
}

func classifyByBillingUnit(apiID, billingUnit, quantityUnit string) (usageAPISchema, bool) {
	unit := strings.ToLower(strings.TrimSpace(billingUnit))
	qtyUnit := strings.TrimSpace(quantityUnit)
	qtyLower := strings.ToLower(qtyUnit)

	if unit == string(billingexpr.BillingUnitToken) && qtyUnit == "" {
		return usageAPISchema{}, false
	}

	switch {
	case unit == string(billingexpr.BillingUnitPerAudioHour) || qtyLower == "second" || qtyLower == "seconds":
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费时长",
			SecondaryMetricUnit:  "秒",
		}, true
	case unit == string(billingexpr.BillingUnitPer10KChars) || qtyLower == "char" || qtyLower == "chars":
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费字数",
			SecondaryMetricUnit:  "字符",
		}, true
	case unit == string(billingexpr.BillingUnitPer1KPages) || qtyLower == "page" || qtyLower == "pages":
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费页数",
			SecondaryMetricUnit:  "页",
		}, true
	case unit == string(billingexpr.BillingUnitPer1KReqs) || unit == string(billingexpr.BillingUnitRequest) || qtyLower == "request" || qtyLower == "requests":
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "tool",
			BillingUnitType:      "request",
			SecondaryMetricLabel: "计费次数",
			SecondaryMetricUnit:  "次",
		}, true
	case unit != "" && unit != string(billingexpr.BillingUnitToken):
		displayUnit := qtyUnit
		if displayUnit == "" {
			displayUnit = billingUnit
		}
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费用量",
			SecondaryMetricUnit:  displayUnit,
		}, true
	case qtyUnit != "" && unit != string(billingexpr.BillingUnitToken):
		return usageAPISchema{
			ApiID:                apiID,
			DisplayName:          apiID,
			Category:             "multimodal",
			BillingUnitType:      "metered",
			SecondaryMetricLabel: "计费用量",
			SecondaryMetricUnit:  qtyUnit,
		}, true
	default:
		return usageAPISchema{}, false
	}
}

func computeLogTokens(row usageRawLog, other usageLogOther) (hit, miss, write, output, reasoning int64) {
	hit = int64(max(0, other.CacheTokens))
	isAnthropic := other.UsageSemantic == "anthropic" || (other.UsageSemantic == "" && other.Claude)
	if isAnthropic {
		cw := other.CacheWriteTokens
		if cw <= 0 {
			if other.CacheCreationTokens > 0 {
				cw = other.CacheCreationTokens
			} else if other.CacheCreationTokens5m > 0 || other.CacheCreationTokens1h > 0 {
				cw = max(0, other.CacheCreationTokens5m) + max(0, other.CacheCreationTokens1h)
			}
		}
		write = int64(max(0, cw))
		miss = int64(max(0, row.PromptTokens)) + write
	} else {
		miss = max(int64(0), int64(max(0, row.PromptTokens))-hit)
		write = int64(max(0, other.CacheWriteTokens))
	}
	output = int64(max(0, row.CompletionTokens))
	reasoning = int64(max(0, other.ReasoningTokens))
	return hit, miss, write, output, reasoning
}

func computeLogSecondaryQuantity(schema usageAPISchema, row usageRawLog, other usageLogOther) float64 {
	if schema.BillingUnitType == "token" {
		return 0
	}
	if other.BillingQuantity != nil && *other.BillingQuantity > 0 && other.BillingUnit != string(billingexpr.BillingUnitToken) {
		return *other.BillingQuantity
	}
	if schema.BillingUnitType == "request" {
		return 1
	}
	// Metered legacy fallback: ASR / TTS / OCR stored seconds / chars / pages in prompt_tokens.
	switch schema.SecondaryMetricUnit {
	case "秒", "字符", "页":
		return float64(max(0, row.PromptTokens))
	default:
		return float64(max(0, row.PromptTokens))
	}
}

func formatUsageBucket(ts int64, granularity string) string {
	t := time.Unix(ts, 0).In(shanghaiLocation)
	if granularity == usageGranularityHour {
		return fmt.Sprintf("%02d:00", t.Hour())
	}
	return t.Format("2006-01-02")
}

func buildContinuousBuckets(startDate, endDate time.Time, granularity string) []string {
	if granularity == usageGranularityHour {
		buckets := make([]string, 24)
		for h := range 24 {
			buckets[h] = fmt.Sprintf("%02d:00", h)
		}
		return buckets
	}
	if endDate.Before(startDate) {
		return []string{startDate.Format("2006-01-02")}
	}
	var buckets []string
	for d := startDate; !d.After(endDate); d = d.AddDate(0, 0, 1) {
		buckets = append(buckets, d.Format("2006-01-02"))
	}
	return buckets
}

func isOnlyServerToolsSelected(selected map[string]struct{}) bool {
	if len(selected) == 0 {
		return false
	}
	for apiID := range selected {
		if !strings.HasPrefix(apiID, "server-tool-") {
			return false
		}
	}
	return true
}

func computeUsageStats(c *gin.Context, now time.Time) (usageStatsResponse, map[usageCSVGroupKey]*usageBucketAgg, map[string]usageAPISchema, map[string]usageUserIdentity, error) {
	params, err := parseUsageQueryParams(c, now)
	if err != nil {
		return usageStatsResponse{}, nil, nil, nil, err
	}

	userMap, allUsers, err := loadAllUsageUsers()
	if err != nil {
		return usageStatsResponse{}, nil, nil, nil, err
	}
	deletedWithLogs, err := findDeletedUsersWithLogs(allUsers)
	if err != nil {
		return usageStatsResponse{}, nil, nil, nil, err
	}
	rawLogs, err := queryUsageLogs(params)
	if err != nil {
		return usageStatsResponse{}, nil, nil, nil, err
	}

	channelCostRatio := make(map[int]float64)
	if model.DB != nil {
		var channels []model.Channel
		if err := model.DB.Select("id, cost_ratio").Find(&channels).Error; err == nil {
			for i := range channels {
				channelCostRatio[channels[i].Id] = channels[i].GetCostRatio()
			}
		}
	}
	defaultGroupRatio := ratio_setting.GetGroupRatio("default")
	if defaultGroupRatio <= 0 {
		defaultGroupRatio = 1.0
	}

	// Build parsed logs filtered by include_system and user_ids, while also
	// collecting observed API metadata for schema discovery and filter_options.
	observedAPIs := make(map[string]usageAPILogHint)
	preAPIFilterLogs := make([]usageParsedLog, 0, len(rawLogs))
	hardDeletedUsers := make(map[int]string)

	for _, row := range rawLogs {
		parsed := buildParsedLog(row, userMap, params.CostMode, channelCostRatio, defaultGroupRatio)
		if !params.IncludeSystem && parsed.IsSystemCost {
			continue
		}
		if !matchesSelectedUsers(parsed, params) {
			continue
		}
		if row.UserId > 0 {
			if _, exists := userMap[row.UserId]; !exists {
				if _, seen := hardDeletedUsers[row.UserId]; !seen {
					hardDeletedUsers[row.UserId] = row.Username
				}
			}
		}

		if parsed.ParentAPI != "" {
			hint := observedAPIs[parsed.ParentAPI]
			if parsed.Other.BillingUnit != "" && hint.BillingUnit == "" {
				hint.BillingUnit = parsed.Other.BillingUnit
			}
			if parsed.Other.BillingQuantityUnit != "" && hint.BillingQuantityUnit == "" {
				hint.BillingQuantityUnit = parsed.Other.BillingQuantityUnit
			}
			observedAPIs[parsed.ParentAPI] = hint
		}
		for _, st := range parsed.ServerTools {
			if _, exists := observedAPIs[st.ApiID]; !exists {
				observedAPIs[st.ApiID] = usageAPILogHint{
					BillingUnit:         string(billingexpr.BillingUnitPer1KReqs),
					BillingQuantityUnit: "request",
				}
			}
		}

		preAPIFilterLogs = append(preAPIFilterLogs, parsed)
	}

	schemas := discoverConfiguredAPIs(observedAPIs)
	onlyServerTools := isOnlyServerToolsSelected(params.SelectedAPIs)
	hasAPIFilter := len(params.SelectedAPIs) > 0

	// Determine matching logs (post api_ids filter) for range=all boundary calculation.
	matchingLogs := make([]usageParsedLog, 0, len(preAPIFilterLogs))
	for _, p := range preAPIFilterLogs {
		if !hasAPIFilter {
			matchingLogs = append(matchingLogs, p)
			continue
		}
		_, parentSelected := params.SelectedAPIs[p.ParentAPI]
		hasSelectedTool := false
		for _, st := range p.ServerTools {
			if _, ok := params.SelectedAPIs[st.ApiID]; ok {
				hasSelectedTool = true
				break
			}
		}
		if parentSelected || hasSelectedTool {
			matchingLogs = append(matchingLogs, p)
		}
	}

	// Adjust range=all start/end dates from earliest/latest matching log in Asia/Shanghai.
	if params.Range == usageRangeAll && len(matchingLogs) > 0 {
		minTs := matchingLogs[0].Log.CreatedAt
		maxTs := matchingLogs[0].Log.CreatedAt
		for _, p := range matchingLogs[1:] {
			if p.Log.CreatedAt < minTs {
				minTs = p.Log.CreatedAt
			}
			if p.Log.CreatedAt > maxTs {
				maxTs = p.Log.CreatedAt
			}
		}
		minTime := time.Unix(minTs, 0).In(shanghaiLocation)
		maxTime := time.Unix(maxTs, 0).In(shanghaiLocation)
		minDay := time.Date(minTime.Year(), minTime.Month(), minTime.Day(), 0, 0, 0, 0, shanghaiLocation)
		maxDay := time.Date(maxTime.Year(), maxTime.Month(), maxTime.Day(), 0, 0, 0, 0, shanghaiLocation)
		params.StartDate = minDay
		if maxDay.After(params.EndDate) {
			params.EndDate = maxDay
		}
	}

	buckets := buildContinuousBuckets(params.StartDate, params.EndDate, params.Granularity)
	bucketIndex := make(map[string]int, len(buckets))
	for idx, b := range buckets {
		bucketIndex[b] = idx
	}

	// User identity lookup for labels & CSV.
	userIdentities := make(map[string]usageUserIdentity, len(allUsers)+len(hardDeletedUsers)+1)
	userIdentities[usageSystemUserKey] = usageUserIdentity{
		UserID:   usageSystemUserKey,
		Username: "系统调用",
		Status:   "系统调用",
	}
	for _, u := range allUsers {
		status := "正常"
		if u.DeletedAt.Valid {
			status = "已删除"
		} else if u.Status != common.UserStatusEnabled {
			status = "已禁用"
		}
		userIdentities[strconv.Itoa(u.Id)] = usageUserIdentity{
			UserID:   strconv.Itoa(u.Id),
			Username: u.Username,
			Status:   status,
		}
	}
	for uid, uname := range hardDeletedUsers {
		name := uname
		if name == "" {
			name = fmt.Sprintf("user-%d", uid)
		}
		userIdentities[strconv.Itoa(uid)] = usageUserIdentity{
			UserID:   strconv.Itoa(uid),
			Username: name,
			Status:   "已删除",
		}
	}

	// Pre-api-filter call counts for filter_options.apis.
	filterAPICallCounts := make(map[string]int64, len(schemas))
	for _, p := range preAPIFilterLogs {
		if p.Log.Type == model.LogTypeConsume {
			if p.ParentAPI != "" {
				filterAPICallCounts[p.ParentAPI]++
			}
			for _, st := range p.ServerTools {
				filterAPICallCounts[st.ApiID] += st.Count
			}
		}
	}

	// Aggregation maps.
	var summary usageSummary
	var (
		summaryPricingQuota            int64
		summaryActualCostQuota         int64
		summaryBaseCostQuota           int64
		summaryPaidUsedQuota           int64
		summaryGiftUsedQuota           int64
		summaryBusinessActualCostQuota int64
		summaryInternalActualCostQuota int64
	)
	apiTotals := make(map[string]*usageBucketAgg, len(schemas))
	apiBuckets := make(map[string]map[string]*usageBucketAgg, len(schemas))
	for apiID := range schemas {
		if hasAPIFilter {
			if _, ok := params.SelectedAPIs[apiID]; !ok {
				continue
			}
		}
		apiTotals[apiID] = &usageBucketAgg{}
		apiBuckets[apiID] = make(map[string]*usageBucketAgg)
	}

	userQuotaTotals := make(map[string]int64)
	userBucketQuotas := make(map[string]map[string]int64)
	bucketTotalQuotas := make(map[string]int64, len(buckets))
	csvGroups := make(map[usageCSVGroupKey]*usageBucketAgg)

	ensureCSVGroup := func(bucket, apiID, userKey string) *usageBucketAgg {
		k := usageCSVGroupKey{Bucket: bucket, ApiID: apiID, UserKey: userKey}
		agg, ok := csvGroups[k]
		if !ok {
			agg = &usageBucketAgg{}
			csvGroups[k] = agg
		}
		return agg
	}
	ensureAPIBucket := func(apiID, bucket string) *usageBucketAgg {
		m, ok := apiBuckets[apiID]
		if !ok {
			m = make(map[string]*usageBucketAgg)
			apiBuckets[apiID] = m
		}
		agg, ok := m[bucket]
		if !ok {
			agg = &usageBucketAgg{}
			m[bucket] = agg
		}
		return agg
	}
	addUserBucketQuota := func(userKey, bucket string, q int64) {
		if q <= 0 {
			return
		}
		userQuotaTotals[userKey] += q
		m, ok := userBucketQuotas[userKey]
		if !ok {
			m = make(map[string]int64)
			userBucketQuotas[userKey] = m
		}
		m[bucket] += q
		bucketTotalQuotas[bucket] += q
	}

	for _, p := range matchingLogs {
		bucket := formatUsageBucket(p.Log.CreatedAt, params.Granularity)
		if _, ok := bucketIndex[bucket]; !ok {
			continue
		}

		parentAPI := p.ParentAPI
		_, parentSelected := params.SelectedAPIs[parentAPI]
		includeParent := !hasAPIFilter || parentSelected

		if p.Log.Type == model.LogTypeError {
			if includeParent && parentAPI != "" {
				summary.FailedCalls++
				if tot := apiTotals[parentAPI]; tot != nil {
					tot.FailedCalls++
				}
				ensureAPIBucket(parentAPI, bucket).FailedCalls++
				ensureCSVGroup(bucket, parentAPI, p.UserKey).FailedCalls++
			}
			continue
		}

		// LogTypeConsume
		var logTotalQuota int64
		var logPricingQuota int64
		var logActualCostQuota int64
		if includeParent && parentAPI != "" {
			schema := schemas[parentAPI]
			tot := apiTotals[parentAPI]
			if tot == nil {
				tot = &usageBucketAgg{}
				apiTotals[parentAPI] = tot
			}
			bAgg := ensureAPIBucket(parentAPI, bucket)
			cAgg := ensureCSVGroup(bucket, parentAPI, p.UserKey)

			tot.Calls++
			bAgg.Calls++
			cAgg.Calls++

			tot.Quota += p.ParentQuota
			bAgg.Quota += p.ParentQuota
			cAgg.Quota += p.ParentQuota
			tot.PricingQuota += p.ParentPricingQuota
			bAgg.PricingQuota += p.ParentPricingQuota
			cAgg.PricingQuota += p.ParentPricingQuota
			tot.ActualCostQuota += p.ParentActualCostQuota
			bAgg.ActualCostQuota += p.ParentActualCostQuota
			cAgg.ActualCostQuota += p.ParentActualCostQuota
			logTotalQuota += p.ParentQuota
			logPricingQuota += p.ParentPricingQuota
			logActualCostQuota += p.ParentActualCostQuota

			if schema.BillingUnitType == "token" {
				hit, miss, write, out, reason := computeLogTokens(p.Log, p.Other)
				tot.InputCacheHit += hit
				tot.InputCacheMiss += miss
				tot.CacheWrite += write
				tot.Output += out
				tot.Reasoning += reason

				bAgg.InputCacheHit += hit
				bAgg.InputCacheMiss += miss
				bAgg.CacheWrite += write
				bAgg.Output += out
				bAgg.Reasoning += reason

				cAgg.InputCacheHit += hit
				cAgg.InputCacheMiss += miss
				cAgg.CacheWrite += write
				cAgg.Output += out
				cAgg.Reasoning += reason

				summary.InputCacheHitTokens += hit
				summary.InputCacheMissTokens += miss
				summary.CacheWriteTokens += write
				summary.OutputTokens += out
				summary.ReasoningTokens += reason
			} else {
				qty := computeLogSecondaryQuantity(schema, p.Log, p.Other)
				tot.SecondaryValue += qty
				bAgg.SecondaryValue += qty
				cAgg.SecondaryValue += qty
			}
		}

		var serverToolCallsForLog int64
		for _, st := range p.ServerTools {
			if hasAPIFilter {
				if _, ok := params.SelectedAPIs[st.ApiID]; !ok {
					continue
				}
			}
			tot := apiTotals[st.ApiID]
			if tot == nil {
				tot = &usageBucketAgg{}
				apiTotals[st.ApiID] = tot
			}
			bAgg := ensureAPIBucket(st.ApiID, bucket)
			cAgg := ensureCSVGroup(bucket, st.ApiID, p.UserKey)

			tot.Calls += st.Count
			bAgg.Calls += st.Count
			cAgg.Calls += st.Count

			tot.SecondaryValue += float64(st.Count)
			bAgg.SecondaryValue += float64(st.Count)
			cAgg.SecondaryValue += float64(st.Count)

			tot.Quota += st.Quota
			bAgg.Quota += st.Quota
			cAgg.Quota += st.Quota
			tot.PricingQuota += st.PricingQuota
			bAgg.PricingQuota += st.PricingQuota
			cAgg.PricingQuota += st.PricingQuota
			tot.ActualCostQuota += st.ActualCostQuota
			bAgg.ActualCostQuota += st.ActualCostQuota
			cAgg.ActualCostQuota += st.ActualCostQuota

			logTotalQuota += st.Quota
			logPricingQuota += st.PricingQuota
			logActualCostQuota += st.ActualCostQuota
			serverToolCallsForLog += st.Count
		}

		summary.TotalQuota += logTotalQuota
		summaryPricingQuota += logPricingQuota
		summaryActualCostQuota += logActualCostQuota
		if p.IsSystemCost {
			summaryInternalActualCostQuota += logActualCostQuota
		} else {
			summaryBusinessActualCostQuota += logActualCostQuota
		}
		fullLogPricing := int64(max(0, p.Log.Quota))
		if !hasAPIFilter || fullLogPricing == 0 || logPricingQuota == fullLogPricing {
			summaryBaseCostQuota += p.BaseQuota
			summaryPaidUsedQuota += int64(max(0, p.Log.PaidQuotaUsed))
			summaryGiftUsedQuota += int64(max(0, p.Log.GiftQuotaUsed))
		} else if logPricingQuota > 0 {
			ratio := float64(logPricingQuota) / float64(fullLogPricing)
			summaryBaseCostQuota += int64(common.QuotaRound(float64(p.BaseQuota) * ratio))
			summaryPaidUsedQuota += int64(common.QuotaRound(float64(max(0, p.Log.PaidQuotaUsed)) * ratio))
			summaryGiftUsedQuota += int64(common.QuotaRound(float64(max(0, p.Log.GiftQuotaUsed)) * ratio))
		}
		addUserBucketQuota(p.UserKey, bucket, logTotalQuota)

		if onlyServerTools {
			summary.TotalCalls += serverToolCallsForLog
		} else if includeParent {
			summary.TotalCalls++
		} else if serverToolCallsForLog > 0 {
			summary.TotalCalls++
		}
	}

	summary.TotalCostCNY = toCNY(float64(summary.TotalQuota))
	summary.TotalCostCNYExact = toCNYExact(float64(summary.TotalQuota))
	summary.PricingTotalCNY = toCNY(float64(summaryPricingQuota))
	summary.PricingTotalCNYExact = toCNYExact(float64(summaryPricingQuota))
	summary.ActualCostTotalCNY = toCNY(float64(summaryActualCostQuota))
	summary.ActualCostTotalCNYExact = toCNYExact(float64(summaryActualCostQuota))
	summary.BaseCostTotalCNY = toCNY(float64(summaryBaseCostQuota))
	summary.PaidUsedCNY = toCNY(float64(summaryPaidUsedQuota))
	summary.GiftUsedCNY = toCNY(float64(summaryGiftUsedQuota))
	summary.BusinessActualCostCNY = toCNY(float64(summaryBusinessActualCostQuota))
	summary.InternalActualCostCNY = toCNY(float64(summaryInternalActualCostQuota))
	summary.TotalTokens = summary.InputCacheHitTokens + summary.InputCacheMissTokens + summary.OutputTokens
	if summary.TotalCalls+summary.FailedCalls > 0 {
		sr := float64(summary.TotalCalls) / float64(summary.TotalCalls+summary.FailedCalls)
		summary.SuccessRate = &sr
	}
	if summary.InputCacheHitTokens+summary.InputCacheMissTokens > 0 {
		chr := float64(summary.InputCacheHitTokens) / float64(summary.InputCacheHitTokens+summary.InputCacheMissTokens)
		summary.CacheHitRate = &chr
	}

	// Build api_details sorted consistently.
	apiDetails := make([]usageApiDetailItem, 0, len(apiTotals))
	for apiID, tot := range apiTotals {
		schema := schemas[apiID]
		series := make([]usageApiTimeSeriesPoint, 0, len(buckets))
		for _, b := range buckets {
			bAgg := apiBuckets[apiID][b]
			if bAgg == nil {
				series = append(series, usageApiTimeSeriesPoint{Bucket: b})
				continue
			}
			secVal := bAgg.SecondaryValue
			totTok := bAgg.InputCacheHit + bAgg.InputCacheMiss + bAgg.Output
			if schema.BillingUnitType == "token" {
				secVal = float64(totTok)
			}
			series = append(series, usageApiTimeSeriesPoint{
				Bucket:               b,
				Calls:                bAgg.Calls,
				FailedCalls:          bAgg.FailedCalls,
				CostCNY:              toCNYExact(float64(bAgg.Quota)),
				SecondaryValue:       secVal,
				TotalTokens:          totTok,
				InputCacheHitTokens:  bAgg.InputCacheHit,
				InputCacheMissTokens: bAgg.InputCacheMiss,
				CacheWriteTokens:     bAgg.CacheWrite,
				OutputTokens:         bAgg.Output,
				ReasoningTokens:      bAgg.Reasoning,
			})
		}

		totalTok := tot.InputCacheHit + tot.InputCacheMiss + tot.Output
		secTotal := tot.SecondaryValue
		if schema.BillingUnitType == "token" {
			secTotal = float64(totalTok)
		}
		var chr *float64
		if schema.BillingUnitType == "token" && tot.InputCacheHit+tot.InputCacheMiss > 0 {
			rate := float64(tot.InputCacheHit) / float64(tot.InputCacheHit+tot.InputCacheMiss)
			chr = &rate
		}
		apiDetails = append(apiDetails, usageApiDetailItem{
			ApiID:                schema.ApiID,
			DisplayName:          schema.DisplayName,
			Category:             schema.Category,
			BillingUnitType:      schema.BillingUnitType,
			SecondaryMetricLabel: schema.SecondaryMetricLabel,
			SecondaryMetricUnit:  schema.SecondaryMetricUnit,
			TotalCalls:           tot.Calls,
			FailedCalls:          tot.FailedCalls,
			TotalCostCNY:         toCNY(float64(tot.Quota)),
			TotalCostCNYExact:    toCNYExact(float64(tot.Quota)),
			SecondaryTotal:       secTotal,
			TotalTokens:          totalTok,
			InputCacheHitTokens:  tot.InputCacheHit,
			InputCacheMissTokens: tot.InputCacheMiss,
			CacheWriteTokens:     tot.CacheWrite,
			OutputTokens:         tot.Output,
			ReasoningTokens:      tot.Reasoning,
			CacheHitRate:         chr,
			TimeSeries:           series,
		})
	}
	slices.SortFunc(apiDetails, func(a, b usageApiDetailItem) int {
		aActive := a.TotalCalls > 0 || a.FailedCalls > 0
		bActive := b.TotalCalls > 0 || b.FailedCalls > 0
		if aActive != bActive {
			if aActive {
				return -1
			}
			return 1
		}
		if a.TotalCostCNYExact != b.TotalCostCNYExact {
			if a.TotalCostCNYExact > b.TotalCostCNYExact {
				return -1
			}
			return 1
		}
		if a.TotalCalls != b.TotalCalls {
			if a.TotalCalls > b.TotalCalls {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ApiID, b.ApiID)
	})

	// Build cost_trend.by_api.
	byAPI := buildCostTrendByAPI(buckets, apiTotals, apiBuckets, schemas, bucketTotalQuotas)

	// Build cost_trend.by_user (Top 8 + optional others).
	byUser := buildCostTrendByUser(buckets, userQuotaTotals, userBucketQuotas, bucketTotalQuotas, userIdentities)

	// Build filter_options.apis (all discovered APIs, unaffected by api_ids filter).
	apiFilterOpts := make([]usageApiFilterOption, 0, len(schemas))
	for apiID, schema := range schemas {
		apiFilterOpts = append(apiFilterOpts, usageApiFilterOption{
			ApiID:           schema.ApiID,
			DisplayName:     schema.DisplayName,
			Category:        schema.Category,
			BillingUnitType: schema.BillingUnitType,
			TotalCalls:      filterAPICallCounts[apiID],
		})
	}
	slices.SortFunc(apiFilterOpts, func(a, b usageApiFilterOption) int {
		if a.TotalCalls != b.TotalCalls {
			if a.TotalCalls > b.TotalCalls {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ApiID, b.ApiID)
	})

	// Build filter_options.users.
	userFilterOpts := buildUserFilterOptions(allUsers, deletedWithLogs, hardDeletedUsers, params.IncludeSystem)

	resp := usageStatsResponse{
		Meta: usageMeta{
			Timezone:      "Asia/Shanghai",
			TimezoneLabel: "东八区 Asia/Shanghai (UTC+8)",
			Range:         params.Range,
			StartDate:     params.StartDate.Format("2006-01-02"),
			EndDate:       params.EndDate.Format("2006-01-02"),
			Granularity:   params.Granularity,
			IncludeSystem: params.IncludeSystem,
			CostMode:      params.CostMode,
			Currency:      "CNY",
		},
		Summary: summary,
		CostTrend: usageCostTrend{
			Buckets: buckets,
			ByAPI:   byAPI,
			ByUser:  byUser,
		},
		ApiDetails: apiDetails,
		FilterOptions: usageFilterOptions{
			APIs:  apiFilterOpts,
			Users: userFilterOpts,
		},
	}
	return resp, csvGroups, schemas, userIdentities, nil
}

func buildCostTrendByAPI(
	buckets []string,
	apiTotals map[string]*usageBucketAgg,
	apiBuckets map[string]map[string]*usageBucketAgg,
	schemas map[string]usageAPISchema,
	bucketTotalQuotas map[string]int64,
) usageCostTrendGroup {
	series := make([]usageCostSeriesItem, 0, len(apiTotals))
	for apiID, tot := range apiTotals {
		if tot.Quota <= 0 && tot.Calls == 0 {
			continue
		}
		schema := schemas[apiID]
		series = append(series, usageCostSeriesItem{
			Key:               apiID,
			Label:             schema.DisplayName,
			TotalCostCNY:      toCNY(float64(tot.Quota)),
			TotalCostCNYExact: toCNYExact(float64(tot.Quota)),
		})
	}
	slices.SortFunc(series, func(a, b usageCostSeriesItem) int {
		if a.TotalCostCNYExact != b.TotalCostCNYExact {
			if a.TotalCostCNYExact > b.TotalCostCNYExact {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Key, b.Key)
	})

	points := make([]usageCostTrendPoint, 0, len(buckets))
	for _, b := range buckets {
		breakdown := make(map[string]float64, len(series))
		for _, s := range series {
			if bAgg := apiBuckets[s.Key][b]; bAgg != nil && bAgg.Quota > 0 {
				breakdown[s.Key] = toCNYExact(float64(bAgg.Quota))
			}
		}
		totalQ := bucketTotalQuotas[b]
		points = append(points, usageCostTrendPoint{
			Bucket:            b,
			TotalCostCNY:      toCNY(float64(totalQ)),
			TotalCostCNYExact: toCNYExact(float64(totalQ)),
			Breakdown:         breakdown,
		})
	}
	return usageCostTrendGroup{
		Series: series,
		Points: points,
	}
}

func buildCostTrendByUser(
	buckets []string,
	userQuotaTotals map[string]int64,
	userBucketQuotas map[string]map[string]int64,
	bucketTotalQuotas map[string]int64,
	userIdentities map[string]usageUserIdentity,
) usageCostTrendGroup {
	type userQuotaPair struct {
		Key   string
		Quota int64
	}
	pairs := make([]userQuotaPair, 0, len(userQuotaTotals))
	for k, q := range userQuotaTotals {
		if q > 0 {
			pairs = append(pairs, userQuotaPair{Key: k, Quota: q})
		}
	}
	slices.SortFunc(pairs, func(a, b userQuotaPair) int {
		if a.Quota != b.Quota {
			if a.Quota > b.Quota {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Key, b.Key)
	})

	const maxTopUsers = 8
	topCount := min(len(pairs), maxTopUsers)
	series := make([]usageCostSeriesItem, 0, topCount+1)
	topKeys := make(map[string]struct{}, topCount)

	for i := range topCount {
		p := pairs[i]
		topKeys[p.Key] = struct{}{}
		ident := userIdentities[p.Key]
		label := ident.Username
		if label == "" {
			label = p.Key
		}
		if ident.Status == "已删除" {
			label += "（已删除）"
		}
		var uidPtr *int
		if p.Key != usageSystemUserKey {
			if uid, err := strconv.Atoi(p.Key); err == nil {
				uidPtr = &uid
			}
		}
		series = append(series, usageCostSeriesItem{
			Key:               p.Key,
			Label:             label,
			UserId:            uidPtr,
			TotalCostCNY:      toCNY(float64(p.Quota)),
			TotalCostCNYExact: toCNYExact(float64(p.Quota)),
		})
	}

	var othersQuota int64
	if len(pairs) > maxTopUsers {
		for _, p := range pairs[maxTopUsers:] {
			othersQuota += p.Quota
		}
		series = append(series, usageCostSeriesItem{
			Key:               usageOthersSeriesKey,
			Label:             "其他（Others）",
			IsOthers:          true,
			TotalCostCNY:      toCNY(float64(othersQuota)),
			TotalCostCNYExact: toCNYExact(float64(othersQuota)),
		})
	}

	points := make([]usageCostTrendPoint, 0, len(buckets))
	for _, b := range buckets {
		breakdown := make(map[string]float64, len(series))
		for k := range topKeys {
			if q := userBucketQuotas[k][b]; q > 0 {
				breakdown[k] = toCNYExact(float64(q))
			}
		}
		if len(pairs) > maxTopUsers {
			var bOthersQuota int64
			for _, p := range pairs[maxTopUsers:] {
				bOthersQuota += userBucketQuotas[p.Key][b]
			}
			if bOthersQuota > 0 {
				breakdown[usageOthersSeriesKey] = toCNYExact(float64(bOthersQuota))
			}
		}
		totalQ := bucketTotalQuotas[b]
		points = append(points, usageCostTrendPoint{
			Bucket:            b,
			TotalCostCNY:      toCNY(float64(totalQ)),
			TotalCostCNYExact: toCNYExact(float64(totalQ)),
			Breakdown:         breakdown,
		})
	}

	return usageCostTrendGroup{
		Series: series,
		Points: points,
	}
}

func buildUserFilterOptions(
	allUsers []usageDBUser,
	deletedWithLogs map[int]bool,
	hardDeletedUsers map[int]string,
	includeSystem bool,
) []usageUserFilterOption {
	opts := make([]usageUserFilterOption, 0, len(allUsers)+len(hardDeletedUsers)+1)
	if includeSystem {
		opts = append(opts, usageUserFilterOption{
			Id:       0,
			Key:      usageSystemUserKey,
			Username: "系统调用",
			IsSystem: true,
			Label:    "系统调用（测试 / AutoTitle / 未归属）",
		})
	}

	for _, u := range allUsers {
		isAdmin := u.Role >= common.RoleAdminUser
		if !includeSystem && isAdmin {
			continue
		}
		isDeleted := u.DeletedAt.Valid
		if isDeleted && !deletedWithLogs[u.Id] {
			continue
		}
		isDisabled := u.Status != common.UserStatusEnabled
		label := u.Username
		if isDeleted {
			label += "（已删除）"
		}
		opts = append(opts, usageUserFilterOption{
			Id:         u.Id,
			Key:        strconv.Itoa(u.Id),
			Username:   u.Username,
			Phone:      derefString(u.Phone),
			AuthingId:  derefString(u.AuthingId),
			Role:       u.Role,
			Status:     u.Status,
			IsDeleted:  isDeleted,
			IsDisabled: isDisabled,
			Label:      label,
		})
	}

	if len(hardDeletedUsers) > 0 {
		ids := make([]int, 0, len(hardDeletedUsers))
		for id := range hardDeletedUsers {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		for _, id := range ids {
			name := hardDeletedUsers[id]
			if name == "" {
				name = fmt.Sprintf("user-%d", id)
			}
			opts = append(opts, usageUserFilterOption{
				Id:        id,
				Key:       strconv.Itoa(id),
				Username:  name,
				IsDeleted: true,
				Label:     name + "（已删除）",
			})
		}
	}

	return opts
}

func sanitizeCSVCell(s string) string {
	if s == "" {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + s
	}
	return s
}

// GetLiteUsageStats 返回 Lite Admin API 用量统计（仅管理员）。
func GetLiteUsageStats(c *gin.Context) {
	resp, _, _, _, err := computeUsageStats(c, time.Now())
	if err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": resp})
}

// ExportLiteUsageStats 导出 Lite Admin API 用量统计 CSV（仅管理员）。
func ExportLiteUsageStats(c *gin.Context) {
	now := time.Now()
	resp, csvGroups, schemas, userIdentities, err := computeUsageStats(c, now)
	if err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}

	keys := make([]usageCSVGroupKey, 0, len(csvGroups))
	for k := range csvGroups {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b usageCSVGroupKey) int {
		if a.Bucket != b.Bucket {
			return strings.Compare(a.Bucket, b.Bucket)
		}
		if a.ApiID != b.ApiID {
			return strings.Compare(a.ApiID, b.ApiID)
		}
		return strings.Compare(a.UserKey, b.UserKey)
	})

	var buf bytes.Buffer
	// UTF-8 BOM for Excel compatibility.
	buf.Write([]byte{0xEF, 0xBB, 0xBF})

	writer := csv.NewWriter(&buf)
	header := []string{
		"日期/时段",
		"调用类型",
		"分类",
		"用户ID",
		"用户名",
		"用户状态",
		"成功次数",
		"失败次数",
		"命中缓存输入Tokens",
		"未命中缓存输入Tokens",
		"缓存写入Tokens",
		"输出Tokens",
		"思考Tokens(含于输出)",
		"总Tokens",
		"副计量数值",
		"副计量单位",
		"消费金额(CNY)",
		"计费口径",
		"上游实际成本(CNY)",
	}
	if err := writer.Write(header); err != nil {
		common.ApiError(c, err)
		return
	}

	costModeLabel := "平台售价"
	if resp.Meta.CostMode == usageCostModeCost {
		costModeLabel = "上游成本"
	}

	for _, k := range keys {
		agg := csvGroups[k]
		schema := schemas[k.ApiID]
		ident, ok := userIdentities[k.UserKey]
		if !ok {
			ident = usageUserIdentity{
				UserID:   k.UserKey,
				Username: k.UserKey,
				Status:   "正常",
			}
		}

		totalTokens := agg.InputCacheHit + agg.InputCacheMiss + agg.Output
		secValStr := ""
		secUnitStr := ""
		if schema.BillingUnitType != "token" {
			secValStr = strconv.FormatFloat(math.Round(agg.SecondaryValue*1e6)/1e6, 'f', -1, 64)
			secUnitStr = schema.SecondaryMetricUnit
		}

		row := []string{
			sanitizeCSVCell(k.Bucket),
			sanitizeCSVCell(k.ApiID),
			sanitizeCSVCell(schema.Category),
			sanitizeCSVCell(ident.UserID),
			sanitizeCSVCell(ident.Username),
			sanitizeCSVCell(ident.Status),
			strconv.FormatInt(agg.Calls, 10),
			strconv.FormatInt(agg.FailedCalls, 10),
			strconv.FormatInt(agg.InputCacheHit, 10),
			strconv.FormatInt(agg.InputCacheMiss, 10),
			strconv.FormatInt(agg.CacheWrite, 10),
			strconv.FormatInt(agg.Output, 10),
			strconv.FormatInt(agg.Reasoning, 10),
			strconv.FormatInt(totalTokens, 10),
			secValStr,
			sanitizeCSVCell(secUnitStr),
			fmt.Sprintf("%.6f", toCNYExact(float64(agg.PricingQuota))),
			sanitizeCSVCell(costModeLabel),
			fmt.Sprintf("%.6f", toCNYExact(float64(agg.ActualCostQuota))),
		}
		if err := writer.Write(row); err != nil {
			common.ApiError(c, err)
			return
		}
	}
	writer.Flush()
	if err := writer.Error(); err != nil {
		common.ApiError(c, err)
		return
	}

	filename := fmt.Sprintf("api-usage-%s.csv", now.In(shanghaiLocation).Format("20060102-150405"))
	c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	c.Data(http.StatusOK, "text/csv; charset=utf-8", buf.Bytes())
}
