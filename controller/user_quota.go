package controller

import (
	"errors"
	"net/http"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func manageUserQuota(c *gin.Context, req ManageRequest) {
	action := "generic"
	params := model.AuditFields{
		"target_user_id":  req.Id,
		"mode":            req.Mode,
		"adjust_type":     req.AdjustType,
		"wallet_target":   req.WalletTarget,
		"requested_quota": req.Value,
	}
	switch req.Mode {
	case "add":
		action = "user.quota_add"
	case "subtract":
		action = "user.quota_subtract"
	case "override":
		action = "user.quota_override"
	default:
		params["action"] = "add_quota"
		params["method"] = c.Request.Method
		params["route"] = c.FullPath()
	}
	success := false
	defer func() {
		content := auditContentEN(action, params)
		if !success {
			// Failed requests have no committed balance changes to render.
			content = "Failed user quota adjustment"
		}
		model.RecordOperationAuditLog(c.GetInt("id"), c.GetInt("role"), content, c.ClientIP(), action, params,
			auditOperatorInfo(c), &model.AuditRequestInfo{
				Method: c.Request.Method, Route: c.FullPath(), Status: c.Writer.Status(), Success: success,
			}, c)
		markAuditLogged(c)
	}()

	if req.Mode == "override" {
		params["failure_reason"] = "raw_quota_overwrite_banned"
		c.JSON(http.StatusBadRequest, gin.H{
			"success": false,
			"message": model.ErrRawQuotaOverwriteBanned.Error(),
		})
		return
	}

	adjustType := strings.TrimSpace(req.AdjustType)
	note := strings.TrimSpace(req.Note)
	if adjustType == "" || note == "" {
		params["failure_reason"] = "missing_adjust_type_or_note"
		c.JSON(http.StatusBadRequest, gin.H{
			"success": false,
			"message": "adjust_type and note are required; use /api/user/wallet/adjust",
		})
		return
	}

	deltaQuota := req.Value
	if req.Mode == "subtract" && (adjustType == model.WalletAdjustErrorCorrection || adjustType == model.WalletAdjustInternalGrant) && deltaQuota > 0 {
		deltaQuota = -deltaQuota
	}

	adj, err := model.ApplyWalletAdjustment(model.WalletAdjustmentRequest{
		UserId:         req.Id,
		OperatorId:     c.GetInt("id"),
		OperatorRole:   c.GetInt("role"),
		AdjustType:     adjustType,
		WalletTarget:   strings.TrimSpace(req.WalletTarget),
		DeltaQuota:     deltaQuota,
		GiftExpireDays: req.GiftExpireDays,
		Note:           note,
		RequestIp:      c.ClientIP(),
	})
	if err != nil {
		switch {
		case errors.Is(err, model.ErrInvalidWalletAdjustment),
			errors.Is(err, model.ErrInsufficientPaidQuota),
			errors.Is(err, model.ErrInsufficientGiftQuota),
			errors.Is(err, model.ErrInternalGrantRoleRequired):
			params["failure_reason"] = "invalid_parameters"
			c.JSON(http.StatusBadRequest, gin.H{
				"success": false,
				"message": err.Error(),
			})
		case errors.Is(err, model.ErrUserQuotaPermission):
			params["failure_reason"] = "permission_denied"
			common.ApiErrorT(c, "No permission to update users of same or higher permission level")
		case errors.Is(err, gorm.ErrRecordNotFound):
			params["failure_reason"] = "target_not_found"
			common.ApiErrorT(c, "User does not exist")
		case errors.Is(err, model.ErrWalletQuotaLimitExceeded):
			params["failure_reason"] = "quota_limit_exceeded"
			common.ApiError(c, err)
		default:
			params["failure_reason"] = "database_error"
			common.ApiError(c, err)
		}
		return
	}

	username, _ := model.GetUsernameById(adj.UserId, true)
	params["target_username"] = username
	params["from"] = adj.PaidBefore + adj.GiftBefore
	params["to"] = adj.PaidAfter + adj.GiftAfter
	params["quota"] = adj.DeltaQuota
	params["note"] = adj.Note
	success = true
	operation := model.AuditOperation{Action: action, Params: params}
	model.RecordLogWithAdminInfo(adj.UserId, model.LogTypeTopup,
		auditContentEN(action, params), auditOperatorInfo(c), &operation, c)
	c.JSON(http.StatusOK, gin.H{"success": true, "message": "", "data": adj})
}
