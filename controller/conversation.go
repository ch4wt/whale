package controller

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

var conversationIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type conversationDTO struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Model        string `json:"model"`
	SystemPrompt string `json:"system_prompt"`
	IsPinned     bool   `json:"is_pinned"`
	CreatedAt    int64  `json:"created_at"`
	UpdatedAt    int64  `json:"updated_at"`
}

type conversationMessageDTO struct {
	ID             string          `json:"id"`
	ConversationID string          `json:"conversation_id"`
	Role           string          `json:"role"`
	Content        string          `json:"content"`
	Attachments    json.RawMessage `json:"attachments"`
	Metadata       json.RawMessage `json:"metadata"`
	CreatedAt      int64           `json:"created_at"`
}

type createConversationRequest struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Model        string `json:"model"`
	SystemPrompt string `json:"system_prompt"`
	IsPinned     bool   `json:"is_pinned"`
}

type updateConversationRequest struct {
	Title        *string `json:"title"`
	Model        *string `json:"model"`
	SystemPrompt *string `json:"system_prompt"`
	IsPinned     *bool   `json:"is_pinned"`
}

func toConversationDTO(conv *model.Conversation) conversationDTO {
	return conversationDTO{
		ID:           conv.ID,
		Title:        conv.Title,
		Model:        conv.Model,
		SystemPrompt: conv.SystemPrompt,
		IsPinned:     conv.IsPinned,
		CreatedAt:    conv.CreatedAt,
		UpdatedAt:    conv.UpdatedAt,
	}
}

func toConversationMessageDTO(msg *model.ConversationMessage) conversationMessageDTO {
	return conversationMessageDTO{
		ID:             msg.ID,
		ConversationID: msg.ConversationID,
		Role:           msg.Role,
		Content:        string(msg.Content),
		Attachments:    normalizeConversationAttachments(msg.Attachments),
		Metadata:       normalizeConversationMetadata(string(msg.Metadata)),
		CreatedAt:      msg.CreatedAt,
	}
}

func normalizeConversationAttachments(raw string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return json.RawMessage("[]")
	}
	var arr []json.RawMessage
	if err := common.Unmarshal([]byte(trimmed), &arr); err != nil || arr == nil {
		return json.RawMessage("[]")
	}
	return json.RawMessage(trimmed)
}

func normalizeConversationMetadata(raw string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage("null")
	}
	var obj map[string]json.RawMessage
	if err := common.Unmarshal([]byte(trimmed), &obj); err != nil || obj == nil {
		return json.RawMessage("null")
	}
	return json.RawMessage(trimmed)
}

func truncateConversationRunes(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	return string([]rune(s)[:maxRunes])
}

func requireConversationUserID(c *gin.Context) (int, bool) {
	userID := c.GetInt("id")
	if userID <= 0 {
		common.ApiErrorStatus(c, http.StatusUnauthorized, common.NewMessage("Unauthorized"))
		return 0, false
	}
	return userID, true
}

func ListConversations(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	convs, err := model.ListConversations(userID, 100)
	if err != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to load conversations"))
		return
	}
	items := make([]conversationDTO, 0, len(convs))
	for i := range convs {
		items = append(items, toConversationDTO(&convs[i]))
	}
	common.ApiSuccess(c, gin.H{"items": items})
}

func GetConversationMessages(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	id := strings.TrimSpace(c.Param("id"))
	if id == "" {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation ID"))
		return
	}
	conv, err := model.GetConversationByID(id, userID)
	if err != nil {
		if errors.Is(err, model.ErrConversationNotFound) {
			common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Conversation not found"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to load conversation"))
		return
	}
	msgs, err := model.ListConversationMessages(id, userID)
	if err != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to load messages"))
		return
	}
	items := make([]conversationMessageDTO, 0, len(msgs))
	for i := range msgs {
		items = append(items, toConversationMessageDTO(&msgs[i]))
	}
	common.ApiSuccess(c, gin.H{
		"conversation": toConversationDTO(conv),
		"items":        items,
	})
}

func CreateConversation(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	var req createConversationRequest
	if c.Request != nil && c.Request.Body != nil {
		if err := common.DecodeJson(c.Request.Body, &req); err != nil && !errors.Is(err, io.EOF) {
			common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
			return
		}
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		id = uuid.NewString()
	} else if !conversationIDPattern.MatchString(id) {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation ID"))
		return
	}

	nowMs := time.Now().UnixMilli()
	conv, err := model.CreateOrGetConversation(&model.Conversation{
		ID:           id,
		UserID:       userID,
		Title:        truncateConversationRunes(req.Title, 255),
		Model:        truncateConversationRunes(req.Model, 128),
		SystemPrompt: req.SystemPrompt,
		IsPinned:     req.IsPinned,
		IsDeleted:    false,
		CreatedAt:    nowMs,
		UpdatedAt:    nowMs,
	})
	if err != nil {
		if errors.Is(err, model.ErrConversationConflict) {
			common.ApiErrorStatus(c, http.StatusConflict, common.NewMessage("Conversation already exists"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to create conversation"))
		return
	}
	common.ApiSuccess(c, toConversationDTO(conv))
}

func UpdateConversation(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	id := strings.TrimSpace(c.Param("id"))
	if id == "" {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation ID"))
		return
	}
	var req updateConversationRequest
	if c.Request == nil || c.Request.Body == nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}

	updates := make(map[string]any, 4)
	if req.Title != nil {
		updates["title"] = truncateConversationRunes(*req.Title, 255)
	}
	if req.Model != nil {
		updates["model"] = truncateConversationRunes(*req.Model, 128)
	}
	if req.SystemPrompt != nil {
		updates["system_prompt"] = *req.SystemPrompt
	}
	if req.IsPinned != nil {
		updates["is_pinned"] = *req.IsPinned
	}

	conv, err := model.UpdateConversation(id, userID, updates)
	if err != nil {
		if errors.Is(err, model.ErrConversationNotFound) {
			common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Conversation not found"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to update conversation"))
		return
	}
	common.ApiSuccess(c, toConversationDTO(conv))
}

func DeleteConversation(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	id := strings.TrimSpace(c.Param("id"))
	if id == "" {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation ID"))
		return
	}
	if err := model.SoftDeleteConversation(id, userID, time.Now().UnixMilli()); err != nil {
		if errors.Is(err, model.ErrConversationNotFound) {
			common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Conversation not found"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to delete conversation"))
		return
	}
	common.ApiSuccess(c, gin.H{
		"id":      id,
		"deleted": true,
	})
}

const (
	maxImportConversationsPerBatch = 50
	maxImportMessagesPerConv       = 2000
)

type importMessageRequest struct {
	ID          string          `json:"id"`
	Role        string          `json:"role"`
	Content     string          `json:"content"`
	Attachments json.RawMessage `json:"attachments"`
	Metadata    json.RawMessage `json:"metadata"`
	CreatedAt   int64           `json:"created_at"`
}

type importConversationRequest struct {
	ID           string                 `json:"id"`
	Title        string                 `json:"title"`
	Model        string                 `json:"model"`
	SystemPrompt string                 `json:"system_prompt"`
	IsPinned     bool                   `json:"is_pinned"`
	CreatedAt    int64                  `json:"created_at"`
	UpdatedAt    int64                  `json:"updated_at"`
	Messages     []importMessageRequest `json:"messages"`
}

type importConversationsBatchRequest struct {
	Conversations []importConversationRequest `json:"conversations"`
	DeleteIDs     []string                    `json:"delete_ids"`
}

func ImportConversations(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	if c.Request == nil || c.Request.Body == nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}
	var req importConversationsBatchRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}
	if len(req.Conversations) > maxImportConversationsPerBatch {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Too many conversations in one import batch"))
		return
	}

	nowMs := time.Now().UnixMilli()
	convs := make([]model.Conversation, 0, len(req.Conversations))
	msgs := make([]model.ConversationMessage, 0, len(req.Conversations)*4)
	seenConvIDs := make(map[string]struct{}, len(req.Conversations))
	seenMsgIDs := make(map[string]struct{})

	for _, item := range req.Conversations {
		convID := strings.TrimSpace(item.ID)
		if convID == "" {
			convID = uuid.NewString()
		} else if !conversationIDPattern.MatchString(convID) {
			common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation ID"))
			return
		}
		if _, dup := seenConvIDs[convID]; dup {
			common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Duplicate conversation ID in import batch"))
			return
		}
		seenConvIDs[convID] = struct{}{}

		if len(item.Messages) > maxImportMessagesPerConv {
			common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Too many messages in imported conversation"))
			return
		}

		createdAt := item.CreatedAt
		if createdAt <= 0 {
			createdAt = nowMs
		}
		updatedAt := item.UpdatedAt
		if updatedAt <= 0 {
			updatedAt = createdAt
		}
		convs = append(convs, model.Conversation{
			ID:           convID,
			UserID:       userID,
			Title:        truncateConversationRunes(item.Title, 255),
			Model:        truncateConversationRunes(item.Model, 128),
			SystemPrompt: item.SystemPrompt,
			IsPinned:     item.IsPinned,
			IsDeleted:    false,
			CreatedAt:    createdAt,
			UpdatedAt:    updatedAt,
		})

		for _, m := range item.Messages {
			msgID := strings.TrimSpace(m.ID)
			if msgID == "" {
				msgID = uuid.NewString()
			} else if !conversationIDPattern.MatchString(msgID) {
				common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid message ID"))
				return
			}
			if _, dup := seenMsgIDs[msgID]; dup {
				common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Duplicate message ID in import batch"))
				return
			}
			seenMsgIDs[msgID] = struct{}{}

			role := strings.TrimSpace(m.Role)
			if role != "user" && role != "assistant" && role != "system" {
				common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid message role"))
				return
			}

			attachmentsStr := ""
			if len(m.Attachments) > 0 {
				var arr []json.RawMessage
				if err := common.Unmarshal(m.Attachments, &arr); err == nil && len(arr) > 0 {
					if encoded, err := common.Marshal(arr); err == nil {
						attachmentsStr = string(encoded)
					}
				}
			}

			metadataStr := ""
			if len(m.Metadata) > 0 {
				var obj map[string]json.RawMessage
				if err := common.Unmarshal(m.Metadata, &obj); err == nil && len(obj) > 0 {
					if encoded, err := common.Marshal(obj); err == nil {
						metadataStr = string(encoded)
					}
				}
			}

			msgCreatedAt := m.CreatedAt
			if msgCreatedAt <= 0 {
				msgCreatedAt = createdAt
			}
			msgs = append(msgs, model.ConversationMessage{
				ID:             msgID,
				ConversationID: convID,
				UserID:         userID,
				Role:           role,
				Content:        model.LongText(m.Content),
				Attachments:    attachmentsStr,
				Metadata:       model.LongText(metadataStr),
				CreatedAt:      msgCreatedAt,
			})
		}
	}

	deleteIDs := make([]string, 0, len(req.DeleteIDs))
	for _, rawID := range req.DeleteIDs {
		id := strings.TrimSpace(rawID)
		if id != "" && conversationIDPattern.MatchString(id) {
			deleteIDs = append(deleteIDs, id)
		}
	}

	if err := model.ImportConversationsBatch(c.Request.Context(), userID, convs, msgs, deleteIDs, nowMs); err != nil {
		if errors.Is(err, model.ErrConversationConflict) {
			common.ApiErrorStatus(c, http.StatusConflict, common.NewMessage("Conversation or message ID already exists"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to import conversations"))
		return
	}

	dtos := make([]conversationDTO, 0, len(convs))
	for i := range convs {
		dtos = append(dtos, toConversationDTO(&convs[i]))
	}
	common.ApiSuccess(c, gin.H{
		"imported": len(dtos),
		"items":    dtos,
	})
}
