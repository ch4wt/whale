package service

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"

	"github.com/bytedance/gopkg/util/gopool"
)

const (
	giftExpiryTickInterval = 5 * time.Minute
	giftExpiryBatchSize    = 200
)

var (
	giftExpiryOnce    sync.Once
	giftExpiryRunning atomic.Bool
)

// StartGiftExpiryReclaimTask runs a master-only periodic ticker every 5 minutes
// to reclaim expired gift batches in bounded batches of 200 users.
func StartGiftExpiryReclaimTask() {
	giftExpiryOnce.Do(func() {
		if !common.IsMasterNode {
			return
		}
		gopool.Go(func() {
			logger.LogInfo(context.Background(), common.LogText("gift expiry reclaim task started: tick=%s", giftExpiryTickInterval))
			ticker := time.NewTicker(giftExpiryTickInterval)
			defer ticker.Stop()

			runGiftExpiryReclaimOnce()
			for range ticker.C {
				runGiftExpiryReclaimOnce()
			}
		})
	})
}

func runGiftExpiryReclaimOnce() {
	if !giftExpiryRunning.CompareAndSwap(false, true) {
		return
	}
	defer giftExpiryRunning.Store(false)

	ctx := context.Background()
	totalUsers := 0
	totalQuota := 0
	for {
		users, quota, err := model.ReclaimAllExpiredGiftBatches(giftExpiryBatchSize)
		if err != nil {
			logger.LogWarn(ctx, common.LogText("gift expiry reclaim task failed: %v", err))
			return
		}
		if users == 0 {
			break
		}
		totalUsers += users
		totalQuota += quota
		if users < giftExpiryBatchSize {
			break
		}
	}
	if totalUsers > 0 || totalQuota > 0 {
		logger.LogInfo(ctx, common.LogText("gift expiry reclaim completed: users=%d quota=%d", totalUsers, totalQuota))
	}
}
