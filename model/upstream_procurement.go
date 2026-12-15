package model

import (
	"errors"
	"math"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

const (
	UpstreamProcurementStatusActive = "active"
	UpstreamProcurementStatusVoided = "voided"
)

var (
	ErrUpstreamProcurementNotFound   = errors.New("upstream procurement not found")
	ErrUpstreamProcurementNotActive  = errors.New("upstream procurement is not active")
	ErrUpstreamProcurementInvalid    = errors.New("invalid upstream procurement parameters")
	ErrUpstreamProcurementVoidReason = errors.New("void reason is required")
)

type UpstreamProcurement struct {
	Id              int     `json:"id" gorm:"primaryKey"`
	ChannelId       int     `json:"channel_id" gorm:"not null;default:0;index"`
	ProviderName    string  `json:"provider_name" gorm:"type:varchar(64);not null;default:''"`
	ActualPaidCNY   float64 `json:"actual_paid_cny" gorm:"type:decimal(14,4);not null;default:0"`
	CreditedFaceCNY float64 `json:"credited_face_cny" gorm:"type:decimal(14,4);not null;default:0"`
	ProcuredAt      int64   `json:"procured_at" gorm:"type:bigint;not null;default:0;index"`
	InvoiceRef      string  `json:"invoice_ref" gorm:"type:varchar(128);not null;default:''"`
	Note            string  `json:"note" gorm:"type:varchar(512);not null;default:''"`
	Status          string  `json:"status" gorm:"type:varchar(16);not null;default:'active';index"` // active | voided
	CreatedBy       int     `json:"created_by" gorm:"not null;default:0"`
	VoidedBy        int     `json:"voided_by" gorm:"not null;default:0"`
	VoidedAt        int64   `json:"voided_at" gorm:"type:bigint;not null;default:0"`
	VoidReason      string  `json:"void_reason" gorm:"type:varchar(255);not null;default:''"`
	CreatedAt       int64   `json:"created_at" gorm:"type:bigint;not null;default:0"`
	UpdatedAt       int64   `json:"updated_at" gorm:"type:bigint;not null;default:0"`
}

func (UpstreamProcurement) TableName() string { return "upstream_procurements" }

func normalizeUpstreamProcurementInput(p *UpstreamProcurement) error {
	if p == nil {
		return ErrUpstreamProcurementInvalid
	}
	if math.IsNaN(p.ActualPaidCNY) || math.IsInf(p.ActualPaidCNY, 0) || p.ActualPaidCNY < 0 {
		return ErrUpstreamProcurementInvalid
	}
	if math.IsNaN(p.CreditedFaceCNY) || math.IsInf(p.CreditedFaceCNY, 0) || p.CreditedFaceCNY <= 0 {
		return ErrUpstreamProcurementInvalid
	}
	if p.ChannelId < 0 {
		return ErrUpstreamProcurementInvalid
	}
	p.ProviderName = strings.TrimSpace(p.ProviderName)
	if p.ProviderName == "" && p.ChannelId > 0 {
		if ch, err := GetChannelById(p.ChannelId, false); err == nil && ch != nil {
			p.ProviderName = strings.TrimSpace(ch.Name)
		}
	}
	if p.ProviderName == "" {
		return ErrUpstreamProcurementInvalid
	}
	if len([]rune(p.ProviderName)) > 64 {
		return ErrUpstreamProcurementInvalid
	}
	p.InvoiceRef = strings.TrimSpace(p.InvoiceRef)
	if len([]rune(p.InvoiceRef)) > 128 {
		return ErrUpstreamProcurementInvalid
	}
	p.Note = strings.TrimSpace(p.Note)
	if len([]rune(p.Note)) > 512 {
		return ErrUpstreamProcurementInvalid
	}
	p.ActualPaidCNY = math.Round(p.ActualPaidCNY*1e4) / 1e4
	p.CreditedFaceCNY = math.Round(p.CreditedFaceCNY*1e4) / 1e4
	if p.ProcuredAt <= 0 {
		p.ProcuredAt = common.GetTimestamp()
	}
	return nil
}

func CreateUpstreamProcurement(p *UpstreamProcurement) error {
	if err := normalizeUpstreamProcurementInput(p); err != nil {
		return err
	}
	now := common.GetTimestamp()
	p.Status = UpstreamProcurementStatusActive
	p.VoidedBy = 0
	p.VoidedAt = 0
	p.VoidReason = ""
	p.CreatedAt = now
	p.UpdatedAt = now
	return DB.Create(p).Error
}

func GetUpstreamProcurementById(id int) (*UpstreamProcurement, error) {
	if id <= 0 {
		return nil, ErrUpstreamProcurementNotFound
	}
	var p UpstreamProcurement
	if err := DB.First(&p, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrUpstreamProcurementNotFound
		}
		return nil, err
	}
	return &p, nil
}

func UpdateUpstreamProcurement(id int, input *UpstreamProcurement) (*UpstreamProcurement, error) {
	if id <= 0 {
		return nil, ErrUpstreamProcurementNotFound
	}
	if err := normalizeUpstreamProcurementInput(input); err != nil {
		return nil, err
	}
	var updated UpstreamProcurement
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).First(&updated, "id = ?", id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrUpstreamProcurementNotFound
			}
			return err
		}
		if updated.Status != UpstreamProcurementStatusActive {
			return ErrUpstreamProcurementNotActive
		}
		now := common.GetTimestamp()
		updates := map[string]any{
			"channel_id":        input.ChannelId,
			"provider_name":     input.ProviderName,
			"actual_paid_cny":   input.ActualPaidCNY,
			"credited_face_cny": input.CreditedFaceCNY,
			"procured_at":       input.ProcuredAt,
			"invoice_ref":       input.InvoiceRef,
			"note":              input.Note,
			"updated_at":        now,
		}
		if err := tx.Model(&UpstreamProcurement{}).Where("id = ? AND status = ?", id, UpstreamProcurementStatusActive).Updates(updates).Error; err != nil {
			return err
		}
		updated.ChannelId = input.ChannelId
		updated.ProviderName = input.ProviderName
		updated.ActualPaidCNY = input.ActualPaidCNY
		updated.CreditedFaceCNY = input.CreditedFaceCNY
		updated.ProcuredAt = input.ProcuredAt
		updated.InvoiceRef = input.InvoiceRef
		updated.Note = input.Note
		updated.UpdatedAt = now
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &updated, nil
}

// VoidUpstreamProcurement marks an active procurement as voided with a mandatory reason.
// Procurement rows are never hard-deleted so financial audit trails remain immutable.
func VoidUpstreamProcurement(id int, operatorId int, reason string) (*UpstreamProcurement, error) {
	if id <= 0 {
		return nil, ErrUpstreamProcurementNotFound
	}
	trimmedReason := strings.TrimSpace(reason)
	if trimmedReason == "" || len([]rune(trimmedReason)) > 255 {
		return nil, ErrUpstreamProcurementVoidReason
	}
	var existing UpstreamProcurement
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).First(&existing, "id = ?", id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrUpstreamProcurementNotFound
			}
			return err
		}
		if existing.Status != UpstreamProcurementStatusActive {
			return ErrUpstreamProcurementNotActive
		}
		now := common.GetTimestamp()
		res := tx.Model(&UpstreamProcurement{}).
			Where("id = ? AND status = ?", id, UpstreamProcurementStatusActive).
			Updates(map[string]any{
				"status":      UpstreamProcurementStatusVoided,
				"voided_by":   operatorId,
				"voided_at":   now,
				"void_reason": trimmedReason,
				"updated_at":  now,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrUpstreamProcurementNotActive
		}
		existing.Status = UpstreamProcurementStatusVoided
		existing.VoidedBy = operatorId
		existing.VoidedAt = now
		existing.VoidReason = trimmedReason
		existing.UpdatedAt = now
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &existing, nil
}

func ListUpstreamProcurements(channelId int, status string, startIdx int, limit int) (items []UpstreamProcurement, total int64, activeActualPaidCNY float64, activeCreditedFaceCNY float64, err error) {
	if DB == nil {
		return []UpstreamProcurement{}, 0, 0, 0, nil
	}
	query := DB.Model(&UpstreamProcurement{})
	if channelId > 0 {
		query = query.Where("channel_id = ?", channelId)
	}
	switch strings.ToLower(strings.TrimSpace(status)) {
	case UpstreamProcurementStatusActive:
		query = query.Where("status = ?", UpstreamProcurementStatusActive)
	case UpstreamProcurementStatusVoided:
		query = query.Where("status = ?", UpstreamProcurementStatusVoided)
	}

	if err = query.Count(&total).Error; err != nil {
		return nil, 0, 0, 0, err
	}
	if limit <= 0 {
		limit = 20
	}
	if startIdx < 0 {
		startIdx = 0
	}
	if err = query.Order("procured_at desc, id desc").Offset(startIdx).Limit(limit).Find(&items).Error; err != nil {
		return nil, 0, 0, 0, err
	}
	if items == nil {
		items = []UpstreamProcurement{}
	}

	var sumRow struct {
		ActualPaid   float64 `gorm:"column:actual_paid"`
		CreditedFace float64 `gorm:"column:credited_face"`
	}
	sumQuery := DB.Model(&UpstreamProcurement{}).
		Select("COALESCE(SUM(actual_paid_cny), 0) AS actual_paid, COALESCE(SUM(credited_face_cny), 0) AS credited_face").
		Where("status = ?", UpstreamProcurementStatusActive)
	if channelId > 0 {
		sumQuery = sumQuery.Where("channel_id = ?", channelId)
	}
	if err = sumQuery.Scan(&sumRow).Error; err != nil {
		return nil, 0, 0, 0, err
	}
	activeActualPaidCNY = math.Round(sumRow.ActualPaid*100) / 100
	activeCreditedFaceCNY = math.Round(sumRow.CreditedFace*100) / 100
	return items, total, activeActualPaidCNY, activeCreditedFaceCNY, nil
}

func GetActiveUpstreamProcurementTotals() (actualPaidCNY float64, creditedFaceCNY float64, err error) {
	if DB == nil {
		return 0, 0, nil
	}
	var sumRow struct {
		ActualPaid   float64 `gorm:"column:actual_paid"`
		CreditedFace float64 `gorm:"column:credited_face"`
	}
	if err = DB.Model(&UpstreamProcurement{}).
		Select("COALESCE(SUM(actual_paid_cny), 0) AS actual_paid, COALESCE(SUM(credited_face_cny), 0) AS credited_face").
		Where("status = ?", UpstreamProcurementStatusActive).
		Scan(&sumRow).Error; err != nil {
		return 0, 0, err
	}
	return math.Round(sumRow.ActualPaid*100) / 100, math.Round(sumRow.CreditedFace*100) / 100, nil
}

func GetActiveUpstreamProcurementFaceByChannels(channelIds []int, includeUnassigned bool) (float64, error) {
	if DB == nil {
		return 0, nil
	}
	if len(channelIds) == 0 && !includeUnassigned {
		return 0, nil
	}
	var sumRow struct {
		CreditedFace float64 `gorm:"column:credited_face"`
	}
	query := DB.Model(&UpstreamProcurement{}).
		Select("COALESCE(SUM(credited_face_cny), 0) AS credited_face").
		Where("status = ?", UpstreamProcurementStatusActive)
	switch {
	case len(channelIds) > 0 && includeUnassigned:
		query = query.Where("channel_id IN ? OR channel_id = 0", channelIds)
	case len(channelIds) > 0:
		query = query.Where("channel_id IN ?", channelIds)
	default:
		query = query.Where("channel_id = 0")
	}
	if err := query.Scan(&sumRow).Error; err != nil {
		return 0, err
	}
	return math.Round(sumRow.CreditedFace*100) / 100, nil
}
