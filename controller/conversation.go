package controller

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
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

const (
	defaultConversationSearchLimit = 30
	maxConversationSearchLimit     = 100
	searchSnippetContextRunes      = 20
)

var (
	mdCodeFencePattern   = regexp.MustCompile("(?m)^[ \t]*(?:```|~~~)[^\n]*$")
	mdInlineCodePattern  = regexp.MustCompile("`([^`]*)`")
	mdImagePattern       = regexp.MustCompile(`!\[([^\]]*)\]\([^)]*\)`)
	mdLinkPattern        = regexp.MustCompile(`\[([^\]]+)\]\([^)]*\)`)
	mdTableSepPattern    = regexp.MustCompile(`(?m)^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$`)
	mdHeadingPattern     = regexp.MustCompile(`(?m)^[ \t]*#{1,6}[ \t]+`)
	mdBlockquotePattern  = regexp.MustCompile(`(?m)^[ \t]*>[ \t]?`)
	mdHRPattern          = regexp.MustCompile(`(?m)^[ \t]*(?:[-*_][ \t]*){3,}$`)
	mdListMarkerPattern  = regexp.MustCompile(`(?m)^[ \t]*(?:[-*+]|\d+\.)[ \t]+`)
	mdStrikePattern      = regexp.MustCompile(`~~([^~]+)~~`)
	mdBoldStarPattern    = regexp.MustCompile(`\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*`)
	mdBoldUnderPattern   = regexp.MustCompile(`___([^_]+)___|__([^_]+)__`)
	mdItalicUnderPattern = regexp.MustCompile(`(^|[\s(\[{"'‘“（【])_([^\s_\n](?:[^_\n]*[^\s_\n])?)_([\s.,!?;:)\]}"'’”）】]|$)`)
)

type conversationSearchItemDTO struct {
	ConversationID string  `json:"conversation_id"`
	MessageID      *string `json:"message_id"`
	Title          string  `json:"title"`
	Snippet        string  `json:"snippet"`
	MatchType      string  `json:"match_type"`
	UpdatedAt      string  `json:"updated_at"`
}

func stripMarkdownForSnippet(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = mdCodeFencePattern.ReplaceAllString(s, "\n")
	s = mdInlineCodePattern.ReplaceAllString(s, "$1")
	s = mdImagePattern.ReplaceAllString(s, "$1")
	s = mdLinkPattern.ReplaceAllString(s, "$1")
	s = mdTableSepPattern.ReplaceAllString(s, " ")
	s = mdHeadingPattern.ReplaceAllString(s, "")
	s = mdBlockquotePattern.ReplaceAllString(s, "")
	s = mdHRPattern.ReplaceAllString(s, " ")
	s = mdListMarkerPattern.ReplaceAllString(s, "")
	s = mdStrikePattern.ReplaceAllString(s, "$1")
	s = mdBoldStarPattern.ReplaceAllString(s, "$1$2$3")
	s = mdBoldUnderPattern.ReplaceAllString(s, "$1$2")
	s = mdItalicUnderPattern.ReplaceAllString(s, "$1$2$3")
	s = strings.ReplaceAll(s, "|", " ")
	return strings.Join(strings.Fields(s), " ")
}

func findCaseInsensitiveRuneIndex(haystack []rune, needleLower []rune) int {
	if len(needleLower) == 0 || len(needleLower) > len(haystack) {
		return -1
	}
	limit := len(haystack) - len(needleLower)
	for i := 0; i <= limit; i++ {
		matched := true
		for j := range needleLower {
			if unicode.ToLower(haystack[i+j]) != needleLower[j] {
				matched = false
				break
			}
		}
		if matched {
			return i
		}
	}
	return -1
}

func extractSearchSnippet(rawText string, query string) string {
	cleaned := stripMarkdownForSnippet(rawText)
	queryRunes := []rune(query)
	for i := range queryRunes {
		queryRunes[i] = unicode.ToLower(queryRunes[i])
	}

	targetRunes := []rune(cleaned)
	matchIdx := findCaseInsensitiveRuneIndex(targetRunes, queryRunes)
	if matchIdx < 0 {
		// Fall back to whitespace-collapsed raw text if Markdown stripping removed
		// the matched syntax or URL portion.
		collapsedRaw := strings.Join(strings.Fields(rawText), " ")
		rawRunes := []rune(collapsedRaw)
		if rawIdx := findCaseInsensitiveRuneIndex(rawRunes, queryRunes); rawIdx >= 0 {
			targetRunes = rawRunes
			matchIdx = rawIdx
		}
	}

	if matchIdx < 0 {
		maxLen := searchSnippetContextRunes * 2
		if len(targetRunes) <= maxLen {
			return string(targetRunes)
		}
		return string(targetRunes[:maxLen]) + "..."
	}

	start := max(0, matchIdx-searchSnippetContextRunes)
	end := min(len(targetRunes), matchIdx+len(queryRunes)+searchSnippetContextRunes)

	var b strings.Builder
	if start > 0 {
		b.WriteString("...")
	}
	b.WriteString(string(targetRunes[start:end]))
	if end < len(targetRunes) {
		b.WriteString("...")
	}
	return b.String()
}

func SearchConversations(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	query := strings.TrimSpace(c.Query("q"))
	if query == "" {
		common.ApiSuccess(c, gin.H{"items": []conversationSearchItemDTO{}})
		return
	}

	limit := defaultConversationSearchLimit
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		if parsed, err := strconv.Atoi(rawLimit); err == nil && parsed > 0 {
			limit = min(parsed, maxConversationSearchLimit)
		}
	}

	hits, err := model.SearchConversations(c.Request.Context(), userID, query, limit)
	if err != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to search conversations"))
		return
	}

	items := make([]conversationSearchItemDTO, 0, len(hits))
	for i := range hits {
		hit := hits[i]
		var msgID *string
		snippetSource := hit.Title
		if hit.MatchType == model.ConversationSearchMatchMessage {
			id := hit.MessageID
			msgID = &id
			snippetSource = hit.Content
		}
		items = append(items, conversationSearchItemDTO{
			ConversationID: hit.ConversationID,
			MessageID:      msgID,
			Title:          hit.Title,
			Snippet:        extractSearchSnippet(snippetSource, query),
			MatchType:      hit.MatchType,
			UpdatedAt:      time.UnixMilli(hit.UpdatedAt).UTC().Format("2006-01-02T15:04:05.000Z"),
		})
	}
	common.ApiSuccess(c, gin.H{"items": items})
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

type updateConversationMessageAttachmentsRequest struct {
	Attachments json.RawMessage `json:"attachments"`
}

func UpdateConversationMessageAttachments(c *gin.Context) {
	userID, ok := requireConversationUserID(c)
	if !ok {
		return
	}
	convID := strings.TrimSpace(c.Param("id"))
	msgID := strings.TrimSpace(c.Param("messageId"))
	if convID == "" || msgID == "" {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid conversation or message ID"))
		return
	}
	var req updateConversationMessageAttachmentsRequest
	if c.Request == nil || c.Request.Body == nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid request body"))
		return
	}
	var arr []json.RawMessage
	if len(bytes.TrimSpace(req.Attachments)) == 0 || common.Unmarshal(req.Attachments, &arr) != nil || arr == nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid attachments array"))
		return
	}
	normalized := string(normalizeConversationAttachments(string(req.Attachments)))
	if err := model.UpdateConversationMessageAttachments(c.Request.Context(), convID, msgID, userID, model.LongText(normalized)); err != nil {
		if errors.Is(err, model.ErrConversationNotFound) {
			common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Conversation message not found"))
			return
		}
		common.ApiErrorStatus(c, http.StatusInternalServerError, common.NewMessage("Failed to update message attachments"))
		return
	}
	common.ApiSuccess(c, gin.H{"updated": true})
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
