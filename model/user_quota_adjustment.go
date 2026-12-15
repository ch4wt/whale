package model

import (
	"errors"

	"github.com/QuantumNous/new-api/common"
)

var (
	ErrInvalidUserQuotaAdjustment = errors.New("invalid user quota adjustment")
	ErrUserQuotaPermission        = errors.New("cannot adjust quota for this user role")
)

// UserQuotaAdjustment is the immutable database snapshot of a committed manual
// adjustment.
type UserQuotaAdjustment struct {
	UserID   int
	Username string
	Before   int
	After    int
}

// AdjustUserQuota is a legacy wrapper that bans mode="override" and delegates
// delta adjustments to ApplyWalletAdjustment on the paid wallet.
func AdjustUserQuota(userID, operatorRole int, mode string, value int) (*UserQuotaAdjustment, error) {
	if mode == "override" {
		return nil, ErrRawQuotaOverwriteBanned
	}
	if userID <= 0 || (mode != "add" && mode != "subtract") || value <= 0 {
		return nil, ErrInvalidUserQuotaAdjustment
	}
	if value > common.MaxWalletQuota {
		return nil, ErrWalletQuotaLimitExceeded
	}
	signedDelta := value
	if mode == "subtract" {
		signedDelta = -value
	}
	adj, username, err := applyWalletAdjustmentWithUsername(WalletAdjustmentRequest{
		UserId:       userID,
		OperatorRole: operatorRole,
		AdjustType:   WalletAdjustErrorCorrection,
		WalletTarget: WalletTargetPaid,
		DeltaQuota:   signedDelta,
		Note:         "Legacy manage quota adjustment",
	})
	if err != nil {
		return nil, err
	}
	return &UserQuotaAdjustment{
		UserID:   userID,
		Username: username,
		Before:   adj.PaidBefore + adj.GiftBefore,
		After:    adj.PaidAfter + adj.GiftAfter,
	}, nil
}
