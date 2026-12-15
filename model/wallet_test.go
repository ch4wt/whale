package model

import (
	"sync"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func createWalletTestUser(t *testing.T, role int, paidQuota int) User {
	t.Helper()
	user := User{
		Username:    "wallet-user-" + common.GetRandomString(6),
		Password:    "unused-password-hash",
		Role:        role,
		Status:      common.UserStatusEnabled,
		Group:       "default",
		AuthVersion: 1,
		Quota:       paidQuota,
		PaidQuota:   paidQuota,
		GiftQuota:   0,
		AffCode:     "wallet-aff-" + common.GetRandomString(8),
	}
	require.NoError(t, DB.Create(&user).Error)
	return user
}

func reloadWalletUser(t *testing.T, userId int) User {
	t.Helper()
	var user User
	require.NoError(t, DB.First(&user, userId).Error)
	return user
}

func assertGiftBatchConservation(t *testing.T, recordId int) GiftRecord {
	t.Helper()
	var gr GiftRecord
	require.NoError(t, DB.First(&gr, recordId).Error)
	assert.Equal(t, gr.Amount, gr.RemainingQuota+gr.UsedQuota+gr.ReclaimedQuota+gr.RevokedQuota,
		"gift batch %d conservation violated", recordId)
	return gr
}

func TestWalletFEFOConsumptionAndForceOverdraft(t *testing.T) {
	truncateTables(t)

	user := createWalletTestUser(t, common.RoleCommonUser, 500)
	// Never-expiring gift first, then 10-day gift, then 2-day gift -> FEFO must consume 2-day -> 10-day -> never-expiring -> paid.
	batchNever, err := CreditGiftQuota(user.Id, 300, 0, GiftSourceCheckin, "never expires")
	require.NoError(t, err)
	batch10d, err := CreditGiftQuota(user.Id, 200, 10, GiftSourceManualGift, "10d")
	require.NoError(t, err)
	batch2d, err := CreditGiftQuota(user.Id, 100, 2, GiftSourceSignup, "2d")
	require.NoError(t, err)

	got := reloadWalletUser(t, user.Id)
	assert.Equal(t, 500, got.PaidQuota)
	assert.Equal(t, 600, got.GiftQuota)
	assert.Equal(t, 1100, got.Quota)

	// Step 1: reserve 150 -> 100 from 2d (exhausted) + 50 from 10d (150 left)
	d1, ok, err := ReserveWalletQuota(user.Id, 150)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, 0, d1.PaidDeducted)
	assert.Equal(t, 150, d1.GiftDeducted)
	require.Len(t, d1.Batches, 2)
	assert.Equal(t, GiftBatchDeduction{GiftRecordId: batch2d.Id, Amount: 100}, d1.Batches[0])
	assert.Equal(t, GiftBatchDeduction{GiftRecordId: batch10d.Id, Amount: 50}, d1.Batches[1])

	gr2d := assertGiftBatchConservation(t, batch2d.Id)
	assert.Equal(t, GiftStatusExhausted, gr2d.Status)
	assert.Equal(t, 0, gr2d.RemainingQuota)
	assert.Equal(t, 100, gr2d.UsedQuota)

	gr10d := assertGiftBatchConservation(t, batch10d.Id)
	assert.Equal(t, GiftStatusActive, gr10d.Status)
	assert.Equal(t, 150, gr10d.RemainingQuota)
	assert.Equal(t, 50, gr10d.UsedQuota)

	// Step 2: reserve 550 -> 150 from 10d + 300 from never-expiring + 100 from paid
	d2, ok, err := ReserveWalletQuota(user.Id, 550)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, 100, d2.PaidDeducted)
	assert.Equal(t, 450, d2.GiftDeducted)
	require.Len(t, d2.Batches, 2)
	assert.Equal(t, GiftBatchDeduction{GiftRecordId: batch10d.Id, Amount: 150}, d2.Batches[0])
	assert.Equal(t, GiftBatchDeduction{GiftRecordId: batchNever.Id, Amount: 300}, d2.Batches[1])

	got = reloadWalletUser(t, user.Id)
	assert.Equal(t, 400, got.PaidQuota)
	assert.Equal(t, 0, got.GiftQuota)
	assert.Equal(t, 400, got.Quota)
	assertGiftBatchConservation(t, batch10d.Id)
	assertGiftBatchConservation(t, batchNever.Id)

	// Step 3: Reserve fails when exceeding remaining 400
	_, ok, err = ReserveWalletQuota(user.Id, 401)
	require.NoError(t, err)
	assert.False(t, ok)

	// Step 4: Force consume with overdraft -> gift stays 0, overdraft hits ONLY paid_quota
	_, err = CreditGiftQuota(user.Id, 50, 7, GiftSourceManualGift, "small gift")
	require.NoError(t, err)
	dForce, err := ConsumeWalletQuotaForce(user.Id, 500)
	require.NoError(t, err)
	assert.Equal(t, 50, dForce.GiftDeducted)
	assert.Equal(t, 450, dForce.PaidDeducted)

	got = reloadWalletUser(t, user.Id)
	assert.Equal(t, 0, got.GiftQuota, "gift_quota must never go negative on overdraft")
	assert.Equal(t, -50, got.PaidQuota)
	assert.Equal(t, -50, got.Quota)
	assert.Equal(t, got.PaidQuota+got.GiftQuota, got.Quota)
}

func TestWalletAntiLaunderingRefundAndExpiredBatch(t *testing.T) {
	truncateTables(t)

	user := createWalletTestUser(t, common.RoleCommonUser, 200)
	giftBatch, err := CreditGiftQuota(user.Id, 100, 1, GiftSourceSignup, "signup gift")
	require.NoError(t, err)

	// Deduct 180 -> 100 gift + 80 paid
	ledger, ok, err := ReserveWalletQuota(user.Id, 180)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, 100, ledger.GiftDeducted)
	assert.Equal(t, 80, ledger.PaidDeducted)

	// Partial refund 120 -> MUST refund paid first (80), then gift (40)
	paidRef, giftRef, expReclaimed, err := RefundWalletQuota(user.Id, 120, &ledger)
	require.NoError(t, err)
	assert.Equal(t, 80, paidRef)
	assert.Equal(t, 40, giftRef)
	assert.Equal(t, 0, expReclaimed)
	assert.Equal(t, 0, ledger.PaidDeducted)
	assert.Equal(t, 60, ledger.GiftDeducted)

	got := reloadWalletUser(t, user.Id)
	assert.Equal(t, 200, got.PaidQuota)
	assert.Equal(t, 40, got.GiftQuota)
	assert.Equal(t, 240, got.Quota)
	gr := assertGiftBatchConservation(t, giftBatch.Id)
	assert.Equal(t, GiftStatusActive, gr.Status)
	assert.Equal(t, 40, gr.RemainingQuota)
	assert.Equal(t, 60, gr.UsedQuota)

	// Expire the gift batch BEFORE refunding the remaining 60
	require.NoError(t, DB.Model(&GiftRecord{}).Where("id = ?", giftBatch.Id).
		Update("expires_at", common.GetTimestamp()-10).Error)

	// Refund remaining 60 -> MUST NOT credit paid_quota and MUST NOT resurrect expired gift!
	paidRef, giftRef, expReclaimed, err = RefundWalletQuota(user.Id, 60, &ledger)
	require.NoError(t, err)
	assert.Equal(t, 0, paidRef, "expired gift refund must NEVER credit paid_quota")
	assert.Equal(t, 0, giftRef, "expired gift must NEVER be resurrected")
	assert.Equal(t, 60, expReclaimed)
	assert.Equal(t, 0, ledger.Total())

	got = reloadWalletUser(t, user.Id)
	assert.Equal(t, 200, got.PaidQuota, "paid_quota must remain unchanged")
	assert.Equal(t, 0, got.GiftQuota, "remaining 40 was also reclaimed on expiry")
	assert.Equal(t, 200, got.Quota)
	gr = assertGiftBatchConservation(t, giftBatch.Id)
	assert.Equal(t, GiftStatusExpired, gr.Status)
	assert.Equal(t, 0, gr.RemainingQuota)
	assert.Equal(t, 0, gr.UsedQuota)
	assert.Equal(t, 100, gr.ReclaimedQuota)
}

func TestWalletGiftExpiryIdempotency(t *testing.T) {
	truncateTables(t)

	user := createWalletTestUser(t, common.RoleCommonUser, 50)
	expiredBatch, err := CreditGiftQuota(user.Id, 100, 1, GiftSourceManualGift, "soon expired")
	require.NoError(t, err)
	activeBatch, err := CreditGiftQuota(user.Id, 200, 30, GiftSourceManualGift, "still active")
	require.NoError(t, err)

	require.NoError(t, DB.Model(&GiftRecord{}).Where("id = ?", expiredBatch.Id).
		Update("expires_at", common.GetTimestamp()-60).Error)

	// First reclaim
	reclaimed, err := ReclaimExpiredGiftBatches(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 100, reclaimed)

	// Second reclaim -> strictly idempotent (0)
	reclaimed, err = ReclaimExpiredGiftBatches(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 0, reclaimed)

	// Batch reclaim -> strictly idempotent (0 users, 0 quota)
	users, quota, err := ReclaimAllExpiredGiftBatches(200)
	require.NoError(t, err)
	assert.Equal(t, 0, users)
	assert.Equal(t, 0, quota)

	got := reloadWalletUser(t, user.Id)
	assert.Equal(t, 50, got.PaidQuota)
	assert.Equal(t, 200, got.GiftQuota)
	assert.Equal(t, 250, got.Quota)

	grExp := assertGiftBatchConservation(t, expiredBatch.Id)
	assert.Equal(t, GiftStatusExpired, grExp.Status)
	assert.Equal(t, 100, grExp.ReclaimedQuota)
	grAct := assertGiftBatchConservation(t, activeBatch.Id)
	assert.Equal(t, GiftStatusActive, grAct.Status)
	assert.Equal(t, 200, grAct.RemainingQuota)
}

func TestApplyWalletAdjustmentAllSixTypesAndGuards(t *testing.T) {
	truncateTables(t)

	commonUser := createWalletTestUser(t, common.RoleCommonUser, 100_000)
	adminUser := createWalletTestUser(t, common.RoleAdminUser, 0)

	// 1. offline_topup -> +paid_quota
	adj1, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustOfflineTopup,
		DeltaQuota:   500_000,
		Note:         "Offline bank transfer #1",
	})
	require.NoError(t, err)
	assert.Equal(t, WalletTargetPaid, adj1.WalletTarget)
	assert.Equal(t, 100_000, adj1.PaidBefore)
	assert.Equal(t, 600_000, adj1.PaidAfter)
	assert.InDelta(t, 1.0, adj1.AmountCNY, 1e-6)

	// 2. manual_gift -> +gift_quota + GiftRecord
	adj2, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:         commonUser.Id,
		OperatorId:     adminUser.Id,
		OperatorRole:   common.RoleRootUser,
		AdjustType:     WalletAdjustManualGift,
		DeltaQuota:     250_000,
		GiftExpireDays: 7,
		Note:           "Promo gift",
	})
	require.NoError(t, err)
	assert.Equal(t, WalletTargetGift, adj2.WalletTarget)
	assert.Greater(t, adj2.GiftRecordId, 0)
	assert.Equal(t, 250_000, adj2.GiftAfter)

	// 3. cash_refund: rejects exceeding paid_quota even when paid+gift is sufficient (anti-laundering)
	_, err = ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustCashRefund,
		DeltaQuota:   700_000, // paid is 600k, total is 850k
		Note:         "Over-refund attempt",
	})
	require.ErrorIs(t, err, ErrInsufficientPaidQuota)

	adj3, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustCashRefund,
		DeltaQuota:   200_000,
		Note:         "Partial refund",
	})
	require.NoError(t, err)
	assert.Equal(t, -200_000, adj3.DeltaQuota)
	assert.Equal(t, 400_000, adj3.PaidAfter)

	// 4. revoke_gift: rejects > gift_quota; succeeds for <= gift_quota & updates GiftRecord.RevokedQuota
	_, err = ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustRevokeGift,
		DeltaQuota:   300_000,
		Note:         "Excess revoke",
	})
	require.ErrorIs(t, err, ErrInsufficientGiftQuota)

	adj4, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustRevokeGift,
		DeltaQuota:   100_000,
		Note:         "Abuse revoke",
	})
	require.NoError(t, err)
	assert.Equal(t, 150_000, adj4.GiftAfter)
	gr := assertGiftBatchConservation(t, adj2.GiftRecordId)
	assert.Equal(t, 100_000, gr.RevokedQuota)
	assert.Equal(t, 150_000, gr.RemainingQuota)

	// 5. error_correction: signed on explicit wallet_target
	_, err = ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustErrorCorrection,
		DeltaQuota:   10_000,
		Note:         "Missing target",
	})
	require.ErrorIs(t, err, ErrInvalidWalletAdjustment)

	adj5, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustErrorCorrection,
		WalletTarget: WalletTargetPaid,
		DeltaQuota:   -50_000,
		Note:         "Billing fix",
	})
	require.NoError(t, err)
	assert.Equal(t, 350_000, adj5.PaidAfter)

	// 6. internal_grant: rejected for common user, allowed for admin/root
	_, err = ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustInternalGrant,
		DeltaQuota:   100_000,
		Note:         "Should fail for common user",
	})
	require.ErrorIs(t, err, ErrInternalGrantRoleRequired)

	adj6, err := ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       adminUser.Id,
		OperatorId:   adminUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustInternalGrant,
		DeltaQuota:   1_000_000,
		Note:         "Internal testing budget",
	})
	require.NoError(t, err)
	assert.Equal(t, 1_000_000, adj6.PaidAfter)

	// Empty note rejected
	_, err = ApplyWalletAdjustment(WalletAdjustmentRequest{
		UserId:       commonUser.Id,
		OperatorRole: common.RoleRootUser,
		AdjustType:   WalletAdjustOfflineTopup,
		DeltaQuota:   100,
		Note:         "   ",
	})
	require.ErrorIs(t, err, ErrInvalidWalletAdjustment)

	// Legacy AdjustUserQuota bans mode="override"
	_, err = AdjustUserQuota(commonUser.Id, common.RoleRootUser, "override", 999)
	require.ErrorIs(t, err, ErrRawQuotaOverwriteBanned)

	// ListWalletAdjustments returns all recorded adjustments
	items, total, err := ListWalletAdjustments(commonUser.Id, "", 0, 20)
	require.NoError(t, err)
	assert.EqualValues(t, 5, total)
	assert.Len(t, items, 5)
}

func TestWalletConcurrentReserveNeverOverdraws(t *testing.T) {
	truncateTables(t)

	user := createWalletTestUser(t, common.RoleCommonUser, 50)
	giftBatch, err := CreditGiftQuota(user.Id, 50, 7, GiftSourceManualGift, "concurrent gift")
	require.NoError(t, err)

	const workers = 10
	const reserveEach = 30
	var (
		wg            sync.WaitGroup
		successCount  atomic.Int64
		totalPaidUsed atomic.Int64
		totalGiftUsed atomic.Int64
	)
	for range workers {
		wg.Go(func() {
			deduction, ok, err := ReserveWalletQuota(user.Id, reserveEach)
			if err != nil || !ok {
				return
			}
			successCount.Add(1)
			totalPaidUsed.Add(int64(deduction.PaidDeducted))
			totalGiftUsed.Add(int64(deduction.GiftDeducted))
		})
	}
	wg.Wait()

	// Balance is 100, each takes 30 -> at most 3 can succeed (90 total).
	assert.LessOrEqual(t, successCount.Load(), int64(3))
	assert.GreaterOrEqual(t, successCount.Load(), int64(1))

	got := reloadWalletUser(t, user.Id)
	assert.GreaterOrEqual(t, got.PaidQuota, 0)
	assert.GreaterOrEqual(t, got.GiftQuota, 0)
	assert.Equal(t, got.PaidQuota+got.GiftQuota, got.Quota)
	assert.Equal(t, 100-int(successCount.Load())*reserveEach, got.Quota)
	assert.Equal(t, 50-int(totalPaidUsed.Load()), got.PaidQuota)
	assert.Equal(t, 50-int(totalGiftUsed.Load()), got.GiftQuota)

	gr := assertGiftBatchConservation(t, giftBatch.Id)
	assert.Equal(t, int(totalGiftUsed.Load()), gr.UsedQuota)
}

func TestChannelCostRatioZeroPreservationAndActualCost(t *testing.T) {
	truncateTables(t)

	ch := &Channel{
		Name:   "zero-cost-channel",
		Key:    "sk-test-zero",
		Status: common.ChannelStatusEnabled,
		Models: "gpt-4",
	}
	require.NoError(t, DB.Create(ch).Error)
	assert.Equal(t, 1.0, ch.GetCostRatio(), "nil cost_ratio defaults to 1.0")
	assert.Equal(t, 1000, ComputeActualCostQuota(1000, ch.GetCostRatio()))

	// Update with explicit 0.0
	zero := 0.0
	updateZero := &Channel{Id: ch.Id, CostRatio: &zero}
	require.NoError(t, DB.Model(updateZero).Updates(updateZero).Error)

	var reloaded Channel
	require.NoError(t, DB.First(&reloaded, ch.Id).Error)
	require.NotNil(t, reloaded.CostRatio)
	assert.Equal(t, 0.0, *reloaded.CostRatio)
	assert.Equal(t, 0.0, reloaded.GetCostRatio())
	assert.Equal(t, 0, ComputeActualCostQuota(1000, reloaded.GetCostRatio()))

	// Update another field with CostRatio == nil -> explicit 0.0 must be preserved
	updateName := &Channel{Id: ch.Id, Name: "renamed-free-channel"}
	require.NoError(t, DB.Model(updateName).Updates(updateName).Error)
	require.NoError(t, DB.First(&reloaded, ch.Id).Error)
	require.NotNil(t, reloaded.CostRatio)
	assert.Equal(t, 0.0, *reloaded.CostRatio)
	assert.Equal(t, "renamed-free-channel", reloaded.Name)

	// Fractional cost ratio uses QuotaRound
	assert.Equal(t, 850, ComputeActualCostQuota(1000, 0.85))
	assert.Equal(t, 0, ComputeActualCostQuota(0, 0.85))
}
