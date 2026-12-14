package model

import (
	"context"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
)

var (
	ErrConversationNotFound = errors.New("conversation not found")
	ErrConversationConflict = errors.New("conversation already exists")
)

// Conversation represents a user's cloud-synced chat session.
type Conversation struct {
	ID           string `json:"id" gorm:"column:id;type:varchar(64);primaryKey"`
	UserID       int    `json:"user_id" gorm:"column:user_id;not null;index:idx_conversations_user_del_upd,priority:1"`
	Title        string `json:"title" gorm:"column:title;type:varchar(255);not null;default:''"`
	Model        string `json:"model" gorm:"column:model;type:varchar(128);not null;default:''"`
	SystemPrompt string `json:"system_prompt" gorm:"column:system_prompt;type:text"`
	IsPinned     bool   `json:"is_pinned" gorm:"column:is_pinned"`
	IsDeleted    bool   `json:"is_deleted" gorm:"column:is_deleted;not null;index:idx_conversations_user_del_upd,priority:2"`
	CreatedAt    int64  `json:"created_at" gorm:"column:created_at;type:bigint;not null;autoCreateTime:false"`
	UpdatedAt    int64  `json:"updated_at" gorm:"column:updated_at;type:bigint;not null;autoUpdateTime:false;index:idx_conversations_user_del_upd,priority:3"`
}

func (Conversation) TableName() string {
	return "conversations"
}

// ConversationMessage represents a single persisted turn message inside a conversation.
// Content and Metadata use LongText so MySQL allocates LONGTEXT (>64 KiB) while
// PostgreSQL and SQLite use TEXT, keeping AutoMigrate idempotent across all dialects.
type ConversationMessage struct {
	ID             string   `json:"id" gorm:"column:id;type:varchar(64);primaryKey"`
	ConversationID string   `json:"conversation_id" gorm:"column:conversation_id;type:varchar(64);not null;index:idx_messages_conv_created,priority:1;index:idx_messages_user_conv,priority:2"`
	UserID         int      `json:"user_id" gorm:"column:user_id;not null;index:idx_messages_user_conv,priority:1"`
	Role           string   `json:"role" gorm:"column:role;type:varchar(16);not null"`
	Content        LongText `json:"content" gorm:"column:content"`
	Attachments    string   `json:"attachments" gorm:"column:attachments;type:text"`
	Metadata       LongText `json:"metadata" gorm:"column:metadata"`
	CreatedAt      int64    `json:"created_at" gorm:"column:created_at;type:bigint;not null;autoCreateTime:false;index:idx_messages_conv_created,priority:2"`
}

func (ConversationMessage) TableName() string {
	return "messages"
}

func ListConversations(userID int, limit int) ([]Conversation, error) {
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	var items []Conversation
	err := DB.Where("user_id = ? AND is_deleted = ?", userID, false).
		Order("CASE WHEN is_pinned THEN 0 ELSE 1 END ASC, updated_at DESC, id DESC").
		Limit(limit).
		Find(&items).Error
	return items, err
}

func GetConversationByID(id string, userID int) (*Conversation, error) {
	return GetConversationByIDContext(context.Background(), id, userID)
}

func GetConversationByIDContext(ctx context.Context, id string, userID int) (*Conversation, error) {
	var conv Conversation
	err := DB.WithContext(ctx).
		Where("id = ? AND user_id = ? AND is_deleted = ?", id, userID, false).
		First(&conv).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrConversationNotFound
		}
		return nil, err
	}
	return &conv, nil
}

// CreateOrGetConversation inserts a new conversation or idempotently returns the
// existing active conversation if the same user already created that ID. If the ID
// belongs to another user or is soft-deleted, ErrConversationConflict is returned.
func CreateOrGetConversation(conv *Conversation) (*Conversation, error) {
	var existing Conversation
	err := DB.Where("id = ?", conv.ID).First(&existing).Error
	if err == nil {
		if existing.UserID != conv.UserID || existing.IsDeleted {
			return nil, ErrConversationConflict
		}
		return &existing, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}

	conv.IsDeleted = false
	if err := DB.Create(conv).Error; err != nil {
		var raced Conversation
		if findErr := DB.Where("id = ?", conv.ID).First(&raced).Error; findErr == nil {
			if raced.UserID != conv.UserID || raced.IsDeleted {
				return nil, ErrConversationConflict
			}
			return &raced, nil
		}
		return nil, err
	}
	return conv, nil
}

func UpdateConversation(id string, userID int, updates map[string]any) (*Conversation, error) {
	conv, err := GetConversationByID(id, userID)
	if err != nil {
		return nil, err
	}
	if len(updates) == 0 {
		return conv, nil
	}
	if err := DB.Model(&Conversation{}).
		Where("id = ? AND user_id = ? AND is_deleted = ?", id, userID, false).
		UpdateColumns(updates).Error; err != nil {
		return nil, err
	}
	return GetConversationByID(id, userID)
}

func SoftDeleteConversation(id string, userID int, nowMs int64) error {
	res := DB.Model(&Conversation{}).
		Where("id = ? AND user_id = ? AND is_deleted = ?", id, userID, false).
		UpdateColumns(map[string]any{
			"is_deleted": true,
			"updated_at": nowMs,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrConversationNotFound
	}
	return nil
}

func ListConversationMessages(conversationID string, userID int) ([]ConversationMessage, error) {
	var items []ConversationMessage
	err := DB.Where("conversation_id = ? AND user_id = ?", conversationID, userID).
		Order("created_at ASC, id ASC").
		Find(&items).Error
	return items, err
}

// InsertConversationMessageIfAbsent inserts msg if its ID does not exist yet.
// If a message with the same ID already exists for this (conversation_id, user_id, role),
// it returns nil without modifying the row. If the ID belongs to another user,
// conversation, or role, ErrConversationConflict is returned so unrelated data is never touched.
func InsertConversationMessageIfAbsent(ctx context.Context, msg *ConversationMessage) error {
	var existing ConversationMessage
	err := DB.WithContext(ctx).Where("id = ?", msg.ID).First(&existing).Error
	if err == nil {
		if existing.UserID == msg.UserID && existing.ConversationID == msg.ConversationID && existing.Role == msg.Role {
			return nil
		}
		return ErrConversationConflict
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if err := DB.WithContext(ctx).Create(msg).Error; err != nil {
		var raced ConversationMessage
		if findErr := DB.WithContext(ctx).Where("id = ?", msg.ID).First(&raced).Error; findErr == nil {
			if raced.UserID == msg.UserID && raced.ConversationID == msg.ConversationID && raced.Role == msg.Role {
				return nil
			}
			return ErrConversationConflict
		}
		return err
	}
	return nil
}

// UpsertConversationMessage creates a new message or updates an existing message
// owned by the same (conversation_id, user_id, role). If the ID belongs to another
// user, conversation, or role, ErrConversationConflict is returned.
func UpsertConversationMessage(ctx context.Context, msg *ConversationMessage, merge func(existing *ConversationMessage) (LongText, LongText)) error {
	var existing ConversationMessage
	err := DB.WithContext(ctx).Where("id = ?", msg.ID).First(&existing).Error
	if err == nil {
		if existing.UserID != msg.UserID || existing.ConversationID != msg.ConversationID || existing.Role != msg.Role {
			return ErrConversationConflict
		}
		content := msg.Content
		metadata := msg.Metadata
		if merge != nil {
			content, metadata = merge(&existing)
		}
		return DB.WithContext(ctx).
			Model(&ConversationMessage{}).
			Where("id = ? AND conversation_id = ? AND user_id = ? AND role = ?", msg.ID, msg.ConversationID, msg.UserID, msg.Role).
			UpdateColumns(map[string]any{
				"content":  content,
				"metadata": metadata,
			}).Error
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if err := DB.WithContext(ctx).Create(msg).Error; err != nil {
		var raced ConversationMessage
		if findErr := DB.WithContext(ctx).Where("id = ?", msg.ID).First(&raced).Error; findErr == nil {
			if raced.UserID != msg.UserID || raced.ConversationID != msg.ConversationID || raced.Role != msg.Role {
				return ErrConversationConflict
			}
			content := msg.Content
			metadata := msg.Metadata
			if merge != nil {
				content, metadata = merge(&raced)
			}
			return DB.WithContext(ctx).
				Model(&ConversationMessage{}).
				Where("id = ? AND conversation_id = ? AND user_id = ? AND role = ?", msg.ID, msg.ConversationID, msg.UserID, msg.Role).
				UpdateColumns(map[string]any{
					"content":  content,
					"metadata": metadata,
				}).Error
		}
		return err
	}
	return nil
}

// UpdateConversationMessageAttachments updates the attachments JSON for an existing
// message owned by the same (conversation_id, user_id). Returns ErrConversationNotFound
// if no matching message exists.
func UpdateConversationMessageAttachments(ctx context.Context, conversationID string, messageID string, userID int, attachments LongText) error {
	res := DB.WithContext(ctx).
		Model(&ConversationMessage{}).
		Where("id = ? AND conversation_id = ? AND user_id = ?", messageID, conversationID, userID).
		UpdateColumn("attachments", attachments)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrConversationNotFound
	}
	return nil
}

// TouchConversationAfterMessage updates updated_at and conditionally fills model
// (when currently empty) and title (strictly when title = ” so manual renames are
// never overwritten). Uses UpdateColumn to avoid GORM auto-timestamp side effects.
func TouchConversationAfterMessage(ctx context.Context, conversationID string, userID int, nowMs int64, modelName string, autoTitle string) error {
	db := DB.WithContext(ctx)
	if err := db.Model(&Conversation{}).
		Where("id = ? AND user_id = ? AND is_deleted = ?", conversationID, userID, false).
		UpdateColumn("updated_at", nowMs).Error; err != nil {
		return err
	}
	if modelName != "" {
		if err := db.Model(&Conversation{}).
			Where("id = ? AND user_id = ? AND is_deleted = ? AND model = ''", conversationID, userID, false).
			UpdateColumn("model", modelName).Error; err != nil {
			return err
		}
	}
	if autoTitle != "" {
		if err := db.Model(&Conversation{}).
			Where("id = ? AND user_id = ? AND is_deleted = ? AND title = ''", conversationID, userID, false).
			UpdateColumn("title", autoTitle).Error; err != nil {
			return err
		}
	}
	return nil
}

// ImportConversationsBatch atomically inserts imported conversations and messages for userID,
// rejecting any colliding conversation/message IDs, and optionally soft-deletes previous
// conversations owned by the same userID (never touching other users' rows).
func ImportConversationsBatch(
	ctx context.Context,
	userID int,
	convs []Conversation,
	msgs []ConversationMessage,
	deleteIDs []string,
	nowMs int64,
) error {
	return DB.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if len(convs) > 0 {
			convIDs := make([]string, 0, len(convs))
			for i := range convs {
				convs[i].UserID = userID
				convs[i].IsDeleted = false
				convIDs = append(convIDs, convs[i].ID)
			}
			var existingConvCount int64
			if err := tx.Model(&Conversation{}).Where("id IN ?", convIDs).Count(&existingConvCount).Error; err != nil {
				return err
			}
			if existingConvCount > 0 {
				return ErrConversationConflict
			}
			if err := tx.CreateInBatches(&convs, 100).Error; err != nil {
				return err
			}
		}
		if len(msgs) > 0 {
			msgIDs := make([]string, 0, len(msgs))
			for i := range msgs {
				msgs[i].UserID = userID
				msgIDs = append(msgIDs, msgs[i].ID)
			}
			for start := 0; start < len(msgIDs); start += 500 {
				end := min(start+500, len(msgIDs))
				var existingMsgCount int64
				if err := tx.Model(&ConversationMessage{}).Where("id IN ?", msgIDs[start:end]).Count(&existingMsgCount).Error; err != nil {
					return err
				}
				if existingMsgCount > 0 {
					return ErrConversationConflict
				}
			}
			if err := tx.CreateInBatches(&msgs, 100).Error; err != nil {
				return err
			}
		}
		if len(deleteIDs) > 0 {
			for start := 0; start < len(deleteIDs); start += 500 {
				end := min(start+500, len(deleteIDs))
				if err := tx.Model(&Conversation{}).
					Where("id IN ? AND user_id = ? AND is_deleted = ?", deleteIDs[start:end], userID, false).
					UpdateColumns(map[string]any{
						"is_deleted": true,
						"updated_at": nowMs,
					}).Error; err != nil {
					return err
				}
			}
		}
		return nil
	})
}

const (
	ConversationSearchMatchMessage = "message"
	ConversationSearchMatchTitle   = "title"
)

// ConversationSearchHit represents a single search hit from either a message body
// or a conversation title (when no messages in that conversation matched).
type ConversationSearchHit struct {
	ConversationID string
	MessageID      string
	Title          string
	Content        string
	MatchType      string
	UpdatedAt      int64
}

func buildConversationSearchLikePattern(query string, sqliteDialect bool) string {
	var normalized string
	if sqliteDialect {
		// SQLite's LOWER() only folds ASCII A-Z; preserve non-ASCII case so
		// non-ASCII characters match consistently against LOWER(col).
		var b strings.Builder
		b.Grow(len(query))
		for i := range len(query) {
			ch := query[i]
			if ch >= 'A' && ch <= 'Z' {
				ch += 'a' - 'A'
			}
			b.WriteByte(ch)
		}
		normalized = b.String()
	} else {
		normalized = strings.ToLower(query)
	}
	replacer := strings.NewReplacer(
		"!", "!!",
		"%", "!%",
		"_", "!_",
	)
	return "%" + replacer.Replace(normalized) + "%"
}

// SearchConversations searches all non-deleted conversations owned by userID across
// both user/assistant message contents and conversation titles. Message hits are
// returned per matching message; title-only hits are returned once per conversation
// that has no matching messages. Results are sorted newest-first and capped to limit.
func SearchConversations(ctx context.Context, userID int, query string, limit int) ([]ConversationSearchHit, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return []ConversationSearchHit{}, nil
	}
	if limit <= 0 {
		limit = 30
	} else if limit > 100 {
		limit = 100
	}

	db := DB.WithContext(ctx)
	pattern := buildConversationSearchLikePattern(query, db.Dialector.Name() == "sqlite")

	type messageHitRow struct {
		ConversationID string
		MessageID      string
		Title          string
		Content        LongText
		CreatedAt      int64
		ConvUpdatedAt  int64
	}
	var msgRows []messageHitRow
	if err := db.Table("messages AS m").
		Select("m.conversation_id AS conversation_id, m.id AS message_id, c.title AS title, m.content AS content, m.created_at AS created_at, c.updated_at AS conv_updated_at").
		Joins("INNER JOIN conversations AS c ON c.id = m.conversation_id AND c.user_id = m.user_id").
		Where("m.user_id = ? AND c.user_id = ? AND c.is_deleted = ?", userID, userID, false).
		Where("m.role IN (?, ?)", "user", "assistant").
		Where("LOWER(m.content) LIKE ? ESCAPE '!'", pattern).
		Order("m.created_at DESC, m.id DESC").
		Limit(limit).
		Scan(&msgRows).Error; err != nil {
		return nil, err
	}

	type titleHitRow struct {
		ConversationID string
		Title          string
		UpdatedAt      int64
	}
	var titleRows []titleHitRow
	if err := db.Table("conversations AS c").
		Select("c.id AS conversation_id, c.title AS title, c.updated_at AS updated_at").
		Where("c.user_id = ? AND c.is_deleted = ?", userID, false).
		Where("LOWER(c.title) LIKE ? ESCAPE '!'", pattern).
		Where(
			"NOT EXISTS (SELECT 1 FROM messages AS m WHERE m.conversation_id = c.id AND m.user_id = ? AND m.role IN (?, ?) AND LOWER(m.content) LIKE ? ESCAPE '!')",
			userID, "user", "assistant", pattern,
		).
		Order("c.updated_at DESC, c.id DESC").
		Limit(limit).
		Scan(&titleRows).Error; err != nil {
		return nil, err
	}

	hits := make([]ConversationSearchHit, 0, len(msgRows)+len(titleRows))
	for i := range msgRows {
		ts := msgRows[i].CreatedAt
		if ts <= 0 {
			ts = msgRows[i].ConvUpdatedAt
		}
		hits = append(hits, ConversationSearchHit{
			ConversationID: msgRows[i].ConversationID,
			MessageID:      msgRows[i].MessageID,
			Title:          msgRows[i].Title,
			Content:        string(msgRows[i].Content),
			MatchType:      ConversationSearchMatchMessage,
			UpdatedAt:      ts,
		})
	}
	for i := range titleRows {
		hits = append(hits, ConversationSearchHit{
			ConversationID: titleRows[i].ConversationID,
			Title:          titleRows[i].Title,
			MatchType:      ConversationSearchMatchTitle,
			UpdatedAt:      titleRows[i].UpdatedAt,
		})
	}

	slices.SortFunc(hits, func(a, b ConversationSearchHit) int {
		if a.UpdatedAt != b.UpdatedAt {
			if a.UpdatedAt > b.UpdatedAt {
				return -1
			}
			return 1
		}
		if a.MatchType != b.MatchType {
			if a.MatchType == ConversationSearchMatchMessage {
				return -1
			}
			return 1
		}
		if a.ConversationID != b.ConversationID {
			return strings.Compare(b.ConversationID, a.ConversationID)
		}
		return strings.Compare(b.MessageID, a.MessageID)
	})

	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}
