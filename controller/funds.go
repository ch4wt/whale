package controller

import (
	"context"
	"encoding/json"
	"errors"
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
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/shopspring/decimal"
	"gorm.io/gorm"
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

	resp, err := doUpstreamBalanceRequest(channel, 20*time.Second)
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
	// Lazy-reclaim expired gift batches before querying so balances and sorting stay fresh.
	_, _, _ = model.ReclaimAllExpiredGiftBatches(200)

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

	var orderClause string
	switch sortBy {
	case "balance":
		orderClause = fmt.Sprintf("users.quota %s, users.id DESC", dir)
	case "paid_balance":
		orderClause = fmt.Sprintf("users.paid_quota %s, users.id DESC", dir)
	case "used":
		orderClause = fmt.Sprintf("users.used_quota %s, users.id DESC", dir)
	case "topped_up":
		orderClause = fmt.Sprintf("COALESCE(t.topped_up, 0) %s, users.id DESC", dir)
	case "gift", "gift_balance":
		orderClause = fmt.Sprintf("users.gift_quota %s, users.id DESC", dir)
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
		PaidQuota     int     `gorm:"column:paid_quota"`
		GiftQuota     int     `gorm:"column:gift_quota"`
		UsedQuota     int     `gorm:"column:used_quota"`
		ToppedUp      float64 `gorm:"column:topped_up"`
		ApiCallCount  int64   `gorm:"column:api_call_count"`
	}

	selectCols := "users.id, users.username, users.role, users.status, users.phone, users.authing_id, users.wechat_unionid, users.used_quota, users.quota, users.paid_quota, users.gift_quota, users.request_count, users.created_at, COALESCE(t.topped_up, 0) AS topped_up"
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

	// Ensure every returned user has expired gift batches reclaimed and fetch supplemental totals.
	giftGrantedByUser := make(map[int]int64, len(users))
	redemptionPaidByUser := make(map[int]float64, len(users))
	walletNetPaidAdjByUser := make(map[int]float64, len(users))
	if len(users) > 0 {
		pageUserIDs := make([]int, len(users))
		for i := range users {
			pageUserIDs[i] = users[i].Id
			if reclaimed, err := model.ReclaimExpiredGiftBatches(users[i].Id); err == nil && reclaimed > 0 {
				var refreshed struct {
					Quota     int `gorm:"column:quota"`
					PaidQuota int `gorm:"column:paid_quota"`
					GiftQuota int `gorm:"column:gift_quota"`
				}
				if err := model.DB.Table("users").Select("quota, paid_quota, gift_quota").Where("id = ?", users[i].Id).First(&refreshed).Error; err == nil {
					users[i].Quota = refreshed.Quota
					users[i].PaidQuota = refreshed.PaidQuota
					users[i].GiftQuota = refreshed.GiftQuota
				}
			}
		}

		const chunkSize = 500
		for start := 0; start < len(pageUserIDs); start += chunkSize {
			end := min(start+chunkSize, len(pageUserIDs))
			chunk := pageUserIDs[start:end]

			if model.DB.Migrator().HasTable(&model.GiftRecord{}) {
				var gRows []struct {
					UserId  int   `gorm:"column:user_id"`
					Granted int64 `gorm:"column:granted"`
				}
				if err := model.DB.Table("user_gift_records").
					Select("user_id, COALESCE(SUM(amount), 0) AS granted").
					Where("user_id IN ?", chunk).
					Group("user_id").
					Scan(&gRows).Error; err == nil {
					for _, r := range gRows {
						giftGrantedByUser[r.UserId] = r.Granted
					}
				}
			}

			if model.DB.Migrator().HasTable(&model.Redemption{}) {
				var rRows []struct {
					UsedUserId    int     `gorm:"column:used_user_id"`
					FundType      string  `gorm:"column:fund_type"`
					Quota         int     `gorm:"column:quota"`
					PaidAmountCNY float64 `gorm:"column:paid_amount_cny"`
				}
				if err := model.DB.Unscoped().Table("redemptions").
					Select("used_user_id, fund_type, quota, paid_amount_cny").
					Where("status = ? AND used_user_id IN ?", common.RedemptionCodeStatusUsed, chunk).
					Scan(&rRows).Error; err == nil {
					for _, r := range rRows {
						redemptionPaidByUser[r.UsedUserId] += redemptionPaidCNYValue(r.FundType, r.Quota, r.PaidAmountCNY)
					}
				}
			}

			if model.DB.Migrator().HasTable(&model.WalletAdjustment{}) {
				var aRows []struct {
					UserId     int     `gorm:"column:user_id"`
					AdjustType string  `gorm:"column:adjust_type"`
					DeltaQuota int     `gorm:"column:delta_quota"`
					AmountCNY  float64 `gorm:"column:amount_cny"`
				}
				if err := model.DB.Table("wallet_adjustments").
					Select("user_id, adjust_type, delta_quota, amount_cny").
					Where("user_id IN ? AND adjust_type IN ?", chunk, []string{model.WalletAdjustOfflineTopup, model.WalletAdjustCashRefund}).
					Scan(&aRows).Error; err == nil {
					for _, r := range aRows {
						amt := math.Abs(r.AmountCNY)
						if amt == 0 && r.DeltaQuota != 0 {
							amt = math.Abs(float64(r.DeltaQuota)) / perYuanQuota()
						}
						if r.AdjustType == model.WalletAdjustOfflineTopup {
							walletNetPaidAdjByUser[r.UserId] += amt
						} else if r.AdjustType == model.WalletAdjustCashRefund {
							walletNetPaidAdjByUser[r.UserId] -= amt
						}
					}
				}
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
		PaidTotal     float64 `json:"paid_total"`
		PaidBalance   float64 `json:"paid_balance"`
		GiftBalance   float64 `json:"gift_balance"`
		GiftGranted   float64 `json:"gift_granted"`
		Gift          float64 `json:"gift"`
		Balance       float64 `json:"balance"`
		Used          float64 `json:"used"`
		Total         float64 `json:"total"`
	}

	out := make([]outRow, 0, len(users))
	for _, user := range users {
		toppedUp := math.Round(user.ToppedUp*100) / 100
		paidTotal := math.Round((user.ToppedUp+redemptionPaidByUser[user.Id]+walletNetPaidAdjByUser[user.Id])*100) / 100
		paidBalance := toCNY(float64(user.PaidQuota))
		giftBalance := toCNY(float64(user.GiftQuota))
		giftGranted := toCNY(float64(giftGrantedByUser[user.Id]))
		balance := toCNY(float64(user.Quota))
		used := toCNY(float64(user.UsedQuota))
		totalCNY := toCNY(float64(user.Quota + user.UsedQuota))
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
			PaidTotal:     paidTotal,
			PaidBalance:   paidBalance,
			GiftBalance:   giftBalance,
			GiftGranted:   giftGranted,
			Gift:          giftBalance,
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

// AdjustUserQuota 已废弃：禁止无凭证直接覆盖用户余额，请使用 POST /api/user/wallet/adjust。
func AdjustUserQuota(c *gin.Context) {
	c.JSON(http.StatusBadRequest, gin.H{
		"success": false,
		"message": "Raw quota edit is deprecated; use /api/user/wallet/adjust",
	})
}

// AdjustUserWallet 管理员审计调账接口（替代原 /api/user/quota/adjust 与 /api/user/quota/add）。
func AdjustUserWallet(c *gin.Context) {
	var req struct {
		UserId         int     `json:"user_id"`
		AdjustType     string  `json:"adjust_type"`
		WalletTarget   string  `json:"wallet_target"`
		AmountCNY      float64 `json:"amount_cny"`
		GiftExpireDays *int    `json:"gift_expire_days"`
		Note           string  `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid parameters"})
		return
	}
	note := strings.TrimSpace(req.Note)
	if req.UserId <= 0 || note == "" || len([]rune(note)) > 500 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid parameters: user_id and non-empty note (1..500 chars) are required"})
		return
	}
	if math.IsNaN(req.AmountCNY) || math.IsInf(req.AmountCNY, 0) || req.AmountCNY == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "amount_cny must be a non-zero number"})
		return
	}

	adjustType := strings.TrimSpace(req.AdjustType)
	switch adjustType {
	case model.WalletAdjustOfflineTopup,
		model.WalletAdjustCashRefund,
		model.WalletAdjustManualGift,
		model.WalletAdjustRevokeGift:
		if req.AmountCNY <= 0 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "amount_cny must be positive for " + adjustType})
			return
		}
	case model.WalletAdjustErrorCorrection, model.WalletAdjustInternalGrant:
		// Signed amount_cny allowed.
	default:
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid adjust_type"})
		return
	}

	deltaQuota, err := cnyToWalletQuota(req.AmountCNY)
	if err != nil || deltaQuota == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid amount_cny"})
		return
	}

	giftExpireDays := 0
	if req.GiftExpireDays != nil {
		if *req.GiftExpireDays < 0 || *req.GiftExpireDays > 3650 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "gift_expire_days must be between 0 and 3650"})
			return
		}
		giftExpireDays = *req.GiftExpireDays
	} else if adjustType == model.WalletAdjustManualGift || (adjustType == model.WalletAdjustErrorCorrection && strings.TrimSpace(req.WalletTarget) == "gift" && deltaQuota > 0) {
		giftExpireDays = 7
	}

	adj, err := model.ApplyWalletAdjustment(model.WalletAdjustmentRequest{
		UserId:         req.UserId,
		OperatorId:     c.GetInt("id"),
		OperatorRole:   c.GetInt("role"),
		AdjustType:     adjustType,
		WalletTarget:   strings.TrimSpace(req.WalletTarget),
		DeltaQuota:     deltaQuota,
		GiftExpireDays: giftExpireDays,
		Note:           note,
		RequestIp:      c.ClientIP(),
	})
	if err != nil {
		if errors.Is(err, model.ErrInsufficientPaidQuota) ||
			errors.Is(err, model.ErrInsufficientGiftQuota) ||
			errors.Is(err, model.ErrInsufficientWalletBalance) ||
			errors.Is(err, model.ErrInvalidWalletAdjustment) ||
			errors.Is(err, model.ErrInternalGrantRoleRequired) ||
			errors.Is(err, model.ErrWalletQuotaLimitExceeded) {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
			return
		}
		common.ApiError(c, err)
		return
	}

	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"adjustment":        adj,
			"paid_balance_cny":  toCNY(float64(adj.PaidAfter)),
			"gift_balance_cny":  toCNY(float64(adj.GiftAfter)),
			"total_balance_cny": toCNY(float64(adj.PaidAfter + adj.GiftAfter)),
		},
	})
}

// ListWalletAdjustments 查询钱包调账审计流水（仅管理员）。
func ListWalletAdjustments(c *gin.Context) {
	userId, _ := strconv.Atoi(strings.TrimSpace(c.Query("user_id")))
	adjustType := strings.TrimSpace(c.Query("adjust_type"))
	page, _ := strconv.Atoi(c.Query("p"))
	pageSize, _ := strconv.Atoi(c.Query("page_size"))
	if page < 1 {
		page = 1
	}
	if pageSize <= 0 {
		pageSize = 20
	}
	if pageSize > 200 {
		pageSize = 200
	}
	items, total, err := model.ListWalletAdjustments(userId, adjustType, (page-1)*pageSize, pageSize)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if items == nil {
		items = []model.WalletAdjustment{}
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"items": items,
			"total": total,
		},
	})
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

type platformCashFlow struct {
	UserTopupCNY            float64 `json:"user_topup_cny"`
	RedemptionPaidCNY       float64 `json:"redemption_paid_cny"`
	OfflineTopupCNY         float64 `json:"offline_topup_cny"`
	CashRefundCNY           float64 `json:"cash_refund_cny"`
	NetUserCashInCNY        float64 `json:"net_user_cash_in_cny"`
	UpstreamActualPaidCNY   float64 `json:"upstream_actual_paid_cny"`
	UpstreamCreditedFaceCNY float64 `json:"upstream_credited_face_cny"`
	NetCashFlowCNY          float64 `json:"net_cash_flow_cny"`
}

type platformPnL struct {
	BusinessPaidUsedCNY        float64 `json:"business_paid_used_cny"`
	BusinessGiftUsedCNY        float64 `json:"business_gift_used_cny"`
	BusinessTotalUsedCNY       float64 `json:"business_total_used_cny"`
	BusinessBaseCostCNY        float64 `json:"business_base_cost_cny"`
	BusinessActualCostCNY      float64 `json:"business_actual_cost_cny"`
	InternalAdminCostCNY       float64 `json:"internal_admin_cost_cny"`
	SystemTestCostCNY          float64 `json:"system_test_cost_cny"`
	SystemFeatureCostCNY       float64 `json:"system_feature_cost_cny"`
	InternalTotalActualCostCNY float64 `json:"internal_total_actual_cost_cny"`
	GrossProfitCNY             float64 `json:"gross_profit_cny"`
	RealizedNetProfitCNY       float64 `json:"realized_net_profit_cny"`
}

type platformBalanceLiability struct {
	UserPaidBalanceCNY     float64 `json:"user_paid_balance_cny"`
	UserGiftBalanceCNY     float64 `json:"user_gift_balance_cny"`
	UserTotalBalanceCNY    float64 `json:"user_total_balance_cny"`
	DefaultGroupRatio      float64 `json:"default_group_ratio"`
	MaxGiftCostExposureCNY float64 `json:"max_gift_cost_exposure_cny"`
	GiftGrantedTotalCNY    float64 `json:"gift_granted_total_cny"`
	GiftUsedTotalCNY       float64 `json:"gift_used_total_cny"`
	GiftReclaimedTotalCNY  float64 `json:"gift_reclaimed_total_cny"`
	GiftRevokedTotalCNY    float64 `json:"gift_revoked_total_cny"`
}

type platformUnsupportedChannel struct {
	ChannelId   int    `json:"channel_id"`
	ChannelName string `json:"channel_name"`
	Reason      string `json:"reason"`
}

type platformReconciliation struct {
	ReconciliationAvailable    bool                         `json:"reconciliation_available"`
	SupportedChannelCount      int                          `json:"supported_channel_count"`
	UnsupportedChannelCount    int                          `json:"unsupported_channel_count"`
	UpstreamLiveBalanceCNY     float64                      `json:"upstream_live_balance_cny"`
	SupportedCreditedFaceCNY   float64                      `json:"supported_credited_face_cny"`
	SupportedBaseUsedCNY       float64                      `json:"supported_base_used_cny"`
	ExpectedUpstreamBalanceCNY float64                      `json:"expected_upstream_balance_cny"`
	ReconciliationDiffCNY      float64                      `json:"reconciliation_diff_cny"`
	UnsupportedChannels        []platformUnsupportedChannel `json:"unsupported_channels"`
}

type platformUpstreamChannelItem struct {
	ChannelId        int      `json:"channel_id"`
	ChannelName      string   `json:"channel_name"`
	BaseURL          string   `json:"base_url"`
	CostRatio        float64  `json:"cost_ratio"`
	BalanceSupported bool     `json:"balance_supported"`
	BalanceCNY       *float64 `json:"balance_cny"`
	Status           string   `json:"status"`
	Message          string   `json:"message,omitempty"`
}

type ledgerIdentityCheck struct {
	Id             int    `json:"id"`
	Code           string `json:"code"`
	Name           string `json:"name"`
	Passed         bool   `json:"passed"`
	ActualQuota    *int64 `json:"actual_quota,omitempty"`
	ExpectedQuota  *int64 `json:"expected_quota,omitempty"`
	DiffQuota      *int64 `json:"diff_quota,omitempty"`
	ToleranceQuota *int64 `json:"tolerance_quota,omitempty"`
	ViolationCount *int64 `json:"violation_count,omitempty"`
}

type platformLedgerHealth struct {
	Healthy    bool                  `json:"healthy"`
	Identities []ledgerIdentityCheck `json:"identities"`
}

type platformOverviewReport struct {
	KeyCount                int                           `json:"key_count"`
	UpstreamSnapshotAt      int64                         `json:"upstream_snapshot_at"`
	AuditCutoffAt           int64                         `json:"audit_cutoff_at"`
	HasEstimatedLegacyLogs  bool                          `json:"has_estimated_legacy_logs"`
	EstimatedLegacyLogCount int64                         `json:"estimated_legacy_log_count"`
	UpstreamToppedUp        float64                       `json:"upstream_topped_up"`
	UpstreamBalance         float64                       `json:"upstream_balance"`
	UpstreamUsed            float64                       `json:"upstream_used"`
	UserPaid                float64                       `json:"user_paid"`
	UserUsed                float64                       `json:"user_used"`
	UserBalance             float64                       `json:"user_balance"`
	UserGift                float64                       `json:"user_gift"`
	GrossProfit             float64                       `json:"gross_profit"`
	NetProfit               float64                       `json:"net_profit"`
	CashFlow                platformCashFlow              `json:"cash_flow"`
	PnL                     platformPnL                   `json:"pnl"`
	BalanceLiability        platformBalanceLiability      `json:"balance_liability"`
	Reconciliation          platformReconciliation        `json:"reconciliation"`
	UpstreamChannels        []platformUpstreamChannelItem `json:"upstream_channels"`
	LedgerHealth            platformLedgerHealth          `json:"ledger_health"`
}

func int64Ptr(v int64) *int64 { return &v }

func redemptionPaidCNYValue(fundType string, quota int, paidAmountCNY float64) float64 {
	switch strings.ToLower(strings.TrimSpace(fundType)) {
	case model.RedemptionFundTypeGift:
		return 0
	case model.RedemptionFundTypeMixed:
		return max(0.0, paidAmountCNY)
	default:
		if paidAmountCNY > 0 {
			return paidAmountCNY
		}
		if perYuanQuota() <= 0 {
			return 0
		}
		return float64(quota) / perYuanQuota()
	}
}

func redemptionPaidQuotaValue(fundType string, quota int, paidAmountCNY float64) int64 {
	switch strings.ToLower(strings.TrimSpace(fundType)) {
	case model.RedemptionFundTypeGift:
		return 0
	case model.RedemptionFundTypeMixed:
		if paidAmountCNY <= 0 {
			return 0
		}
		q, err := cnyToWalletQuota(paidAmountCNY)
		if err != nil || q <= 0 {
			return 0
		}
		return int64(min(q, quota))
	default:
		return int64(max(0, quota))
	}
}

func isSubscriptionLogOther(other string) bool {
	if other == "" {
		return false
	}
	return strings.Contains(other, `"billing_source":"subscription"`) ||
		strings.Contains(other, `"billing_source": "subscription"`) ||
		strings.Contains(other, `"subscription_id":`)
}

func classifyConsumeLogCategory(tokenName string, userId int, userRole int, other string, storedCategory string) string {
	if storedCategory != "" {
		return storedCategory
	}
	if tokenName == "Model test" {
		return model.LogCostCategorySystemTest
	}
	if tokenName == "AutoTitle" || userId <= 0 ||
		strings.Contains(other, `"is_system_cost":true`) ||
		strings.Contains(other, `"is_system_cost": true`) {
		return model.LogCostCategorySystemFeature
	}
	if userRole >= common.RoleAdminUser {
		return model.LogCostCategoryInternalAdmin
	}
	return model.LogCostCategoryBusiness
}

func effectiveLogCosts(quota, baseQuota, actualCostQuota int, category string, other string, channelCostRatio float64, defaultGroupRatio float64) (int, int) {
	if baseQuota > 0 || actualCostQuota > 0 {
		return baseQuota, actualCostQuota
	}
	if quota <= 0 {
		return 0, 0
	}
	// Fallback estimation for unmigrated rows that still have base_quota=0 and actual_cost_quota=0.
	gr := 0.0
	isTiered := false
	trimmed := strings.TrimSpace(other)
	if trimmed != "" && strings.HasPrefix(trimmed, "{") {
		var parsed struct {
			GroupRatio  float64 `json:"group_ratio"`
			BillingMode string  `json:"billing_mode"`
		}
		if err := common.UnmarshalJsonStr(trimmed, &parsed); err == nil {
			gr = parsed.GroupRatio
			isTiered = parsed.BillingMode == "tiered_expr"
		}
	}
	effBase := quota
	switch category {
	case model.LogCostCategorySystemTest:
		if isTiered && gr > 0 {
			effBase = common.QuotaRound(float64(quota) / gr)
		}
	case model.LogCostCategorySystemFeature:
		effBase = quota
	default:
		if gr > 0 {
			effBase = common.QuotaRound(float64(quota) / gr)
		} else if defaultGroupRatio > 0 {
			effBase = common.QuotaRound(float64(quota) / defaultGroupRatio)
		}
	}
	effActual := model.ComputeActualCostQuota(effBase, channelCostRatio)
	return effBase, effActual
}

func computePlatformLedgerReport(includeUpstreamProbe bool) platformOverviewReport {
	_, _, _ = model.ReclaimAllExpiredGiftBatches(200)

	auditInfo := model.GetFinancialLedgerAuditInfo()
	cutoff := auditInfo.AuditCutoffAt

	defaultGroupRatio := ratio_setting.GetGroupRatio("default")
	if defaultGroupRatio <= 0 {
		defaultGroupRatio = 1.0
	}

	// 1. Load channels (all for cost_ratio lookup; enabled for upstream balance probe).
	var allChannels []model.Channel
	if model.DB != nil {
		model.DB.Order("id asc").Find(&allChannels)
	}
	channelCostRatio := make(map[int]float64, len(allChannels))
	var enabledChannels []model.Channel
	for i := range allChannels {
		channelCostRatio[allChannels[i].Id] = allChannels[i].GetCostRatio()
		if allChannels[i].Status == common.ChannelStatusEnabled {
			enabledChannels = append(enabledChannels, allChannels[i])
		}
	}

	// 2. Load users (unscoped for role/deleted lookup, active for wallet sums & Identity #1).
	type userLedgerRow struct {
		Id        int            `gorm:"column:id"`
		Role      int            `gorm:"column:role"`
		Quota     int            `gorm:"column:quota"`
		PaidQuota int            `gorm:"column:paid_quota"`
		GiftQuota int            `gorm:"column:gift_quota"`
		DeletedAt gorm.DeletedAt `gorm:"column:deleted_at"`
	}
	var allUserRows []userLedgerRow
	if model.DB != nil {
		model.DB.Unscoped().Table("users").
			Select("id, role, quota, paid_quota, gift_quota, deleted_at").
			Find(&allUserRows)
	}
	userRoleMap := make(map[int]int, len(allUserRows))
	activeNormalUsers := make(map[int]bool, len(allUserRows))

	var allActiveQuotaSum, allActiveSplitSum, walletViolationCount int64
	var normalPaidBalanceQuota, normalGiftBalanceQuota, normalTotalBalanceQuota int64
	for _, u := range allUserRows {
		userRoleMap[u.Id] = u.Role
		if u.DeletedAt.Valid {
			continue
		}
		allActiveQuotaSum += int64(u.Quota)
		allActiveSplitSum += int64(u.PaidQuota) + int64(u.GiftQuota)
		if u.Quota != u.PaidQuota+u.GiftQuota || u.GiftQuota < 0 {
			walletViolationCount++
		}
		if u.Role < common.RoleAdminUser {
			activeNormalUsers[u.Id] = true
			normalPaidBalanceQuota += int64(u.PaidQuota)
			normalGiftBalanceQuota += int64(u.GiftQuota)
			normalTotalBalanceQuota += int64(u.Quota)
		}
	}

	// 3. Cash flow: online top-ups, paid redemptions, offline top-ups, cash refunds, upstream procurements.
	var userTopupCNY, redemptionPaidCNY, offlineTopupCNY, cashRefundCNY float64
	var postCutoffTopupQuota, postCutoffRedemptionPaidQuota, postCutoffWalletPaidAdjDelta int64

	if model.DB != nil && model.DB.Migrator().HasTable(&model.TopUp{}) {
		var topups []struct {
			UserId       int     `gorm:"column:user_id"`
			Amount       int64   `gorm:"column:amount"`
			Money        float64 `gorm:"column:money"`
			CreateTime   int64   `gorm:"column:create_time"`
			CompleteTime int64   `gorm:"column:complete_time"`
		}
		model.DB.Table("top_ups").
			Select("user_id, amount, money, create_time, complete_time").
			Where("status = ?", common.TopUpStatusSuccess).
			Scan(&topups)
		for _, t := range topups {
			if userRoleMap[t.UserId] >= common.RoleAdminUser {
				continue
			}
			userTopupCNY += t.Money
			if activeNormalUsers[t.UserId] {
				ts := t.CompleteTime
				if ts == 0 {
					ts = t.CreateTime
				}
				if cutoff == 0 || ts >= cutoff {
					if t.Money > 0 {
						if q, err := cnyToWalletQuota(t.Money); err == nil {
							postCutoffTopupQuota += int64(q)
						}
					} else if t.Amount > 0 {
						if q, err := common.WalletQuotaFromDecimalStrict(decimal.NewFromInt(t.Amount).Mul(decimal.NewFromFloat(perYuanQuota()))); err == nil {
							postCutoffTopupQuota += int64(q)
						}
					}
				}
			}
		}
	}

	if model.DB != nil && model.DB.Migrator().HasTable(&model.Redemption{}) {
		var redemptions []struct {
			UsedUserId    int     `gorm:"column:used_user_id"`
			Quota         int     `gorm:"column:quota"`
			FundType      string  `gorm:"column:fund_type"`
			PaidAmountCNY float64 `gorm:"column:paid_amount_cny"`
			RedeemedTime  int64   `gorm:"column:redeemed_time"`
		}
		model.DB.Unscoped().Table("redemptions").
			Select("used_user_id, quota, fund_type, paid_amount_cny, redeemed_time").
			Where("status = ?", common.RedemptionCodeStatusUsed).
			Scan(&redemptions)
		for _, r := range redemptions {
			if r.UsedUserId <= 0 || userRoleMap[r.UsedUserId] >= common.RoleAdminUser {
				continue
			}
			redemptionPaidCNY += redemptionPaidCNYValue(r.FundType, r.Quota, r.PaidAmountCNY)
			if activeNormalUsers[r.UsedUserId] && (cutoff == 0 || r.RedeemedTime >= cutoff) {
				postCutoffRedemptionPaidQuota += redemptionPaidQuotaValue(r.FundType, r.Quota, r.PaidAmountCNY)
			}
		}
	}

	if model.DB != nil && model.DB.Migrator().HasTable(&model.WalletAdjustment{}) {
		var adjs []struct {
			UserId       int     `gorm:"column:user_id"`
			AdjustType   string  `gorm:"column:adjust_type"`
			WalletTarget string  `gorm:"column:wallet_target"`
			DeltaQuota   int     `gorm:"column:delta_quota"`
			AmountCNY    float64 `gorm:"column:amount_cny"`
			CreatedAt    int64   `gorm:"column:created_at"`
		}
		model.DB.Table("wallet_adjustments").
			Select("user_id, adjust_type, wallet_target, delta_quota, amount_cny, created_at").
			Scan(&adjs)
		for _, a := range adjs {
			if userRoleMap[a.UserId] >= common.RoleAdminUser {
				continue
			}
			amt := math.Abs(a.AmountCNY)
			if amt == 0 && a.DeltaQuota != 0 {
				amt = math.Abs(float64(a.DeltaQuota)) / perYuanQuota()
			}
			switch a.AdjustType {
			case model.WalletAdjustOfflineTopup:
				offlineTopupCNY += amt
			case model.WalletAdjustCashRefund:
				cashRefundCNY += amt
			}
			if activeNormalUsers[a.UserId] && a.WalletTarget == "paid" && (cutoff == 0 || a.CreatedAt >= cutoff) {
				postCutoffWalletPaidAdjDelta += int64(a.DeltaQuota)
			}
		}
	}

	// Balance-funded subscription purchases post-cutoff (for Identity #3 exactness).
	var postCutoffSubBalancePaidQuota int64
	if model.DB != nil && model.DB.Migrator().HasTable(&model.SubscriptionOrder{}) {
		var subOrders []struct {
			UserId          int     `gorm:"column:user_id"`
			Money           float64 `gorm:"column:money"`
			ProviderPayload string  `gorm:"column:provider_payload"`
			CreateTime      int64   `gorm:"column:create_time"`
			CompleteTime    int64   `gorm:"column:complete_time"`
		}
		model.DB.Table("subscription_orders").
			Select("user_id, money, provider_payload, create_time, complete_time").
			Where("payment_method = ? AND status = ?", model.PaymentMethodBalance, common.TopUpStatusSuccess).
			Scan(&subOrders)
		for _, so := range subOrders {
			if !activeNormalUsers[so.UserId] {
				continue
			}
			ts := so.CompleteTime
			if ts == 0 {
				ts = so.CreateTime
			}
			if cutoff > 0 && ts < cutoff {
				continue
			}
			raw := strings.TrimSpace(so.ProviderPayload)
			if raw == "" {
				continue
			}
			if strings.HasPrefix(raw, "{") {
				var payload struct {
					PaidDeducted int64 `json:"paid_deducted"`
				}
				if common.UnmarshalJsonStr(raw, &payload) == nil && payload.PaidDeducted > 0 {
					postCutoffSubBalancePaidQuota += payload.PaidDeducted
				}
				continue
			}
			for part := range strings.SplitSeq(raw, ";") {
				if k, v, ok := strings.Cut(strings.TrimSpace(part), "="); ok && k == "paid_deducted" {
					if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil && n > 0 {
						postCutoffSubBalancePaidQuota += n
					}
					break
				}
			}
		}
	}

	upstreamActualPaidCNY, upstreamCreditedFaceCNY, _ := model.GetActiveUpstreamProcurementTotals()
	userTopupCNY = math.Round(userTopupCNY*100) / 100
	redemptionPaidCNY = math.Round(redemptionPaidCNY*100) / 100
	offlineTopupCNY = math.Round(offlineTopupCNY*100) / 100
	cashRefundCNY = math.Round(cashRefundCNY*100) / 100
	netUserCashInCNY := math.Round((userTopupCNY+redemptionPaidCNY+offlineTopupCNY-cashRefundCNY)*100) / 100
	netCashFlowCNY := math.Round((netUserCashInCNY-upstreamActualPaidCNY)*100) / 100

	// 4. Gift liability & Identity #4.
	var giftGrantedQuota, giftUsedQuota, giftReclaimedQuota, giftRevokedQuota, giftRecordRemainingQuota int64
	if model.DB != nil && model.DB.Migrator().HasTable(&model.GiftRecord{}) {
		var gRows []struct {
			UserId         int `gorm:"column:user_id"`
			Amount         int `gorm:"column:amount"`
			RemainingQuota int `gorm:"column:remaining_quota"`
			UsedQuota      int `gorm:"column:used_quota"`
			ReclaimedQuota int `gorm:"column:reclaimed_quota"`
			RevokedQuota   int `gorm:"column:revoked_quota"`
		}
		model.DB.Table("user_gift_records").
			Select("user_id, amount, remaining_quota, used_quota, reclaimed_quota, revoked_quota").
			Scan(&gRows)
		for _, g := range gRows {
			if !activeNormalUsers[g.UserId] {
				continue
			}
			giftGrantedQuota += int64(g.Amount)
			giftUsedQuota += int64(g.UsedQuota)
			giftReclaimedQuota += int64(g.ReclaimedQuota)
			giftRevokedQuota += int64(g.RevokedQuota)
			giftRecordRemainingQuota += int64(g.RemainingQuota)
		}
	}
	expectedGiftLiabilityQuota := giftGrantedQuota - giftUsedQuota - giftReclaimedQuota - giftRevokedQuota

	// 5. Consume logs -> P&L, channel base usage for reconciliation, Identity #2, #3, #5.
	var (
		businessPaidUsedQuota          int64
		businessGiftUsedQuota          int64
		businessTotalUsedQuota         int64
		businessWalletTotalUsedQuota   int64
		businessBaseCostQuota          int64
		businessActualCostQuota        int64
		internalAdminCostQuota         int64
		systemTestCostQuota            int64
		systemFeatureCostQuota         int64
		postCutoffActiveNormalPaidUsed int64
		logIntegrityViolations         int64
	)
	baseUsedByChannel := make(map[int]int64)

	logDB := model.LOG_DB
	if logDB == nil {
		logDB = model.DB
	}
	if logDB != nil && logDB.Migrator().HasTable(&model.Log{}) {
		var logRows []struct {
			UserId          int    `gorm:"column:user_id"`
			CreatedAt       int64  `gorm:"column:created_at"`
			Type            int    `gorm:"column:type"`
			ChannelId       int    `gorm:"column:channel_id"`
			TokenName       string `gorm:"column:token_name"`
			Quota           int    `gorm:"column:quota"`
			BaseQuota       int    `gorm:"column:base_quota"`
			ActualCostQuota int    `gorm:"column:actual_cost_quota"`
			PaidQuotaUsed   int    `gorm:"column:paid_quota_used"`
			GiftQuotaUsed   int    `gorm:"column:gift_quota_used"`
			CostCategory    string `gorm:"column:cost_category"`
			Other           string `gorm:"column:other"`
		}
		logDB.Table("logs").
			Select("user_id, created_at, type, channel_id, token_name, quota, base_quota, actual_cost_quota, paid_quota_used, gift_quota_used, cost_category, other").
			Where("type IN ?", []int{model.LogTypeConsume, model.LogTypeRefund}).
			Scan(&logRows)

		for _, l := range logRows {
			cat := classifyConsumeLogCategory(l.TokenName, l.UserId, userRoleMap[l.UserId], l.Other, l.CostCategory)
			isSub := isSubscriptionLogOther(l.Other)
			isRefund := l.Type == model.LogTypeRefund
			sign := int64(1)
			if isRefund {
				sign = -1
			}
			costRatio := 1.0
			if r, ok := channelCostRatio[l.ChannelId]; ok {
				costRatio = r
			}
			effBase, effActual := effectiveLogCosts(l.Quota, l.BaseQuota, l.ActualCostQuota, cat, l.Other, costRatio, defaultGroupRatio)
			baseUsedByChannel[l.ChannelId] += sign * int64(effBase)

			// Identity #2: check post-cutoff (or all if cutoff == 0) consume/refund logs.
			if cutoff == 0 || l.CreatedAt >= cutoff {
				if l.BaseQuota < 0 || l.ActualCostQuota < 0 {
					logIntegrityViolations++
				} else if cat == model.LogCostCategoryBusiness && !isSub {
					if isRefund {
						// Refund logs may have paid_quota_used + gift_quota_used <= quota when
						// a refunded gift batch expired mid-flight (the remainder moved to reclaimed_quota).
						if l.PaidQuotaUsed < 0 || l.GiftQuotaUsed < 0 || l.PaidQuotaUsed+l.GiftQuotaUsed > l.Quota {
							logIntegrityViolations++
						}
					} else if l.Quota != l.PaidQuotaUsed+l.GiftQuotaUsed {
						logIntegrityViolations++
					}
				}
			}

			switch cat {
			case model.LogCostCategoryBusiness:
				businessTotalUsedQuota += sign * int64(l.Quota)
				businessBaseCostQuota += sign * int64(effBase)
				businessActualCostQuota += sign * int64(effActual)
				if !isSub {
					businessWalletTotalUsedQuota += sign * int64(l.Quota)
					businessPaidUsedQuota += sign * int64(l.PaidQuotaUsed)
					if isRefund {
						// Reversed gift usage equals (quota - paid_refunded), covering both active
						// gift restored and mid-flight expired gift moved to reclaimed_quota.
						giftReversed := max(int64(0), int64(l.Quota)-int64(l.PaidQuotaUsed))
						businessGiftUsedQuota -= giftReversed
					} else {
						businessGiftUsedQuota += int64(l.GiftQuotaUsed)
					}
					if activeNormalUsers[l.UserId] && (cutoff == 0 || l.CreatedAt >= cutoff) {
						postCutoffActiveNormalPaidUsed += sign * int64(l.PaidQuotaUsed)
					}
				}
			case model.LogCostCategoryInternalAdmin:
				internalAdminCostQuota += sign * int64(effActual)
			case model.LogCostCategorySystemTest:
				systemTestCostQuota += sign * int64(effActual)
			case model.LogCostCategorySystemFeature:
				systemFeatureCostQuota += sign * int64(effActual)
			}
		}
	}

	internalTotalActualCostQuota := internalAdminCostQuota + systemTestCostQuota + systemFeatureCostQuota
	grossProfitQuota := businessTotalUsedQuota - businessActualCostQuota
	realizedNetProfitQuotaA := businessPaidUsedQuota - businessActualCostQuota - internalTotalActualCostQuota
	realizedNetProfitQuotaB := (businessWalletTotalUsedQuota - businessActualCostQuota) - businessGiftUsedQuota - internalTotalActualCostQuota

	// 6. Upstream channel probes & reconciliation.
	upstreamChannels := make([]platformUpstreamChannelItem, 0, len(enabledChannels))
	supportedChannelIDs := make([]int, 0, len(enabledChannels))
	unsupportedChannels := make([]platformUnsupportedChannel, 0)
	var liveBalanceSum float64

	if includeUpstreamProbe {
		for i := range enabledChannels {
			ch := &enabledChannels[i]
			base := ""
			if ch.BaseURL != nil {
				base = *ch.BaseURL
			}
			probe := probeUpstreamBalanceFunc(ch)
			upstreamChannels = append(upstreamChannels, platformUpstreamChannelItem{
				ChannelId:        ch.Id,
				ChannelName:      ch.Name,
				BaseURL:          base,
				CostRatio:        ch.GetCostRatio(),
				BalanceSupported: probe.Supported,
				BalanceCNY:       probe.BalanceCNY,
				Status:           probe.Status,
				Message:          probe.Message,
			})
			if probe.Supported && probe.BalanceCNY != nil {
				supportedChannelIDs = append(supportedChannelIDs, ch.Id)
				liveBalanceSum += *probe.BalanceCNY
			} else {
				reason := probe.Message
				if reason == "" {
					reason = "upstream does not support /user/balance"
				}
				unsupportedChannels = append(unsupportedChannels, platformUnsupportedChannel{
					ChannelId:   ch.Id,
					ChannelName: ch.Name,
					Reason:      reason,
				})
			}
		}
	}

	liveBalanceSum = math.Round(liveBalanceSum*100) / 100
	reconciliationAvailable := len(supportedChannelIDs) > 0
	var supportedCreditedFaceCNY, supportedBaseUsedCNY, expectedUpstreamBalanceCNY, reconciliationDiffCNY float64
	if reconciliationAvailable {
		includeUnassigned := len(unsupportedChannels) == 0
		supportedCreditedFaceCNY, _ = model.GetActiveUpstreamProcurementFaceByChannels(supportedChannelIDs, includeUnassigned)
		supportedSet := make(map[int]bool, len(supportedChannelIDs))
		for _, id := range supportedChannelIDs {
			supportedSet[id] = true
		}
		var supportedBaseUsedQuota int64
		for chID, q := range baseUsedByChannel {
			if supportedSet[chID] || (includeUnassigned && chID == 0) {
				supportedBaseUsedQuota += q
			}
		}
		supportedBaseUsedCNY = toCNY(float64(supportedBaseUsedQuota))
		expectedUpstreamBalanceCNY = math.Round((supportedCreditedFaceCNY-supportedBaseUsedCNY)*100) / 100
		reconciliationDiffCNY = math.Round((liveBalanceSum-expectedUpstreamBalanceCNY)*100) / 100
	}

	// 7. Five Accounting Identities.
	id1Diff := allActiveQuotaSum - allActiveSplitSum
	id1Passed := id1Diff == 0 && walletViolationCount == 0

	id2Passed := logIntegrityViolations == 0

	openingPaid := int64(0)
	if cutoff > 0 {
		openingPaid = auditInfo.OpeningPaidQuota
	}
	expectedPaidQuota := openingPaid + postCutoffTopupQuota + postCutoffRedemptionPaidQuota + postCutoffWalletPaidAdjDelta - postCutoffActiveNormalPaidUsed - postCutoffSubBalancePaidQuota
	id3Diff := normalPaidBalanceQuota - expectedPaidQuota
	id3Passed := id3Diff >= -1 && id3Diff <= 1

	id4Diff := normalGiftBalanceQuota - expectedGiftLiabilityQuota
	id4RecordDiff := normalGiftBalanceQuota - giftRecordRemainingQuota
	id4Passed := id4Diff >= -1 && id4Diff <= 1 && id4RecordDiff >= -1 && id4RecordDiff <= 1

	id5Diff := realizedNetProfitQuotaA - realizedNetProfitQuotaB
	id5Passed := id5Diff == 0

	identities := []ledgerIdentityCheck{
		{
			Id:             1,
			Code:           "wallet_conservation",
			Name:           "双钱包守恒",
			Passed:         id1Passed,
			ActualQuota:    int64Ptr(allActiveQuotaSum),
			ExpectedQuota:  int64Ptr(allActiveSplitSum),
			DiffQuota:      int64Ptr(id1Diff),
			ToleranceQuota: int64Ptr(0),
		},
		{
			Id:             2,
			Code:           "log_integrity",
			Name:           "消费日志完整性",
			Passed:         id2Passed,
			ViolationCount: int64Ptr(logIntegrityViolations),
		},
		{
			Id:             3,
			Code:           "cash_deferred_revenue",
			Name:           "实付预收款平账",
			Passed:         id3Passed,
			ActualQuota:    int64Ptr(normalPaidBalanceQuota),
			ExpectedQuota:  int64Ptr(expectedPaidQuota),
			DiffQuota:      int64Ptr(id3Diff),
			ToleranceQuota: int64Ptr(1),
		},
		{
			Id:             4,
			Code:           "gift_liability",
			Name:           "赠金负债平账",
			Passed:         id4Passed,
			ActualQuota:    int64Ptr(normalGiftBalanceQuota),
			ExpectedQuota:  int64Ptr(expectedGiftLiabilityQuota),
			DiffQuota:      int64Ptr(id4Diff),
			ToleranceQuota: int64Ptr(1),
		},
		{
			Id:             5,
			Code:           "dual_profit_match",
			Name:           "双利润公式一致",
			Passed:         id5Passed,
			ActualQuota:    int64Ptr(realizedNetProfitQuotaA),
			ExpectedQuota:  int64Ptr(realizedNetProfitQuotaB),
			DiffQuota:      int64Ptr(id5Diff),
			ToleranceQuota: int64Ptr(0),
		},
	}
	healthy := id1Passed && id2Passed && id3Passed && id4Passed && id5Passed

	userPaidBalanceCNY := toCNY(float64(normalPaidBalanceQuota))
	userGiftBalanceCNY := toCNY(float64(normalGiftBalanceQuota))
	userTotalBalanceCNY := toCNY(float64(normalTotalBalanceQuota))
	maxGiftExposureCNY := math.Round(userGiftBalanceCNY/math.Max(defaultGroupRatio, 1.0)*100) / 100

	pnl := platformPnL{
		BusinessPaidUsedCNY:        toCNY(float64(businessPaidUsedQuota)),
		BusinessGiftUsedCNY:        toCNY(float64(businessGiftUsedQuota)),
		BusinessTotalUsedCNY:       toCNY(float64(businessTotalUsedQuota)),
		BusinessBaseCostCNY:        toCNY(float64(businessBaseCostQuota)),
		BusinessActualCostCNY:      toCNY(float64(businessActualCostQuota)),
		InternalAdminCostCNY:       toCNY(float64(internalAdminCostQuota)),
		SystemTestCostCNY:          toCNY(float64(systemTestCostQuota)),
		SystemFeatureCostCNY:       toCNY(float64(systemFeatureCostQuota)),
		InternalTotalActualCostCNY: toCNY(float64(internalTotalActualCostQuota)),
		GrossProfitCNY:             toCNY(float64(grossProfitQuota)),
		RealizedNetProfitCNY:       toCNY(float64(realizedNetProfitQuotaA)),
	}
	cashFlow := platformCashFlow{
		UserTopupCNY:            userTopupCNY,
		RedemptionPaidCNY:       redemptionPaidCNY,
		OfflineTopupCNY:         offlineTopupCNY,
		CashRefundCNY:           cashRefundCNY,
		NetUserCashInCNY:        netUserCashInCNY,
		UpstreamActualPaidCNY:   upstreamActualPaidCNY,
		UpstreamCreditedFaceCNY: upstreamCreditedFaceCNY,
		NetCashFlowCNY:          netCashFlowCNY,
	}
	balanceLiability := platformBalanceLiability{
		UserPaidBalanceCNY:     userPaidBalanceCNY,
		UserGiftBalanceCNY:     userGiftBalanceCNY,
		UserTotalBalanceCNY:    userTotalBalanceCNY,
		DefaultGroupRatio:      defaultGroupRatio,
		MaxGiftCostExposureCNY: maxGiftExposureCNY,
		GiftGrantedTotalCNY:    toCNY(float64(giftGrantedQuota)),
		GiftUsedTotalCNY:       toCNY(float64(giftUsedQuota)),
		GiftReclaimedTotalCNY:  toCNY(float64(giftReclaimedQuota)),
		GiftRevokedTotalCNY:    toCNY(float64(giftRevokedQuota)),
	}
	reconciliation := platformReconciliation{
		ReconciliationAvailable:    reconciliationAvailable,
		SupportedChannelCount:      len(supportedChannelIDs),
		UnsupportedChannelCount:    len(unsupportedChannels),
		UpstreamLiveBalanceCNY:     liveBalanceSum,
		SupportedCreditedFaceCNY:   supportedCreditedFaceCNY,
		SupportedBaseUsedCNY:       supportedBaseUsedCNY,
		ExpectedUpstreamBalanceCNY: expectedUpstreamBalanceCNY,
		ReconciliationDiffCNY:      reconciliationDiffCNY,
		UnsupportedChannels:        unsupportedChannels,
	}

	upstreamUsedLegacy := math.Round((pnl.BusinessActualCostCNY+pnl.InternalTotalActualCostCNY)*100) / 100

	return platformOverviewReport{
		KeyCount:                len(enabledChannels),
		UpstreamSnapshotAt:      time.Now().Unix(),
		AuditCutoffAt:           cutoff,
		HasEstimatedLegacyLogs:  auditInfo.EstimatedLegacyLogCount > 0,
		EstimatedLegacyLogCount: auditInfo.EstimatedLegacyLogCount,
		UpstreamToppedUp:        cashFlow.UpstreamCreditedFaceCNY,
		UpstreamBalance:         reconciliation.UpstreamLiveBalanceCNY,
		UpstreamUsed:            upstreamUsedLegacy,
		UserPaid:                cashFlow.NetUserCashInCNY,
		UserUsed:                pnl.BusinessTotalUsedCNY,
		UserBalance:             balanceLiability.UserTotalBalanceCNY,
		UserGift:                balanceLiability.UserGiftBalanceCNY,
		GrossProfit:             pnl.GrossProfitCNY,
		NetProfit:               pnl.RealizedNetProfitCNY,
		CashFlow:                cashFlow,
		PnL:                     pnl,
		BalanceLiability:        balanceLiability,
		Reconciliation:          reconciliation,
		UpstreamChannels:        upstreamChannels,
		LedgerHealth: platformLedgerHealth{
			Healthy:    healthy,
			Identities: identities,
		},
	}
}

// GetPlatformOverview 平台三层财务总账 + 五大恒等式自检（仅管理员）
func GetPlatformOverview(c *gin.Context) {
	report := computePlatformLedgerReport(true)
	c.JSON(http.StatusOK, gin.H{"success": true, "data": report})
}

// GetLedgerHealth 财务账本五大恒等式健康自检接口（仅管理员）
func GetLedgerHealth(c *gin.Context) {
	report := computePlatformLedgerReport(false)
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"healthy":         report.LedgerHealth.Healthy,
			"audit_cutoff_at": report.AuditCutoffAt,
			"identities":      report.LedgerHealth.Identities,
		},
	})
}

// ListUpstreamProcurements 查询上游采购流水台账（仅管理员）
func ListUpstreamProcurements(c *gin.Context) {
	channelId, _ := strconv.Atoi(strings.TrimSpace(c.Query("channel_id")))
	status := strings.TrimSpace(c.Query("status"))
	page, _ := strconv.Atoi(c.Query("p"))
	pageSize, _ := strconv.Atoi(c.Query("page_size"))
	if page < 1 {
		page = 1
	}
	if pageSize <= 0 {
		pageSize = 20
	}
	if pageSize > 200 {
		pageSize = 200
	}
	items, total, activeActualPaid, activeCreditedFace, err := model.ListUpstreamProcurements(channelId, status, (page-1)*pageSize, pageSize)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"items": items,
			"total": total,
			"summary": gin.H{
				"active_actual_paid_cny":   activeActualPaid,
				"active_credited_face_cny": activeCreditedFace,
			},
		},
	})
}

// CreateUpstreamProcurement 新增上游采购记录（仅管理员）
func CreateUpstreamProcurement(c *gin.Context) {
	var req struct {
		ChannelId       int     `json:"channel_id"`
		ProviderName    string  `json:"provider_name"`
		ActualPaidCNY   float64 `json:"actual_paid_cny"`
		CreditedFaceCNY float64 `json:"credited_face_cny"`
		ProcuredAt      int64   `json:"procured_at"`
		InvoiceRef      string  `json:"invoice_ref"`
		Note            string  `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid parameters"})
		return
	}
	p := model.UpstreamProcurement{
		ChannelId:       req.ChannelId,
		ProviderName:    req.ProviderName,
		ActualPaidCNY:   req.ActualPaidCNY,
		CreditedFaceCNY: req.CreditedFaceCNY,
		ProcuredAt:      req.ProcuredAt,
		InvoiceRef:      req.InvoiceRef,
		Note:            req.Note,
		CreatedBy:       c.GetInt("id"),
	}
	if err := model.CreateUpstreamProcurement(&p); err != nil {
		if errors.Is(err, model.ErrUpstreamProcurementInvalid) {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
			return
		}
		common.ApiError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": p})
}

// UpdateUpstreamProcurement 编辑生效中的上游采购记录（仅管理员）
func UpdateUpstreamProcurement(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid procurement id"})
		return
	}
	var req struct {
		ChannelId       int     `json:"channel_id"`
		ProviderName    string  `json:"provider_name"`
		ActualPaidCNY   float64 `json:"actual_paid_cny"`
		CreditedFaceCNY float64 `json:"credited_face_cny"`
		ProcuredAt      int64   `json:"procured_at"`
		InvoiceRef      string  `json:"invoice_ref"`
		Note            string  `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid parameters"})
		return
	}
	updated, err := model.UpdateUpstreamProcurement(id, &model.UpstreamProcurement{
		ChannelId:       req.ChannelId,
		ProviderName:    req.ProviderName,
		ActualPaidCNY:   req.ActualPaidCNY,
		CreditedFaceCNY: req.CreditedFaceCNY,
		ProcuredAt:      req.ProcuredAt,
		InvoiceRef:      req.InvoiceRef,
		Note:            req.Note,
	})
	if err != nil {
		switch {
		case errors.Is(err, model.ErrUpstreamProcurementNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, model.ErrUpstreamProcurementInvalid), errors.Is(err, model.ErrUpstreamProcurementNotActive):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		default:
			common.ApiError(c, err)
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": updated})
}

// VoidUpstreamProcurement 作废上游采购记录（软作废、保留审计记录、必填原因，仅管理员）
func VoidUpstreamProcurement(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid procurement id"})
		return
	}
	var req struct {
		Reason string `json:"reason"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "Invalid parameters"})
		return
	}
	voided, err := model.VoidUpstreamProcurement(id, c.GetInt("id"), req.Reason)
	if err != nil {
		switch {
		case errors.Is(err, model.ErrUpstreamProcurementNotFound):
			c.JSON(http.StatusNotFound, gin.H{"success": false, "message": err.Error()})
		case errors.Is(err, model.ErrUpstreamProcurementVoidReason), errors.Is(err, model.ErrUpstreamProcurementNotActive):
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": err.Error()})
		default:
			common.ApiError(c, err)
		}
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": voided})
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

type upstreamBalanceProbeResult struct {
	Supported  bool
	BalanceCNY *float64
	Status     string // "ok" | "unsupported" | "error"
	Message    string
}

var probeUpstreamBalanceFunc = defaultProbeUpstreamChannelBalance

func doUpstreamBalanceRequest(channel *model.Channel, timeout time.Duration) (*http.Response, error) {
	base := "https://api.deepseek.com"
	if channel != nil && channel.BaseURL != nil {
		if trimmed := strings.TrimRight(strings.TrimSpace(*channel.BaseURL), "/"); trimmed != "" {
			base = trimmed
		}
	}
	targetURL := base + "/user/balance"
	chSetting := channel.GetSetting()

	buildReq := func(ctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return nil, err
		}
		if channel != nil {
			req.Header.Set("Authorization", "Bearer "+channel.Key)
		}
		req.Header.Set("User-Agent", "new-api-funds/1.0")
		req.Header.Set("Accept", "application/json")
		return req, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	if strings.TrimSpace(chSetting.Proxy) != "" {
		client, err := service.GetHttpClientWithProxySettings(chSetting.Proxy, chSetting)
		if err != nil {
			return nil, err
		}
		req, err := buildReq(ctx)
		if err != nil {
			return nil, err
		}
		return client.Do(req)
	}

	// Respect process proxy (HTTP_PROXY/HTTPS_PROXY) first so restricted networks can resolve upstream hosts;
	// if a broken local env proxy fails, fall back to a direct connection.
	client, err := service.GetHttpClientWithProxySettings("", chSetting)
	if err != nil {
		return nil, err
	}
	req, err := buildReq(ctx)
	if err != nil {
		return nil, err
	}
	resp, doErr := client.Do(req)
	if doErr == nil {
		return resp, nil
	}
	if proxyURL, pErr := http.ProxyFromEnvironment(req); pErr == nil && proxyURL != nil {
		directCtx, directCancel := context.WithTimeout(context.Background(), timeout)
		defer directCancel()
		directReq, rErr := buildReq(directCtx)
		if rErr != nil {
			return nil, doErr
		}
		directClient := &http.Client{
			Timeout:   timeout,
			Transport: &http.Transport{Proxy: nil, ForceAttemptHTTP2: false},
		}
		if directResp, directErr := directClient.Do(directReq); directErr == nil {
			return directResp, nil
		}
	}
	return nil, doErr
}

func parseUpstreamBalanceAmount(raw json.RawMessage) (float64, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, false
	}
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := common.Unmarshal(raw, &s); err != nil {
			return 0, false
		}
		trimmed = strings.TrimSpace(s)
	}
	v, err := strconv.ParseFloat(trimmed, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, false
	}
	return v, true
}

// defaultProbeUpstreamChannelBalance probes a channel's /user/balance endpoint.
// Channels without DeepSeek-compatible balance_infos (e.g. mindra) return
// balance_supported=false, balance_cny=nil, status="unsupported" so they are
// cleanly excluded from automatic upstream reconciliation diff.
func defaultProbeUpstreamChannelBalance(channel *model.Channel) upstreamBalanceProbeResult {
	resp, err := doUpstreamBalanceRequest(channel, 10*time.Second)
	if err != nil {
		return upstreamBalanceProbeResult{Supported: false, Status: "error", Message: err.Error()}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		msg := fmt.Sprintf("upstream returned HTTP %d", resp.StatusCode)
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
			return upstreamBalanceProbeResult{
				Supported: false,
				Status:    "unsupported",
				Message:   "upstream does not support /user/balance",
			}
		}
		return upstreamBalanceProbeResult{Supported: false, Status: "error", Message: msg}
	}

	var body struct {
		BalanceInfos []struct {
			Currency     string          `json:"currency"`
			TotalBalance json.RawMessage `json:"total_balance"`
		} `json:"balance_infos"`
	}
	if err := common.DecodeJson(resp.Body, &body); err != nil || len(body.BalanceInfos) == 0 {
		return upstreamBalanceProbeResult{
			Supported: false,
			Status:    "unsupported",
			Message:   "upstream does not support /user/balance",
		}
	}

	var usdFallback float64
	hasUSD := false
	var firstValid float64
	hasFirst := false
	for _, info := range body.BalanceInfos {
		v, ok := parseUpstreamBalanceAmount(info.TotalBalance)
		if !ok {
			continue
		}
		if !hasFirst {
			firstValid = v
			hasFirst = true
		}
		if strings.EqualFold(info.Currency, "CNY") {
			rounded := math.Round(v*100) / 100
			return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &rounded, Status: "ok"}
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
		rounded := math.Round(usdFallback*rate*100) / 100
		return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &rounded, Status: "ok"}
	}
	if hasFirst {
		rounded := math.Round(firstValid*100) / 100
		return upstreamBalanceProbeResult{Supported: true, BalanceCNY: &rounded, Status: "ok"}
	}
	return upstreamBalanceProbeResult{
		Supported: false,
		Status:    "unsupported",
		Message:   "upstream does not support /user/balance",
	}
}

// GetPlatformKeys 平台 Key 列表，带各自余额与成本系数
func GetPlatformKeys(c *gin.Context) {
	var channels []model.Channel
	if err := model.DB.Order("id asc").Find(&channels).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	type item struct {
		Id               int      `json:"id"`
		Name             string   `json:"name"`
		BaseURL          string   `json:"base_url"`
		KeyMasked        string   `json:"key_masked"`
		Status           int      `json:"status"`
		CostRatio        float64  `json:"cost_ratio"`
		BalanceSupported bool     `json:"balance_supported"`
		Balance          *float64 `json:"balance"`
		BalanceStatus    string   `json:"balance_status"`
		BalanceMessage   string   `json:"balance_message"`
		Models           string   `json:"models"`
	}
	out := make([]item, 0, len(channels))
	for i := range channels {
		base := ""
		if channels[i].BaseURL != nil {
			base = *channels[i].BaseURL
		}
		probe := probeUpstreamBalanceFunc(&channels[i])
		out = append(out, item{
			Id:               channels[i].Id,
			Name:             channels[i].Name,
			BaseURL:          base,
			KeyMasked:        maskKey(channels[i].Key),
			Status:           channels[i].Status,
			CostRatio:        channels[i].GetCostRatio(),
			BalanceSupported: probe.Supported,
			Balance:          probe.BalanceCNY,
			BalanceStatus:    probe.Status,
			BalanceMessage:   probe.Message,
			Models:           channels[i].Models,
		})
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"items": out}})
}

// SavePlatformKey 新增或编辑平台 Key（支持 cost_ratio，保留显式 0.0）
func SavePlatformKey(c *gin.Context) {
	var req struct {
		Id        int      `json:"id"`
		Name      string   `json:"name"`
		BaseURL   string   `json:"base_url"`
		Key       string   `json:"key"`
		Status    int      `json:"status"`
		CostRatio *float64 `json:"cost_ratio"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Name) == "" {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if req.CostRatio != nil {
		v := *req.CostRatio
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 100 {
			c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "cost_ratio must be between 0 and 100"})
			return
		}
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
	costRatioVal := 1.0
	if req.CostRatio != nil {
		costRatioVal = *req.CostRatio
	}
	channel := model.Channel{
		Id:          req.Id,
		Name:        req.Name,
		Type:        constant.ChannelTypeDeepSeek,
		BaseURL:     &baseURL,
		Status:      req.Status,
		CostRatio:   &costRatioVal,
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
		if req.CostRatio != nil {
			updates["cost_ratio"] = *req.CostRatio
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

// AddUserQuota 已废弃：禁止无凭证直接增减余额，请使用 POST /api/user/wallet/adjust。
func AddUserQuota(c *gin.Context) {
	c.JSON(http.StatusBadRequest, gin.H{
		"success": false,
		"message": "Raw quota edit is deprecated; use /api/user/wallet/adjust",
	})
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

// GetSelfGiftRecords 当前用户的赠金流水（含有效期、已用/剩余/过期/回收明细）
func GetSelfGiftRecords(c *gin.Context) {
	userId := c.GetInt("id")
	if userId > 0 {
		_, _ = model.ReclaimExpiredGiftBatches(userId)
	}
	var rows []model.GiftRecord
	model.DB.Where("user_id = ?", userId).Order("id desc").Limit(100).Find(&rows)
	type item struct {
		Id              int     `json:"id"`
		Amount          float64 `json:"amount"`
		RemainingAmount float64 `json:"remaining_amount"`
		UsedAmount      float64 `json:"used_amount"`
		ReclaimedAmount float64 `json:"reclaimed_amount"`
		RevokedAmount   float64 `json:"revoked_amount"`
		Source          string  `json:"source"`
		CreatedAt       int64   `json:"created_at"`
		ExpiresAt       int64   `json:"expires_at"`
		Status          string  `json:"status"`
		Note            string  `json:"note"`
	}
	out := make([]item, 0, len(rows))
	now := time.Now().Unix()
	for _, r := range rows {
		status := r.Status
		if status == "active" && r.ExpiresAt > 0 && r.ExpiresAt <= now {
			status = "expired"
		}
		out = append(out, item{
			Id:              r.Id,
			Amount:          toCNY(float64(r.Amount)),
			RemainingAmount: toCNY(float64(r.RemainingQuota)),
			UsedAmount:      toCNY(float64(r.UsedQuota)),
			ReclaimedAmount: toCNY(float64(r.ReclaimedQuota)),
			RevokedAmount:   toCNY(float64(r.RevokedQuota)),
			Source:          r.Source,
			CreatedAt:       r.CreatedAt,
			ExpiresAt:       r.ExpiresAt,
			Status:          status,
			Note:            r.Note,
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
