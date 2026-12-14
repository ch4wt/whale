package controller

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/shopspring/decimal"
)

// perYuanQuota 返回「1 元人民币对应多少额度」。
// 系统底层额度已统一锚定人民币：¥1.00 = common.QuotaPerUnit (500,000)。
func perYuanQuota() float64 {
	return common.QuotaPerUnit
}

func toCNY(quota float64) float64 {
	per := perYuanQuota()
	if per <= 0 {
		return 0
	}
	return math.Round(quota/per*100) / 100
}

func toCNYExact(quota float64) float64 {
	per := perYuanQuota()
	if per <= 0 {
		return 0
	}
	return math.Round(quota/per*1e6) / 1e6
}

func cnyToWalletQuota(amountCNY float64) (int, error) {
	if math.IsNaN(amountCNY) || math.IsInf(amountCNY, 0) {
		return 0, fmt.Errorf("invalid CNY amount")
	}
	sign := 1
	absVal := amountCNY
	if absVal < 0 {
		sign = -1
		absVal = -absVal
	}
	if absVal == 0 {
		return 0, nil
	}
	q, err := common.WalletQuotaFromDecimalStrict(
		decimal.NewFromFloat(absVal).Mul(decimal.NewFromFloat(perYuanQuota())),
	)
	if err != nil {
		return 0, err
	}
	return sign * q, nil
}

// GetUpstreamBalance 用启用中的渠道 Key 查询上游账户余额（仅管理员）
func GetUpstreamBalance(c *gin.Context) {
	channel, err := model.GetEnabledChannelForBalance()
	if err != nil {
		common.ApiError(c, err)
		return
	}

	baseURL := "https://api.deepseek.com"
	if channel.BaseURL != nil && *channel.BaseURL != "" {
		baseURL = strings.TrimRight(*channel.BaseURL, "/")
	}

	// 忽略进程代理：本机常设 http_proxy，会导致连不上官方接口
	transport := &http.Transport{Proxy: nil, ForceAttemptHTTP2: false}
	client := &http.Client{Timeout: 20 * time.Second, Transport: transport}
	req, err := http.NewRequest(http.MethodGet, baseURL+"/user/balance", nil)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+channel.Key)
	req.Header.Set("User-Agent", "new-api-funds/1.0")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"success": false, "message": "查询上游余额失败：" + err.Error()})
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if resp.StatusCode != http.StatusOK {
		c.JSON(http.StatusOK, gin.H{"success": false, "message": "上游返回 " + resp.Status, "data": string(body)})
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", body)
}

// GetFundsOverview 账号资金总览，金额一律用人民币（仅管理员）。
// 支持服务端数据库层过滤（keyword）、排序（sort_by / sort_order）与分页（p / page_size）。
func GetFundsOverview(c *gin.Context) {
	keyword := strings.TrimSpace(c.Query("keyword"))
	sortBy := strings.ToLower(strings.TrimSpace(c.Query("sort_by")))
	sortOrder := strings.ToLower(strings.TrimSpace(c.Query("sort_order")))
	includeAdmins := c.Query("include_admins") == "true"

	page, _ := strconv.Atoi(c.Query("p"))
	pageSize, _ := strconv.Atoi(c.Query("page_size"))
	paginate := page > 0 || pageSize > 0
	if paginate {
		if page < 1 {
			page = 1
		}
		if pageSize <= 0 {
			pageSize = 20
		}
		if pageSize > 200 {
			pageSize = 200
		}
	}

	dir := "DESC"
	if sortOrder == "asc" {
		dir = "ASC"
	} else {
		sortOrder = "desc"
	}

	topupSubquery := fmt.Sprintf(
		"LEFT JOIN (SELECT user_id, COALESCE(SUM(money), 0) AS topped_up FROM top_ups WHERE status = '%s' GROUP BY user_id) t ON t.user_id = users.id",
		common.TopUpStatusSuccess,
	)

	sameLogDB := model.LOG_DB != nil && model.LOG_DB == model.DB

	baseQuery := model.DB.Table("users").
		Joins(topupSubquery).
		Where("users.deleted_at IS NULL")

	if sameLogDB {
		apiCallSubquery := fmt.Sprintf(
			"LEFT JOIN (SELECT user_id, COUNT(*) AS api_call_count FROM logs WHERE type = %d AND token_name NOT IN ('Model test', 'AutoTitle') AND COALESCE(other, '') NOT LIKE '%%\"is_system_cost\":true%%' AND COALESCE(other, '') NOT LIKE '%%\"is_system_cost\": true%%' GROUP BY user_id) lc ON lc.user_id = users.id",
			model.LogTypeConsume,
		)
		baseQuery = baseQuery.Joins(apiCallSubquery)
	}

	if !includeAdmins {
		baseQuery = baseQuery.Where("users.role < ?", common.RoleAdminUser)
	}

	if keyword != "" {
		likePattern := "%" + strings.ToLower(keyword) + "%"
		if idVal, err := strconv.Atoi(keyword); err == nil && idVal > 0 {
			baseQuery = baseQuery.Where(
				"(users.id = ? OR LOWER(users.username) LIKE ? OR LOWER(COALESCE(users.phone, '')) LIKE ? OR LOWER(COALESCE(users.authing_id, '')) LIKE ? OR LOWER(COALESCE(users.wechat_unionid, '')) LIKE ?)",
				idVal, likePattern, likePattern, likePattern, likePattern,
			)
		} else {
			baseQuery = baseQuery.Where(
				"(LOWER(users.username) LIKE ? OR LOWER(COALESCE(users.phone, '')) LIKE ? OR LOWER(COALESCE(users.authing_id, '')) LIKE ? OR LOWER(COALESCE(users.wechat_unionid, '')) LIKE ?)",
				likePattern, likePattern, likePattern, likePattern,
			)
		}
	}

	var total int64
	if err := baseQuery.Count(&total).Error; err != nil {
		common.ApiError(c, err)
		return
	}

	giftExpr := fmt.Sprintf(
		"CASE WHEN ((users.quota + users.used_quota) * 1.0 / %.1f - COALESCE(t.topped_up, 0)) > 0 THEN ((users.quota + users.used_quota) * 1.0 / %.1f - COALESCE(t.topped_up, 0)) ELSE 0 END",
		perYuanQuota(), perYuanQuota(),
	)

	var orderClause string
	switch sortBy {
	case "balance":
		orderClause = fmt.Sprintf("users.quota %s, users.id DESC", dir)
	case "used":
		orderClause = fmt.Sprintf("users.used_quota %s, users.id DESC", dir)
	case "topped_up":
		orderClause = fmt.Sprintf("COALESCE(t.topped_up, 0) %s, users.id DESC", dir)
	case "gift":
		orderClause = fmt.Sprintf("%s %s, users.id DESC", giftExpr, dir)
	case "api_calls":
		if sameLogDB {
			orderClause = fmt.Sprintf("COALESCE(lc.api_call_count, 0) %s, users.id DESC", dir)
		} else {
			orderClause = "users.id DESC"
		}
	case "created_at":
		orderClause = fmt.Sprintf("users.created_at %s, users.id DESC", dir)
	case "id":
		orderClause = fmt.Sprintf("users.id %s", dir)
	default:
		sortBy = ""
		sortOrder = ""
		orderClause = "users.id DESC"
	}

	type userRow struct {
		Id            int     `gorm:"column:id"`
		Username      string  `gorm:"column:username"`
		Role          int     `gorm:"column:role"`
		Status        int     `gorm:"column:status"`
		RequestCount  int     `gorm:"column:request_count"`
		CreatedAt     int64   `gorm:"column:created_at"`
		Phone         *string `gorm:"column:phone"`
		AuthingId     *string `gorm:"column:authing_id"`
		WeChatUnionId *string `gorm:"column:wechat_unionid"`
		Quota         int     `gorm:"column:quota"`
		UsedQuota     int     `gorm:"column:used_quota"`
		ToppedUp      float64 `gorm:"column:topped_up"`
		ApiCallCount  int64   `gorm:"column:api_call_count"`
	}

	selectCols := "users.id, users.username, users.role, users.status, users.phone, users.authing_id, users.wechat_unionid, users.used_quota, users.quota, users.request_count, users.created_at, COALESCE(t.topped_up, 0) AS topped_up"
	if sameLogDB {
		selectCols += ", COALESCE(lc.api_call_count, 0) AS api_call_count"
	}

	sortInGo := !sameLogDB && sortBy == "api_calls"
	dataQuery := baseQuery.
		Select(selectCols).
		Order(orderClause)
	if paginate && !sortInGo {
		dataQuery = dataQuery.Offset((page - 1) * pageSize).Limit(pageSize)
	}

	var users []userRow
	if err := dataQuery.Find(&users).Error; err != nil {
		common.ApiError(c, err)
		return
	}

	if !sameLogDB && model.LOG_DB != nil && len(users) > 0 {
		userIDs := make([]int, len(users))
		for i, u := range users {
			userIDs[i] = u.Id
		}
		callCounts := make(map[int]int64, len(users))
		const chunkSize = 500
		for start := 0; start < len(userIDs); start += chunkSize {
			end := min(start+chunkSize, len(userIDs))
			var countRows []struct {
				UserId int   `gorm:"column:user_id"`
				Cnt    int64 `gorm:"column:cnt"`
			}
			err := model.LOG_DB.Table("logs").
				Select("user_id, COUNT(*) AS cnt").
				Where("type = ? AND user_id IN ? AND token_name NOT IN ? AND COALESCE(other, '') NOT LIKE ? AND COALESCE(other, '') NOT LIKE ?",
					model.LogTypeConsume, userIDs[start:end], []string{"Model test", "AutoTitle"}, `%"is_system_cost":true%`, `%"is_system_cost": true%`).
				Group("user_id").
				Scan(&countRows).Error
			if err != nil {
				common.ApiError(c, err)
				return
			}
			for _, cr := range countRows {
				callCounts[cr.UserId] = cr.Cnt
			}
		}
		for i := range users {
			users[i].ApiCallCount = callCounts[users[i].Id]
		}
	}

	if sortInGo {
		slices.SortFunc(users, func(a, b userRow) int {
			if a.ApiCallCount != b.ApiCallCount {
				if sortOrder == "asc" {
					if a.ApiCallCount < b.ApiCallCount {
						return -1
					}
					return 1
				}
				if a.ApiCallCount > b.ApiCallCount {
					return -1
				}
				return 1
			}
			if a.Id > b.Id {
				return -1
			}
			if a.Id < b.Id {
				return 1
			}
			return 0
		})
		if paginate {
			offset := (page - 1) * pageSize
			if offset >= len(users) {
				users = nil
			} else {
				end := min(offset+pageSize, len(users))
				users = users[offset:end]
			}
		}
	}

	type outRow struct {
		Id            int     `json:"id"`
		Username      string  `json:"username"`
		Role          int     `json:"role"`
		Status        int     `json:"status"`
		Phone         string  `json:"phone"`
		AuthingId     string  `json:"authing_id"`
		WeChatUnionId string  `json:"wechat_unionid"`
		RequestCount  int     `json:"request_count"`
		ApiCallCount  int64   `json:"api_call_count"`
		CreatedAt     int64   `json:"created_at"`
		ToppedUp      float64 `json:"topped_up"`
		Gift          float64 `json:"gift"`
		Balance       float64 `json:"balance"`
		Used          float64 `json:"used"`
		Total         float64 `json:"total"`
	}

	out := make([]outRow, 0, len(users))
	for _, user := range users {
		toppedUp := math.Round(user.ToppedUp*100) / 100
		balanceExact := float64(user.Quota) / perYuanQuota()
		usedExact := float64(user.UsedQuota) / perYuanQuota()
		totalExact := balanceExact + usedExact
		balance := math.Round(balanceExact*100) / 100
		used := math.Round(usedExact*100) / 100
		totalCNY := math.Round(totalExact*100) / 100
		gift := math.Round(math.Max(0, totalExact-toppedUp)*100) / 100
		out = append(out, outRow{
			Id:            user.Id,
			Username:      user.Username,
			Role:          user.Role,
			Status:        user.Status,
			Phone:         derefString(user.Phone),
			AuthingId:     derefString(user.AuthingId),
			WeChatUnionId: derefString(user.WeChatUnionId),
			RequestCount:  user.RequestCount,
			ApiCallCount:  user.ApiCallCount,
			CreatedAt:     user.CreatedAt,
			ToppedUp:      toppedUp,
			Gift:          gift,
			Balance:       balance,
			Used:          used,
			Total:         totalCNY,
		})
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"users":         out,
		"total":         total,
		"page":          page,
		"page_size":     pageSize,
		"sort_by":       sortBy,
		"sort_order":    sortOrder,
		"base_currency": operation_setting.BaseCurrencyCNY,
	}})
}

// AdjustUserQuota 管理员直接用人民币设置用户余额
func AdjustUserQuota(c *gin.Context) {
	var req struct {
		UserId int     `json:"user_id"`
		Amount float64 `json:"amount"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.UserId == 0 || req.Amount < 0 {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	user, err := model.GetUserById(req.UserId, false)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	quota, err := cnyToWalletQuota(req.Amount)
	if err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	delta := quota - user.Quota
	if delta > 0 {
		if err := model.IncreaseUserQuota(req.UserId, delta, true); err != nil {
			common.ApiError(c, err)
			return
		}
	} else if delta < 0 {
		if err := model.DecreaseUserQuota(req.UserId, -delta, true); err != nil {
			common.ApiError(c, err)
			return
		}
	}
	model.RecordLog(req.UserId, model.LogTypeManage,
		common.NewMessage("Quota changed by admin: {{delta}}", map[string]any{
			"delta": logger.FormatQuota(delta),
		}))
	c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
}

// GetUsageDetail 某个用户最近若干天的用量明细，金额用人民币（仅管理员）
func GetUsageDetail(c *gin.Context) {
	username := c.Query("username")
	days := 30
	if v := c.Query("days"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 365 {
			days = n
		}
	}
	if username == "" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}

	var logs []model.Log
	start := time.Now().AddDate(0, 0, -days).Unix()
	err := model.LOG_DB.Where("username = ? AND type = ? AND created_at >= ? AND token_name NOT IN ?", username, model.LogTypeConsume, start, []string{"Model test", "AutoTitle"}).
		Order("created_at DESC").Limit(100).Find(&logs).Error
	if err != nil {
		common.ApiError(c, err)
		return
	}

	type item struct {
		CreatedAt        int64   `json:"created_at"`
		ModelName        string  `json:"model_name"`
		PromptTokens     int     `json:"prompt_tokens"`
		CompletionTokens int     `json:"completion_tokens"`
		Cost             float64 `json:"cost"`
	}
	out := make([]item, 0, len(logs))
	for _, log := range logs {
		out = append(out, item{
			CreatedAt:        log.CreatedAt,
			ModelName:        log.ModelName,
			PromptTokens:     log.PromptTokens,
			CompletionTokens: log.CompletionTokens,
			Cost:             toCNYExact(float64(log.Quota)),
		})
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": out}})
}

// GetPlatformOverview 平台总量 + 用户汇总，金额一律人民币（仅管理员）
func GetPlatformOverview(c *gin.Context) {
	var channels []model.Channel
	model.DB.Where("status = ?", 1).Find(&channels)

	upBalance := 0.0
	for i := range channels {
		upBalance += upstreamBalance(&channels[i])
	}
	// 累计口径：充值只在余额上涨时增加，消耗按余额下降累计
	stat, statErr := model.RecordPlatformBalance(upBalance)
	upToppedUp, upUsed := upBalance, 0.0
	if statErr == nil && stat != nil {
		upUsed = math.Round(stat.CumUsed*100) / 100
		upToppedUp = math.Round((upBalance+upUsed)*100) / 100
	}

	// 站内用户汇总
	type row struct {
		Quota     int `json:"quota"`
		UsedQuota int `json:"used_quota"`
		Role      int `json:"role"`
	}
	var rows []row
	model.DB.Table("users").Select("quota, used_quota, role").Where("deleted_at IS NULL").Find(&rows)

	type sumRow struct {
		UserId int     `json:"user_id"`
		Money  float64 `json:"money"`
	}
	var sums []sumRow
	model.DB.Table("top_ups").Select("user_id, SUM(money) as money").
		Where("status = ?", common.TopUpStatusSuccess).Group("user_id").Scan(&sums)
	paidTotal := 0.0
	for _, item := range sums {
		paidTotal += item.Money
	}

	userPaid := 0.0
	var allUsedQuota, userUsedQuota, userBalanceQuota int64
	for _, r := range rows {
		allUsedQuota += int64(r.UsedQuota)
		if r.Role >= common.RoleAdminUser {
			continue // 管理员额度不计入用户汇总
		}
		userUsedQuota += int64(r.UsedQuota)
		userBalanceQuota += int64(r.Quota)
	}
	userUsed := float64(userUsedQuota) / perYuanQuota()
	userBalance := float64(userBalanceQuota) / perYuanQuota()
	userTotal := float64(userBalanceQuota+userUsedQuota) / perYuanQuota()

	// 平台消耗 = 全部用户已消耗额度 ÷ 倍率（倍率是官方成本的加成）
	ratio := ratio_setting.GetGroupRatio("default")
	if ratio <= 0 {
		ratio = 1
	}
	upUsed = math.Round(toCNY(float64(allUsedQuota))/ratio*100) / 100
	upToppedUp = math.Round((upBalance+upUsed)*100) / 100

	// 用户实付：按用户分组累加（排除管理员需查 role）
	if paidTotal > 0 {
		var paidRows []struct {
			UserId int     `json:"user_id"`
			Money  float64 `json:"money"`
			Role   int     `json:"role"`
		}
		model.DB.Table("top_ups").
			Select("top_ups.user_id as user_id, SUM(top_ups.money) as money, users.role as role").
			Joins("JOIN users ON users.id = top_ups.user_id").
			Where("top_ups.status = ?", common.TopUpStatusSuccess).
			Group("top_ups.user_id, users.role").
			Scan(&paidRows)
		userPaid = 0
		for _, r := range paidRows {
			if r.Role < 100 {
				userPaid += r.Money
			}
		}
	}

	userGift := math.Round((userTotal-userPaid)*100) / 100
	gross := math.Round((userUsed-upUsed)*100) / 100
	net := math.Round((gross-userGift)*100) / 100

	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"key_count":            len(channels),
		"upstream_topped_up":   math.Round(upToppedUp*100) / 100,
		"upstream_snapshot_at": time.Now().Unix(),
		"upstream_balance":     math.Round(upBalance*100) / 100,
		"upstream_used":        upUsed,
		"user_paid":            math.Round(userPaid*100) / 100,
		"user_used":            math.Round(userUsed*100) / 100,
		"user_balance":         math.Round(userBalance*100) / 100,
		"user_gift":            userGift,
		"gross_profit":         gross,
		"net_profit":           net,
	}})
}

// GetPlatformSettings / UpdatePlatformSettings 新用户赠金与消费倍率
func GetPlatformSettings(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"new_user_gift":    math.Round(float64(common.QuotaForNewUser)/perYuanQuota()*100) / 100,
		"group_ratio":      ratio_setting.GetGroupRatio("default"),
		"log_chat_content": common.LogChatContentEnabled,
	}})
}

func UpdatePlatformSettings(c *gin.Context) {
	var req struct {
		NewUserGift    *float64 `json:"new_user_gift"`
		GroupRatio     *float64 `json:"group_ratio"`
		LogChatContent *bool    `json:"log_chat_content"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if req.NewUserGift != nil {
		if *req.NewUserGift < 0 {
			common.ApiErrorT(c, "Invalid parameters")
			return
		}
		quota, err := cnyToWalletQuota(*req.NewUserGift)
		if err != nil {
			common.ApiErrorT(c, "Invalid parameters")
			return
		}
		if err := model.UpdateOption("QuotaForNewUser", strconv.Itoa(quota)); err != nil {
			common.ApiError(c, err)
			return
		}
	}
	if req.GroupRatio != nil {
		if *req.GroupRatio <= 0 {
			common.ApiErrorT(c, "Invalid parameters")
			return
		}
		payload, _ := common.Marshal(map[string]float64{"default": *req.GroupRatio})
		if err := model.UpdateOption("GroupRatio", string(payload)); err != nil {
			common.ApiError(c, err)
			return
		}
	}
	if req.LogChatContent != nil {
		value := "false"
		if *req.LogChatContent {
			value = "true"
		}
		if err := model.UpdateOption("LogChatContentEnabled", value); err != nil {
			common.ApiError(c, err)
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
}

func maskKey(key string) string {
	if len(key) > 12 {
		return key[:8] + "…" + key[len(key)-4:]
	}
	if key == "" {
		return ""
	}
	return "…"
}

// upstreamBalance 查询某个渠道对应的上游余额
func upstreamBalance(channel *model.Channel) float64 {
	base := "https://api.deepseek.com"
	if channel.BaseURL != nil && *channel.BaseURL != "" {
		base = strings.TrimRight(*channel.BaseURL, "/")
	}
	transport := &http.Transport{Proxy: nil, ForceAttemptHTTP2: false}
	client := &http.Client{Timeout: 10 * time.Second, Transport: transport}
	req, err := http.NewRequest(http.MethodGet, base+"/user/balance", nil)
	if err != nil {
		return 0
	}
	req.Header.Set("Authorization", "Bearer "+channel.Key)
	req.Header.Set("User-Agent", "new-api-funds/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return 0
	}
	defer resp.Body.Close()
	var body struct {
		BalanceInfos []struct {
			Currency     string `json:"currency"`
			TotalBalance string `json:"total_balance"`
		} `json:"balance_infos"`
	}
	if common.DecodeJson(resp.Body, &body) != nil || len(body.BalanceInfos) == 0 {
		return 0
	}
	var usdFallback float64
	hasUSD := false
	for _, info := range body.BalanceInfos {
		v, err := strconv.ParseFloat(info.TotalBalance, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			continue
		}
		if strings.EqualFold(info.Currency, "CNY") {
			return v
		}
		if strings.EqualFold(info.Currency, "USD") && !hasUSD {
			usdFallback = v
			hasUSD = true
		}
	}
	if hasUSD {
		rate := operation_setting.USDExchangeRate
		if rate <= 0 {
			rate = operation_setting.DefaultUSDToCNYRate
		}
		return math.Round(usdFallback*rate*100) / 100
	}
	v, _ := strconv.ParseFloat(body.BalanceInfos[0].TotalBalance, 64)
	return v
}

// GetPlatformKeys 平台 Key 列表，带各自余额
func GetPlatformKeys(c *gin.Context) {
	var channels []model.Channel
	if err := model.DB.Order("id asc").Find(&channels).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	type item struct {
		Id        int     `json:"id"`
		Name      string  `json:"name"`
		BaseURL   string  `json:"base_url"`
		KeyMasked string  `json:"key_masked"`
		Status    int     `json:"status"`
		Balance   float64 `json:"balance"`
		Models    string  `json:"models"`
	}
	out := make([]item, 0, len(channels))
	for i := range channels {
		base := ""
		if channels[i].BaseURL != nil {
			base = *channels[i].BaseURL
		}
		out = append(out, item{
			Id:        channels[i].Id,
			Name:      channels[i].Name,
			BaseURL:   base,
			KeyMasked: maskKey(channels[i].Key),
			Status:    channels[i].Status,
			Balance:   upstreamBalance(&channels[i]),
			Models:    channels[i].Models,
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": out}})
}

// SavePlatformKey 新增或编辑平台 Key
func SavePlatformKey(c *gin.Context) {
	var req struct {
		Id      int    `json:"id"`
		Name    string `json:"name"`
		BaseURL string `json:"base_url"`
		Key     string `json:"key"`
		Status  int    `json:"status"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Name == "" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if req.Status == 0 {
		req.Status = 1
	}
	baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
	defaultDeepSeekModels := []string{
		"deepseek-chat",
		"deepseek-reasoner",
		"deepseek-flash",
		"deepseek-v4-flash",
		"deepseek-v4-pro",
		constant.DeepSeekSearchModel,
		constant.DeepSeekFetchModel,
		constant.DeepSeekASRModel,
		constant.DeepSeekTTSModel,
		constant.DeepSeekFilesOCRModel,
	}
	channel := model.Channel{
		Id:          req.Id,
		Name:        req.Name,
		Type:        constant.ChannelTypeDeepSeek,
		BaseURL:     &baseURL,
		Status:      req.Status,
		Models:      strings.Join(defaultDeepSeekModels, ","),
		Group:       "default",
		CreatedTime: common.GetTimestamp(),
	}
	if req.Key != "" {
		channel.Key = req.Key
	}
	if req.Id == 0 {
		if channel.Key == "" {
			common.ApiErrorT(c, "Key 不能为空")
			return
		}
		if err := model.BatchInsertChannels([]model.Channel{channel}); err != nil {
			common.ApiError(c, err)
			return
		}
	} else {
		updates := map[string]any{
			"name":     req.Name,
			"type":     constant.ChannelTypeDeepSeek,
			"base_url": baseURL,
			"status":   req.Status,
		}
		if req.Key != "" {
			updates["key"] = req.Key
		}
		if existing, err := model.GetChannelById(req.Id, false); err == nil && existing != nil {
			models := existing.GetModels()
			changed := false
			for _, m := range defaultDeepSeekModels {
				if !slices.Contains(models, m) {
					models = append(models, m)
					changed = true
				}
			}
			if changed {
				updates["models"] = strings.Join(models, ",")
			}
		}
		if err := model.DB.Model(&model.Channel{}).Where("id = ?", req.Id).Updates(updates).Error; err != nil {
			common.ApiError(c, err)
			return
		}
		if updated, err := model.GetChannelById(req.Id, false); err == nil && updated != nil {
			if err := updated.UpdateAbilities(nil); err != nil {
				common.ApiError(c, err)
				return
			}
		}
	}
	model.InitChannelCache()
	_ = model.EnsureConfiguredDeepSeekModelMetadata()
	c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
}

// DeletePlatformKey 删除平台 Key
func DeletePlatformKey(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id == 0 {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	channel := model.Channel{Id: id}
	if err := channel.Delete(); err != nil {
		common.ApiError(c, err)
		return
	}
	model.InitChannelCache()
	_ = model.EnsureConfiguredDeepSeekModelMetadata()
	c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
}

// GetChatLogs 最近的对话日志（仅在开启内容记录后才有内容）
func GetChatLogs(c *gin.Context) {
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	// 只看对话内容（JSON 数组），排除充值/赠金这类管理日志
	query := model.DB.Where("content LIKE '[%'")
	if uid, err := strconv.Atoi(c.Query("user_id")); err == nil && uid > 0 {
		query = query.Where("user_id = ?", uid)
	}
	var logs []model.Log
	if err := query.Order("id desc").Limit(limit).Find(&logs).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	type item struct {
		Id        int     `json:"id"`
		UserId    int     `json:"user_id"`
		Username  string  `json:"username"`
		ModelName string  `json:"model_name"`
		Quota     int     `json:"quota"`
		Cost      float64 `json:"cost"`
		Content   string  `json:"content"`
		CreatedAt int64   `json:"created_at"`
	}
	out := make([]item, 0, len(logs))
	for _, l := range logs {
		out = append(out, item{
			Id:        l.Id,
			UserId:    l.UserId,
			Username:  l.Username,
			ModelName: l.ModelName,
			Quota:     l.Quota,
			Cost:      toCNYExact(float64(l.Quota)),
			Content:   l.Content,
			CreatedAt: l.CreatedAt,
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": out, "count": len(out)}})
}

// AddUserQuota 给用户余额加/减指定金额（人民币），用于调整赠金
func AddUserQuota(c *gin.Context) {
	var req struct {
		UserId int     `json:"user_id"`
		Amount float64 `json:"amount"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.UserId <= 0 {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	delta, err := cnyToWalletQuota(req.Amount)
	if err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if delta == 0 {
		c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
		return
	}
	if delta > 0 {
		if err := model.IncreaseUserQuota(req.UserId, delta, true); err != nil {
			common.ApiError(c, err)
			return
		}
	} else if err := model.DecreaseUserQuota(req.UserId, -delta, true); err != nil {
		common.ApiError(c, err)
		return
	}
	_ = model.AddGiftRecord(req.UserId, delta, "管理员调整")
	model.RecordLog(req.UserId, model.LogTypeManage,
		common.NewMessage("Gift adjusted by admin: {{delta}}", map[string]any{
			"delta": logger.FormatQuota(delta),
		}))
	c.JSON(http.StatusOK, gin.H{"success": true, "message": ""})
}

// GetUserDetail 单个用户的后台详情：注册方式、账号信息、操作记录
func GetUserDetail(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id <= 0 {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	user, err := model.GetUserById(id, false)
	if err != nil {
		common.ApiError(c, err)
		return
	}

	registerType := "用户名密码"
	switch {
	case user.AuthingId != nil && *user.AuthingId != "":
		registerType = "Authing"
	case user.Phone != nil && *user.Phone != "":
		registerType = "手机号"
	case user.WeChatId != "":
		registerType = "微信"
	case user.GitHubId != "":
		registerType = "GitHub"
	case user.OidcId != "":
		registerType = "OIDC"
	case user.Email != "":
		registerType = "邮箱 + 密码"
	}

	type auditItem struct {
		Action    string `json:"action"`
		Content   string `json:"content"`
		Ip        string `json:"ip"`
		CreatedAt int64  `json:"created_at"`
	}
	var rows []model.AuditLog
	model.LOG_DB.Where("user_id = ?", id).Order("id desc").Limit(80).Find(&rows)
	audits := make([]auditItem, 0, len(rows))
	for _, row := range rows {
		audits = append(audits, auditItem{
			Action:    row.Action,
			Content:   row.Content,
			Ip:        row.Ip,
			CreatedAt: row.CreatedAt,
		})
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"id":             user.Id,
		"username":       user.Username,
		"display_name":   user.DisplayName,
		"email":          user.Email,
		"phone":          derefString(user.Phone),
		"authing_id":     derefString(user.AuthingId),
		"wechat_unionid": derefString(user.WeChatUnionId),
		"wechat_id":      user.WeChatId,
		"role":           user.Role,
		"status":         user.Status,
		"group":          user.Group,
		"register_type":  registerType,
		"created_at":     user.CreatedAt,
		"last_login_at":  user.LastLoginAt,
		"quota":          toCNY(float64(user.Quota)),
		"used":           toCNY(float64(user.UsedQuota)),
		"request_count":  user.RequestCount,
		"audits":         audits,
	}})
}

// GetPaymentInfo 充值收款配置（密钥只返回是否已配置）
func GetPaymentInfo(c *gin.Context) {
	mask := func(value string) string {
		if value == "" {
			return ""
		}
		if len(value) <= 6 {
			return "已配置"
		}
		return value[:4] + "…" + value[len(value)-2:]
	}
	epayHost := ""
	if u, err := url.Parse(operation_setting.PayAddress); err == nil && u.Host != "" {
		epayHost = u.Scheme + "://" + u.Host
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"epay": gin.H{
			"enabled":     operation_setting.PayAddress != "" && operation_setting.EpayId != "",
			"pay_address": epayHost,
			"merchant_id": mask(operation_setting.EpayId),
			"key_set":     operation_setting.EpayKey != "",
		},
		"stripe": gin.H{
			"enabled":            setting.StripeApiSecret != "",
			"secret_set":         setting.StripeApiSecret != "",
			"webhook_secret_set": setting.StripeWebhookSecret != "",
		},
		"price":       operation_setting.Price,
		"min_top_up":  operation_setting.MinTopUp,
		"usd_rate":    operation_setting.USDExchangeRate,
		"pay_methods": operation_setting.PayMethods,
	}})
}

// GetSelfGiftRecords 当前用户的赠金流水（含有效期）
func GetSelfGiftRecords(c *gin.Context) {
	userId := c.GetInt("id")
	var rows []model.GiftRecord
	_ = model.DB.AutoMigrate(&model.GiftRecord{})
	model.DB.Where("user_id = ?", userId).Order("id desc").Limit(100).Find(&rows)
	type item struct {
		Id        int     `json:"id"`
		Amount    float64 `json:"amount"`
		CreatedAt int64   `json:"created_at"`
		ExpiresAt int64   `json:"expires_at"`
		Status    string  `json:"status"`
		Note      string  `json:"note"`
	}
	out := make([]item, 0, len(rows))
	now := time.Now().Unix()
	for _, r := range rows {
		status := r.Status
		if r.ExpiresAt > 0 && r.ExpiresAt < now {
			status = "expired"
		}
		out = append(out, item{
			Id:        r.Id,
			Amount:    math.Round(toCNY(float64(r.Amount))*100) / 100,
			CreatedAt: r.CreatedAt,
			ExpiresAt: r.ExpiresAt,
			Status:    status,
			Note:      r.Note,
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": out}})
}

// GetToolUsageStats 汇总工具调用量，严格区分「服务端调用量（LLM 内触发）」与「非服务端调用量（独立 API）」。
func GetToolUsageStats(c *gin.Context) {
	type toolStat struct {
		Name       string  `json:"name"`
		ServerCnt  int64   `json:"server_count"`
		ServerCost float64 `json:"server_cost_cny"`
		DirectCnt  int64   `json:"direct_count"`
		DirectCost float64 `json:"direct_cost_cny"`
	}

	statsMap := map[string]*toolStat{
		"deepseek_search": {Name: "deepseek_search"},
		"deepseek_fetch":  {Name: "deepseek_fetch"},
	}
	ensureTool := func(name string) *toolStat {
		if st, ok := statsMap[name]; ok {
			return st
		}
		st := &toolStat{Name: name}
		statsMap[name] = st
		return st
	}

	// 1. 服务端工具调用：解析消耗日志 other.tool_surcharges
	var serverLogs []struct {
		Other string `gorm:"column:other"`
	}
	model.LOG_DB.Table("logs").
		Select("other").
		Where("type = ? AND token_name NOT IN ? AND other LIKE ?", model.LogTypeConsume, []string{"Model test", "AutoTitle"}, "%tool_surcharges%").
		Find(&serverLogs)

	type surchargePayload struct {
		GroupRatio     float64 `json:"group_ratio"`
		ToolSurcharges []struct {
			Name   string  `json:"name"`
			Count  int     `json:"count"`
			Price  float64 `json:"price"`
			Source string  `json:"source"`
		} `json:"tool_surcharges"`
	}
	for _, row := range serverLogs {
		var payload surchargePayload
		if err := common.UnmarshalJsonStr(row.Other, &payload); err != nil {
			continue
		}
		groupRatio := payload.GroupRatio
		if groupRatio <= 0 {
			groupRatio = 1
		}
		for _, item := range payload.ToolSurcharges {
			if item.Name == "" || item.Count <= 0 {
				continue
			}
			st := ensureTool(item.Name)
			costCNY := (item.Price * float64(item.Count) / 1000.0) * groupRatio
			if item.Source == "direct" {
				st.DirectCnt += int64(item.Count)
				st.DirectCost += costCNY
			} else {
				st.ServerCnt += int64(item.Count)
				st.ServerCost += costCNY
			}
		}
	}

	// 2. 非服务端（独立 API）工具调用：deepseek-search / deepseek-fetch
	var directLogs []struct {
		ModelName string `gorm:"column:model_name"`
		Quota     int    `gorm:"column:quota"`
		Other     string `gorm:"column:other"`
	}
	model.LOG_DB.Table("logs").
		Select("model_name, quota, other").
		Where("type = ? AND token_name NOT IN ? AND model_name IN ?", model.LogTypeConsume, []string{"Model test", "AutoTitle"}, []string{
			constant.DeepSeekSearchModel,
			constant.DeepSeekFetchModel,
		}).
		Find(&directLogs)

	for _, row := range directLogs {
		if row.Quota <= 0 && !strings.Contains(row.Other, `"billing_quantity"`) {
			continue
		}
		toolName := "deepseek_search"
		if row.ModelName == constant.DeepSeekFetchModel {
			toolName = "deepseek_fetch"
		}
		st := ensureTool(toolName)
		qty := int64(1)
		var extra struct {
			BillingQuantity *float64 `json:"billing_quantity"`
		}
		if err := common.UnmarshalJsonStr(row.Other, &extra); err == nil && extra.BillingQuantity != nil && *extra.BillingQuantity > 0 {
			qty = int64(math.Round(*extra.BillingQuantity))
		}
		st.DirectCnt += qty
		st.DirectCost += float64(row.Quota) / perYuanQuota()
	}

	keys := make([]string, 0, len(statsMap))
	for k := range statsMap {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	items := make([]toolStat, 0, len(keys))
	var totalServerCnt, totalDirectCnt int64
	var totalServerCost, totalDirectCost float64
	for _, k := range keys {
		st := statsMap[k]
		st.ServerCost = math.Round(st.ServerCost*1e4) / 1e4
		st.DirectCost = math.Round(st.DirectCost*1e4) / 1e4
		totalServerCnt += st.ServerCnt
		totalServerCost += st.ServerCost
		totalDirectCnt += st.DirectCnt
		totalDirectCost += st.DirectCost
		items = append(items, *st)
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{
		"items":                 items,
		"total_server_count":    totalServerCnt,
		"total_server_cost_cny": math.Round(totalServerCost*1e4) / 1e4,
		"total_direct_count":    totalDirectCnt,
		"total_direct_cost_cny": math.Round(totalDirectCost*1e4) / 1e4,
	}})
}
