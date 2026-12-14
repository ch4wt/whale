package controller

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupConversationTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB := model.DB
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&model.Conversation{}, &model.ConversationMessage{}))
	// Verify repeated AutoMigrate is idempotent.
	require.NoError(t, db.AutoMigrate(&model.Conversation{}, &model.ConversationMessage{}))
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
	})
	return db
}

func newConversationTestRouter(userID int) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	group := r.Group("/api/conversations")
	group.Use(func(c *gin.Context) {
		if userID > 0 {
			c.Set("id", userID)
		}
		c.Next()
	})
	group.GET("", ListConversations)
	group.GET("/search", SearchConversations)
	group.POST("", CreateConversation)
	group.POST("/import", ImportConversations)
	group.GET("/:id/messages", GetConversationMessages)
	group.PUT("/:id/messages/:messageId/attachments", UpdateConversationMessageAttachments)
	group.PATCH("/:id", UpdateConversation)
	group.DELETE("/:id", DeleteConversation)
	return r
}

func performJSONRequest(t *testing.T, router *gin.Engine, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		raw, err := common.Marshal(body)
		require.NoError(t, err)
		buf.Write(raw)
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func TestConversationCRUDAndEmptyShapes(t *testing.T) {
	setupConversationTestDB(t)
	router := newConversationTestRouter(101)

	// Empty list returns items: [] (never null).
	rec := performJSONRequest(t, router, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"items":[]`)

	// Invalid ID rejected with 400.
	rec = performJSONRequest(t, router, http.MethodPost, "/api/conversations", map[string]any{
		"id": "invalid id/with spaces",
	})
	assert.Equal(t, http.StatusBadRequest, rec.Code)

	// Create conversation with explicit ID.
	convID := "11111111-1111-4111-8111-111111111111"
	rec = performJSONRequest(t, router, http.MethodPost, "/api/conversations", map[string]any{
		"id":            convID,
		"title":         "  Initial Title  ",
		"model":         "deepseek-v4-pro",
		"system_prompt": "Be concise.",
	})
	require.Equal(t, http.StatusOK, rec.Code)
	var createResp struct {
		Success bool            `json:"success"`
		Data    conversationDTO `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &createResp))
	require.True(t, createResp.Success)
	assert.Equal(t, convID, createResp.Data.ID)
	assert.Equal(t, "Initial Title", createResp.Data.Title)
	assert.Equal(t, "deepseek-v4-pro", createResp.Data.Model)
	assert.Equal(t, "Be concise.", createResp.Data.SystemPrompt)
	assert.GreaterOrEqual(t, createResp.Data.CreatedAt, int64(1_000_000_000_000), "created_at must be Unix ms")
	assert.Equal(t, createResp.Data.CreatedAt, createResp.Data.UpdatedAt)

	// Idempotent POST for same user returns 200 with existing conversation.
	rec = performJSONRequest(t, router, http.MethodPost, "/api/conversations", map[string]any{
		"id":    convID,
		"title": "Different Title Ignored",
	})
	require.Equal(t, http.StatusOK, rec.Code)
	var idempResp struct {
		Success bool            `json:"success"`
		Data    conversationDTO `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &idempResp))
	assert.Equal(t, "Initial Title", idempResp.Data.Title)

	// Empty messages list returns items: [].
	rec = performJSONRequest(t, router, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"items":[]`)

	// PATCH rename updates title without bumping updated_at.
	originalUpdatedAt := createResp.Data.UpdatedAt
	rec = performJSONRequest(t, router, http.MethodPatch, "/api/conversations/"+convID, map[string]any{
		"title": "Renamed Title",
	})
	require.Equal(t, http.StatusOK, rec.Code)
	var patchResp struct {
		Success bool            `json:"success"`
		Data    conversationDTO `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &patchResp))
	assert.Equal(t, "Renamed Title", patchResp.Data.Title)
	assert.Equal(t, originalUpdatedAt, patchResp.Data.UpdatedAt)
	assert.GreaterOrEqual(t, patchResp.Data.UpdatedAt, int64(1_000_000_000_000), "updated_at must remain Unix ms after rename")

	// DELETE soft-deletes and hides conversation.
	rec = performJSONRequest(t, router, http.MethodDelete, "/api/conversations/"+convID, nil)
	require.Equal(t, http.StatusOK, rec.Code)
	var delResp struct {
		Success bool `json:"success"`
		Data    struct {
			ID      string `json:"id"`
			Deleted bool   `json:"deleted"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &delResp))
	assert.True(t, delResp.Success)
	assert.Equal(t, convID, delResp.Data.ID)
	assert.True(t, delResp.Data.Deleted)

	// Deleted conversation is hidden from list, messages, patch, delete, and cannot be recreated with same ID.
	rec = performJSONRequest(t, router, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"items":[]`)

	rec = performJSONRequest(t, router, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, router, http.MethodPatch, "/api/conversations/"+convID, map[string]any{"title": "Nope"})
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, router, http.MethodDelete, "/api/conversations/"+convID, nil)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, router, http.MethodPost, "/api/conversations", map[string]any{"id": convID})
	assert.Equal(t, http.StatusConflict, rec.Code)
}

func TestConversationCrossUserIDORIsolation(t *testing.T) {
	setupConversationTestDB(t)
	routerA := newConversationTestRouter(1)
	routerB := newConversationTestRouter(2)

	convID := "22222222-2222-4222-8222-222222222222"
	rec := performJSONRequest(t, routerA, http.MethodPost, "/api/conversations", map[string]any{
		"id":    convID,
		"title": "Secret A",
	})
	require.Equal(t, http.StatusOK, rec.Code)

	// User B cannot list, read, rename, delete, or collide with User A's conversation.
	rec = performJSONRequest(t, routerB, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.NotContains(t, rec.Body.String(), convID)

	rec = performJSONRequest(t, routerB, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, routerB, http.MethodPatch, "/api/conversations/"+convID, map[string]any{"title": "Hijacked"})
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, routerB, http.MethodDelete, "/api/conversations/"+convID, nil)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	rec = performJSONRequest(t, routerB, http.MethodPost, "/api/conversations", map[string]any{"id": convID})
	assert.Equal(t, http.StatusConflict, rec.Code)

	// User B cannot inject SSE messages into User A's conversation via X-Conversation-Id.
	gin.SetMode(gin.TestMode)
	relayRouter := gin.New()
	relayCalled := false
	relayRouter.POST("/v1/messages", func(c *gin.Context) {
		c.Set("id", 2)
		c.Next()
	}, middleware.ConversationSync(), func(c *gin.Context) {
		relayCalled = true
		c.Status(http.StatusOK)
	})

	req := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"hijack"}]}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Conversation-Id", convID)
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.False(t, relayCalled, "relay handler must not execute when conversation ownership check fails")

	// User A's conversation remains untouched.
	conv, err := model.GetConversationByID(convID, 1)
	require.NoError(t, err)
	assert.Equal(t, "Secret A", conv.Title)
}

func TestConversationSyncAnthropicSSEAutoTitleAndContinue(t *testing.T) {
	setupConversationTestDB(t)
	apiRouter := newConversationTestRouter(10)
	convID := "33333333-3333-4333-8333-333333333333"
	rec := performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{
		"id":    convID,
		"model": "deepseek-v4-pro",
	})
	require.Equal(t, http.StatusOK, rec.Code)

	gin.SetMode(gin.TestMode)
	relayRouter := gin.New()
	streamTurn := 0
	relayRouter.POST("/v1/messages", func(c *gin.Context) {
		c.Set("id", 10)
		c.Next()
	}, middleware.ConversationSync(), func(c *gin.Context) {
		streamTurn++
		c.Header("Content-Type", "text/event-stream")
		c.Status(http.StatusOK)
		if streamTurn == 1 {
			sse := strings.Join([]string{
				`event: message_start`,
				`data: {"type":"message_start","message":{"id":"m1","model":"deepseek-v4-pro","usage":{"input_tokens":12,"output_tokens":0}}}`,
				``,
				`event: content_block_start`,
				`data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}`,
				``,
				`event: content_block_stop`,
				`data: {"type":"content_block_stop","index":0}`,
				``,
				`event: content_block_start`,
				`data: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"deepseek_web_search","input":{"action":"search","queries":["whale"]},"caller":{"type":"direct"},"kind":"search"}}`,
				``,
				`event: content_block_start`,
				`data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Hello "}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"world"}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":2,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location","url":"https://example.com","title":"Example","cited_text":"Hello world","encrypted_index":""}}}`,
				``,
				`event: content_block_stop`,
				`data: {"type":"content_block_stop","index":2}`,
				``,
				`event: message_delta`,
				`data: {"type":"message_delta","delta":{"stop_reason":"max_tokens","stop_sequence":null},"usage":{"input_tokens":12,"output_tokens":20}}`,
				``,
				`event: message_stop`,
				`data: {"type":"message_stop"}`,
				``,
				// Simulates AutoTitle appending delta.title after message_stop without stop_reason.
				`event: message_delta`,
				`data: {"type":"message_delta","delta":{"title":"量子计算入门"}}`,
				``,
				``,
			}, "\n")
			_, _ = c.Writer.WriteString(sse)
			return
		}
		// Second call simulates continueReply appending more text to same assistant message.
		sse := strings.Join([]string{
			`event: content_block_start`,
			`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" continued!"}}`,
			``,
			`event: message_delta`,
			`data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":12,"output_tokens":35}}`,
			``,
			`event: message_stop`,
			`data: {"type":"message_stop"}`,
			``,
			`event: message_delta`,
			`data: {"type":"message_delta","delta":{"title":"Should Not Overwrite"}}`,
			``,
			``,
		}, "\n")
		_, _ = c.Writer.WriteString(sse)
	})

	attachmentsJSON := `[{"id":"f1","serverId":"file_1","name":"需求文档.pdf","size":1024,"isImage":false,"mimeType":"application/pdf"}]`
	metaJSON := `{"model":"deepseek-v4-pro","thinking":true,"search":true,"latestReminder":"2026-12-10"}`

	req := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":[{"type":"text","text":"Explain quantum computing"}]}]}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Conversation-Id", convID)
	req.Header.Set("X-User-Message-Id", "user-msg-1")
	req.Header.Set("X-Assistant-Message-Id", "asst-msg-1")
	req.Header.Set("X-Parent-Message-Id", "root-parent-0")
	req.Header.Set("X-Message-Attachments", base64.StdEncoding.EncodeToString([]byte(attachmentsJSON)))
	req.Header.Set("X-Message-Meta", base64.StdEncoding.EncodeToString([]byte(metaJSON)))
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	// Verify messages and AutoTitle via REST API.
	rec = performJSONRequest(t, apiRouter, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	var msgResp struct {
		Success bool `json:"success"`
		Data    struct {
			Conversation conversationDTO          `json:"conversation"`
			Items        []conversationMessageDTO `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &msgResp))
	assert.Equal(t, "量子计算入门", msgResp.Data.Conversation.Title)
	require.Len(t, msgResp.Data.Items, 2)

	// User message checks.
	userItem := msgResp.Data.Items[0]
	assert.Equal(t, "user-msg-1", userItem.ID)
	assert.Equal(t, "user", userItem.Role)
	assert.Equal(t, "Explain quantum computing", userItem.Content)
	assert.Contains(t, string(userItem.Attachments), "需求文档.pdf")
	assert.Contains(t, string(userItem.Metadata), `"parentId":"root-parent-0"`)

	// Update attachments via PUT body fallback (used when attachment count exceeds safe header size).
	putRec := performJSONRequest(t, apiRouter, http.MethodPut, "/api/conversations/"+convID+"/messages/user-msg-1/attachments", map[string]any{
		"attachments": []map[string]any{
			{"id": "img-1", "serverId": "file_img_1", "name": "photo-1.jpg", "size": 1024, "isImage": true, "mimeType": "image/jpeg"},
		},
	})
	require.Equal(t, http.StatusOK, putRec.Code)
	recAfterPut := performJSONRequest(t, apiRouter, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	require.Equal(t, http.StatusOK, recAfterPut.Code)
	require.NoError(t, common.Unmarshal(recAfterPut.Body.Bytes(), &msgResp))
	assert.Contains(t, string(msgResp.Data.Items[0].Attachments), "photo-1.jpg")

	// Assistant message checks.
	asstItem := msgResp.Data.Items[1]
	assert.Equal(t, "asst-msg-1", asstItem.ID)
	assert.Equal(t, "assistant", asstItem.Role)
	assert.Equal(t, "Hello world", asstItem.Content)
	var asstMeta struct {
		Status         string            `json:"status"`
		Prefix         bool              `json:"prefix"`
		ParentID       string            `json:"parentId"`
		Model          string            `json:"model"`
		Thinking       *bool             `json:"thinking"`
		Search         *bool             `json:"search"`
		LatestReminder string            `json:"latestReminder"`
		StopReason     string            `json:"stopReason"`
		Blocks         []json.RawMessage `json:"blocks"`
	}
	require.NoError(t, common.Unmarshal(asstItem.Metadata, &asstMeta))
	assert.Equal(t, "done", asstMeta.Status)
	assert.True(t, asstMeta.Prefix)
	assert.Equal(t, "user-msg-1", asstMeta.ParentID)
	assert.Equal(t, "deepseek-v4-pro", asstMeta.Model)
	require.NotNil(t, asstMeta.Thinking)
	assert.True(t, *asstMeta.Thinking)
	require.NotNil(t, asstMeta.Search)
	assert.True(t, *asstMeta.Search)
	assert.Equal(t, "2026-12-10", asstMeta.LatestReminder)
	assert.Equal(t, "max_tokens", asstMeta.StopReason)
	require.Len(t, asstMeta.Blocks, 3)

	// Manual rename must NOT be overwritten by a subsequent turn's delta.title.
	rec = performJSONRequest(t, apiRouter, http.MethodPatch, "/api/conversations/"+convID, map[string]any{
		"title": "手动标题",
	})
	require.Equal(t, http.StatusOK, rec.Code)

	// Continue reply with same X-User-Message-Id and X-Assistant-Message-Id.
	req2 := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"Explain quantum computing"},{"role":"assistant","content":[{"type":"text","text":"Hello world"}]}]}`))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("X-Conversation-Id", convID)
	req2.Header.Set("X-User-Message-Id", "user-msg-1")
	req2.Header.Set("X-Assistant-Message-Id", "asst-msg-1")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, req2)
	require.Equal(t, http.StatusOK, rec.Code)

	rec = performJSONRequest(t, apiRouter, http.MethodGet, "/api/conversations/"+convID+"/messages", nil)
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &msgResp))
	assert.Equal(t, "手动标题", msgResp.Data.Conversation.Title)
	require.Len(t, msgResp.Data.Items, 2, "user message must not be duplicated on continueReply")
	assert.Equal(t, "Hello world continued!", msgResp.Data.Items[1].Content)
	require.NoError(t, common.Unmarshal(msgResp.Data.Items[1].Metadata, &asstMeta))
	assert.Equal(t, "end_turn", asstMeta.StopReason)
	assert.Len(t, asstMeta.Blocks, 4)
}

func TestConversationSyncOpenAIAndAbortAndUpstreamError(t *testing.T) {
	setupConversationTestDB(t)
	apiRouter := newConversationTestRouter(20)

	// 1. OpenAI SSE + fallback auto-title (trimmed user message, max 24 runes).
	convOpenAI := "44444444-4444-4444-8444-444444444444"
	rec := performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convOpenAI})
	require.Equal(t, http.StatusOK, rec.Code)

	gin.SetMode(gin.TestMode)
	relayRouter := gin.New()
	relayRouter.POST("/v1/chat/completions", func(c *gin.Context) {
		c.Set("id", 20)
		c.Next()
	}, middleware.ConversationSync(), func(c *gin.Context) {
		mode := c.GetHeader("X-Test-Mode")
		switch mode {
		case "openai-sse":
			c.Header("Content-Type", "text/event-stream")
			c.Status(http.StatusOK)
			_, _ = c.Writer.WriteString(
				"data: {\"model\":\"gpt-4o\",\"choices\":[{\"delta\":{\"reasoning_content\":\"think...\"}}]}\n\n" +
					"data: {\"model\":\"gpt-4o\",\"choices\":[{\"delta\":{\"content\":\"Answer text\"},\"finish_reason\":\"stop\"}]}\n\n" +
					"data: [DONE]\n\n",
			)
		case "interrupted":
			c.Header("Content-Type", "text/event-stream")
			c.Status(http.StatusOK)
			_, _ = c.Writer.WriteString(
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Truncated\"}}\n\n",
			)
		case "sse-error":
			c.Header("Content-Type", "text/event-stream")
			c.Status(http.StatusOK)
			_, _ = c.Writer.WriteString(
				"event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"rate_limit_error\"}}\n\n",
			)
		case "upstream-500":
			c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"message": "boom"}})
		case "writeheader-200-then-500":
			// Simulate Gin buffering WriteHeader(200) before committing an error response.
			c.Status(http.StatusOK)
			c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"message": "late upstream failure"}})
		default:
			c.JSON(http.StatusOK, gin.H{
				"model": "gpt-4o-mini",
				"choices": []gin.H{
					{"message": gin.H{"role": "assistant", "content": "Non-stream reply"}, "finish_reason": "stop"},
				},
			})
		}
	})

	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o","messages":[{"role":"user","content":"   This is a very long user prompt that exceeds twenty four runes easily   "}]}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Conversation-Id", convOpenAI)
	req.Header.Set("X-Test-Mode", "openai-sse")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	conv, err := model.GetConversationByID(convOpenAI, 20)
	require.NoError(t, err)
	assert.Equal(t, "gpt-4o", conv.Model)
	assert.Equal(t, "This is a very long user", conv.Title)
	assert.GreaterOrEqual(t, conv.UpdatedAt, int64(1_000_000_000_000), "TouchConversationAfterMessage must preserve Unix ms in updated_at")

	msgs, err := model.ListConversationMessages(convOpenAI, 20)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "Answer text", string(msgs[1].Content))
	assert.Contains(t, string(msgs[1].Metadata), `"status":"done"`)
	assert.Contains(t, string(msgs[1].Metadata), `"thinking":"think..."`)

	// 2. Client cancel mid-stream still persists partial reply via detached context with status "stopped".
	convAbort := "55555555-5555-4555-8555-555555555555"
	rec = performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convAbort})
	require.Equal(t, http.StatusOK, rec.Code)

	cancelCtx, cancel := context.WithCancel(context.Background())
	reqAbort := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"Stop me"}]}`)).WithContext(cancelCtx)
	reqAbort.Header.Set("Content-Type", "application/json")
	reqAbort.Header.Set("X-Conversation-Id", convAbort)
	reqAbort.Header.Set("X-Test-Mode", "abort")
	// Wrap handler so context cancels mid-stream after partial chunk is written.
	abortRouter := gin.New()
	abortRouter.POST("/v1/chat/completions", func(c *gin.Context) {
		c.Set("id", 20)
		c.Next()
	}, middleware.ConversationSync(), func(c *gin.Context) {
		c.Header("Content-Type", "text/event-stream")
		c.Status(http.StatusOK)
		_, _ = c.Writer.WriteString(
			"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Partial reply\"}}\n\n",
		)
		cancel()
	})
	rec = httptest.NewRecorder()
	abortRouter.ServeHTTP(rec, reqAbort)
	require.Equal(t, http.StatusOK, rec.Code)

	msgs, err = model.ListConversationMessages(convAbort, 20)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "Partial reply", string(msgs[1].Content))
	assert.Contains(t, string(msgs[1].Metadata), `"status":"stopped"`)

	// 3. EOF without message_stop (not canceled) persists status "interrupted"; stream error persists status "error".
	convInterrupted := "55555555-5555-4555-8555-555555555556"
	rec = performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convInterrupted})
	require.Equal(t, http.StatusOK, rec.Code)

	reqInterrupted := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"EOF early"}]}`))
	reqInterrupted.Header.Set("Content-Type", "application/json")
	reqInterrupted.Header.Set("X-Conversation-Id", convInterrupted)
	reqInterrupted.Header.Set("X-Test-Mode", "interrupted")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqInterrupted)
	require.Equal(t, http.StatusOK, rec.Code)

	msgs, err = model.ListConversationMessages(convInterrupted, 20)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "Truncated", string(msgs[1].Content))
	assert.Contains(t, string(msgs[1].Metadata), `"status":"interrupted"`)

	convSSEErr := "55555555-5555-4555-8555-555555555557"
	rec = performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convSSEErr})
	require.Equal(t, http.StatusOK, rec.Code)

	reqSSEErr := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"deepseek-v4-pro","messages":[{"role":"user","content":"Trigger stream error"}]}`))
	reqSSEErr.Header.Set("Content-Type", "application/json")
	reqSSEErr.Header.Set("X-Conversation-Id", convSSEErr)
	reqSSEErr.Header.Set("X-Test-Mode", "sse-error")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqSSEErr)
	require.Equal(t, http.StatusOK, rec.Code)

	msgs, err = model.ListConversationMessages(convSSEErr, 20)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Contains(t, string(msgs[1].Metadata), `"status":"error"`)
	assert.Contains(t, string(msgs[1].Metadata), `"rate_limit_error"`)

	// 4. Upstream 500 error does NOT persist any messages.
	convErr := "66666666-6666-4666-8666-666666666666"
	rec = performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convErr})
	require.Equal(t, http.StatusOK, rec.Code)

	reqErr := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o","messages":[{"role":"user","content":"Will fail"}]}`))
	reqErr.Header.Set("Content-Type", "application/json")
	reqErr.Header.Set("X-Conversation-Id", convErr)
	reqErr.Header.Set("X-Test-Mode", "upstream-500")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqErr)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	msgs, err = model.ListConversationMessages(convErr, 20)
	require.NoError(t, err)
	assert.Empty(t, msgs)

	// 4b. Buffered WriteHeader(200) followed by c.JSON(500, ...) must NOT persist any messages.
	reqLateErr := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o","messages":[{"role":"user","content":"Will fail late"}]}`))
	reqLateErr.Header.Set("Content-Type", "application/json")
	reqLateErr.Header.Set("X-Conversation-Id", convErr)
	reqLateErr.Header.Set("X-Test-Mode", "writeheader-200-then-500")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqLateErr)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	msgs, err = model.ListConversationMessages(convErr, 20)
	require.NoError(t, err)
	assert.Empty(t, msgs)

	// 4c. Same-conversation cross-role message ID collision must NOT overwrite user message.
	existingUserID := "user-msg-cross-role-1"
	reqCrossRoleSeed := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Original user prompt"}]}`))
	reqCrossRoleSeed.Header.Set("Content-Type", "application/json")
	reqCrossRoleSeed.Header.Set("X-Conversation-Id", convErr)
	reqCrossRoleSeed.Header.Set("X-User-Message-Id", existingUserID)
	reqCrossRoleSeed.Header.Set("X-Assistant-Message-Id", "asst-msg-cross-role-1")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqCrossRoleSeed)
	require.Equal(t, http.StatusOK, rec.Code)

	reqCrossRoleCollide := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Second prompt"}]}`))
	reqCrossRoleCollide.Header.Set("Content-Type", "application/json")
	reqCrossRoleCollide.Header.Set("X-Conversation-Id", convErr)
	reqCrossRoleCollide.Header.Set("X-User-Message-Id", "user-msg-cross-role-2")
	reqCrossRoleCollide.Header.Set("X-Assistant-Message-Id", existingUserID)
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqCrossRoleCollide)
	require.Equal(t, http.StatusOK, rec.Code)

	msgs, err = model.ListConversationMessages(convErr, 20)
	require.NoError(t, err)
	var preservedUser *model.ConversationMessage
	for i := range msgs {
		if msgs[i].ID == existingUserID {
			preservedUser = &msgs[i]
			break
		}
	}
	require.NotNil(t, preservedUser)
	assert.Equal(t, "user", preservedUser.Role)
	assert.Equal(t, "Original user prompt", string(preservedUser.Content))

	// 5. Non-streaming 200 JSON fallback persists cleanly.
	convNonStream := "66666666-6666-4666-8666-666666666667"
	rec = performJSONRequest(t, apiRouter, http.MethodPost, "/api/conversations", map[string]any{"id": convNonStream})
	require.Equal(t, http.StatusOK, rec.Code)
	reqNonStream := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello JSON"}]}`))
	reqNonStream.Header.Set("Content-Type", "application/json")
	reqNonStream.Header.Set("X-Conversation-Id", convNonStream)
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqNonStream)
	require.Equal(t, http.StatusOK, rec.Code)

	msgs, err = model.ListConversationMessages(convNonStream, 20)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "Non-stream reply", string(msgs[1].Content))
	assert.Contains(t, string(msgs[1].Metadata), `"status":"done"`)

	// 6. Request without X-Conversation-Id passes straight through untouched.
	reqPlain := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"No sync"}]}`))
	reqPlain.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	relayRouter.ServeHTTP(rec, reqPlain)
	assert.Equal(t, http.StatusOK, rec.Code)
}

func TestConversationImportAndIsolation(t *testing.T) {
	setupConversationTestDB(t)
	routerA := newConversationTestRouter(301)
	routerB := newConversationTestRouter(302)

	// Seed an existing conversation for User A and User B.
	oldA := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
	oldB := "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1"
	require.Equal(t, http.StatusOK, performJSONRequest(t, routerA, http.MethodPost, "/api/conversations", map[string]any{"id": oldA, "title": "Old A"}).Code)
	require.Equal(t, http.StatusOK, performJSONRequest(t, routerB, http.MethodPost, "/api/conversations", map[string]any{"id": oldB, "title": "Old B"}).Code)

	// User A imports a conversation with messages and passes both oldA and oldB in delete_ids.
	// Only oldA should be soft-deleted; oldB MUST remain untouched.
	importedID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"
	rec := performJSONRequest(t, routerA, http.MethodPost, "/api/conversations/import", map[string]any{
		"conversations": []map[string]any{
			{
				"id":         importedID,
				"title":      "导入的历史会话",
				"model":      "deepseek-flash",
				"created_at": int64(1730000000000),
				"updated_at": int64(1730000050000),
				"messages": []map[string]any{
					{
						"id":          "msg-imp-1",
						"role":        "user",
						"content":     "历史提问",
						"attachments": []map[string]any{{"id": "f1", "serverId": nil, "name": "图.png", "size": 512, "isImage": true, "mimeType": "image/png"}},
						"metadata":    map[string]any{"parentId": nil, "selectedChildId": "msg-imp-2"},
						"created_at":  int64(1730000001000),
					},
					{
						"id":         "msg-imp-2",
						"role":       "assistant",
						"content":    "历史回答",
						"metadata":   map[string]any{"parentId": "msg-imp-1", "status": "done", "blocks": []map[string]any{{"type": "text", "text": "历史回答"}}},
						"created_at": int64(1730000002000),
					},
				},
			},
		},
		"delete_ids": []string{oldA, oldB},
	})
	require.Equal(t, http.StatusOK, rec.Code)

	// User A sees only the imported conversation with exact timestamps and messages.
	listA := performJSONRequest(t, routerA, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, listA.Code)
	var listAResp struct {
		Success bool `json:"success"`
		Data    struct {
			Items []conversationDTO `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(listA.Body.Bytes(), &listAResp))
	require.Len(t, listAResp.Data.Items, 1)
	assert.Equal(t, importedID, listAResp.Data.Items[0].ID)
	assert.Equal(t, "导入的历史会话", listAResp.Data.Items[0].Title)
	assert.Equal(t, int64(1730000000000), listAResp.Data.Items[0].CreatedAt)
	assert.Equal(t, int64(1730000050000), listAResp.Data.Items[0].UpdatedAt)

	msgsA := performJSONRequest(t, routerA, http.MethodGet, "/api/conversations/"+importedID+"/messages", nil)
	require.Equal(t, http.StatusOK, msgsA.Code)
	var msgsAResp struct {
		Data struct {
			Items []conversationMessageDTO `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(msgsA.Body.Bytes(), &msgsAResp))
	require.Len(t, msgsAResp.Data.Items, 2)
	assert.Equal(t, "历史提问", msgsAResp.Data.Items[0].Content)
	assert.Contains(t, string(msgsAResp.Data.Items[0].Attachments), `"图.png"`)
	assert.Equal(t, "历史回答", msgsAResp.Data.Items[1].Content)

	// User B's conversation oldB was NOT deleted by User A.
	listB := performJSONRequest(t, routerB, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, listB.Code)
	var listBResp struct {
		Data struct {
			Items []conversationDTO `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(listB.Body.Bytes(), &listBResp))
	require.Len(t, listBResp.Data.Items, 1)
	assert.Equal(t, oldB, listBResp.Data.Items[0].ID)

	// User B cannot collide with User A's imported conversation ID or message ID (409).
	conflictConv := performJSONRequest(t, routerB, http.MethodPost, "/api/conversations/import", map[string]any{
		"conversations": []map[string]any{{"id": importedID, "title": "Hijack"}},
	})
	assert.Equal(t, http.StatusConflict, conflictConv.Code)

	conflictMsg := performJSONRequest(t, routerB, http.MethodPost, "/api/conversations/import", map[string]any{
		"conversations": []map[string]any{{
			"id":       "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
			"title":    "Msg Hijack",
			"messages": []map[string]any{{"id": "msg-imp-1", "role": "user", "content": "hijack"}},
		}},
	})
	assert.Equal(t, http.StatusConflict, conflictMsg.Code)
}

func TestConversationAccessTokenRouteRules(t *testing.T) {
	expected := map[string]string{
		"GET /api/conversations":              "profile:read",
		"GET /api/conversations/search":       "profile:read",
		"GET /api/conversations/:id/messages": "profile:read",
		"POST /api/conversations":             "profile:write",
		"POST /api/conversations/import":      "profile:write",
		"PATCH /api/conversations/:id":        "profile:write",
		"DELETE /api/conversations/:id":       "profile:write",
	}
	for routeKey, wantScope := range expected {
		rule, ok := middleware.AccessTokenRouteRule(routeKey)
		require.True(t, ok, "missing PAT route rule for %s", routeKey)
		assert.Equal(t, "scope", rule.Kind(), routeKey)
		assert.Equal(t, wantScope, rule.Scope(), routeKey)
	}
}

func TestConversationPinAndOrdering(t *testing.T) {
	db := setupConversationTestDB(t)
	router := newConversationTestRouter(101)

	// Older conversation and newer conversation (plus a legacy NULL is_pinned row).
	require.NoError(t, db.Create(&model.Conversation{
		ID:        "conv-old",
		UserID:    101,
		Title:     "Old",
		CreatedAt: 1000,
		UpdatedAt: 1000,
	}).Error)
	require.NoError(t, db.Create(&model.Conversation{
		ID:        "conv-new",
		UserID:    101,
		Title:     "New",
		CreatedAt: 2000,
		UpdatedAt: 2000,
	}).Error)
	require.NoError(t, db.Exec("UPDATE conversations SET is_pinned = NULL WHERE id = ?", "conv-new").Error)

	// Pinning conv-old updates is_pinned without changing updated_at.
	rec := performJSONRequest(t, router, http.MethodPatch, "/api/conversations/conv-old", map[string]any{
		"is_pinned": true,
	})
	require.Equal(t, http.StatusOK, rec.Code)
	var patchResp struct {
		Success bool            `json:"success"`
		Data    conversationDTO `json:"data"`
	}
	require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &patchResp))
	assert.True(t, patchResp.Data.IsPinned)
	assert.Equal(t, int64(1000), patchResp.Data.UpdatedAt)

	// List returns pinned conv-old before newer unpinned conv-new.
	listRec := performJSONRequest(t, router, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, listRec.Code)
	var listResp struct {
		Data struct {
			Items []conversationDTO `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(listRec.Body.Bytes(), &listResp))
	require.Len(t, listResp.Data.Items, 2)
	assert.Equal(t, "conv-old", listResp.Data.Items[0].ID)
	assert.True(t, listResp.Data.Items[0].IsPinned)
	assert.Equal(t, "conv-new", listResp.Data.Items[1].ID)
	assert.False(t, listResp.Data.Items[1].IsPinned)

	// Unpinning restores updated_at DESC ordering.
	rec = performJSONRequest(t, router, http.MethodPatch, "/api/conversations/conv-old", map[string]any{
		"is_pinned": false,
	})
	require.Equal(t, http.StatusOK, rec.Code)

	listRec = performJSONRequest(t, router, http.MethodGet, "/api/conversations", nil)
	require.Equal(t, http.StatusOK, listRec.Code)
	require.NoError(t, common.Unmarshal(listRec.Body.Bytes(), &listResp))
	require.Len(t, listResp.Data.Items, 2)
	assert.Equal(t, "conv-new", listResp.Data.Items[0].ID)
	assert.Equal(t, "conv-old", listResp.Data.Items[1].ID)
	assert.False(t, listResp.Data.Items[1].IsPinned)
}

func TestConversationSearch(t *testing.T) {
	db := setupConversationTestDB(t)
	routerA := newConversationTestRouter(401)
	routerB := newConversationTestRouter(402)
	routerUnauth := newConversationTestRouter(0)

	type searchRespBody struct {
		Success bool `json:"success"`
		Data    struct {
			Items []conversationSearchItemDTO `json:"items"`
		} `json:"data"`
	}

	doSearch := func(r *gin.Engine, rawQuery string) (*httptest.ResponseRecorder, searchRespBody) {
		t.Helper()
		rec := performJSONRequest(t, r, http.MethodGet, "/api/conversations/search"+rawQuery, nil)
		var parsed searchRespBody
		if rec.Code == http.StatusOK {
			require.NoError(t, common.Unmarshal(rec.Body.Bytes(), &parsed))
		}
		return rec, parsed
	}

	// Unauthenticated request returns 401.
	rec, _ := doSearch(routerUnauth, "?q=test")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)

	// Empty and whitespace-only q return 200 with items: [] (never null).
	for _, rawQ := range []string{"", "?q=", "?q=%20%20%09%0A"} {
		rec, resp := doSearch(routerA, rawQ)
		require.Equal(t, http.StatusOK, rec.Code, rawQ)
		assert.True(t, resp.Success)
		assert.Contains(t, rec.Body.String(), `"items":[]`)
		assert.Empty(t, resp.Data.Items)
	}

	// Seed User A conversations:
	// 1. Multi-hit conversation (title AND 3 user/assistant messages contain "置", plus 1 system message ignored).
	convMulti := "conv-search-multi"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convMulti,
		UserID:    401,
		Title:     "系统配置说明",
		CreatedAt: 1730000000000,
		UpdatedAt: 1730000050000,
	}).Error)
	require.NoError(t, db.Create(&[]model.ConversationMessage{
		{
			ID:             "msg-m-1",
			ConversationID: convMulti,
			UserID:         401,
			Role:           "user",
			Content:        model.LongText("如何调整代理设置？"),
			CreatedAt:      1730000010000,
		},
		{
			ID:             "msg-m-2",
			ConversationID: convMulti,
			UserID:         401,
			Role:           "assistant",
			Content:        model.LongText("### **设置**\n修改 `user_id` 打开 [配置中心](https://example.com/cfg)。"),
			CreatedAt:      1730000030000,
		},
		{
			ID:             "msg-m-3",
			ConversationID: convMulti,
			UserID:         401,
			Role:           "user",
			Content:        model.LongText("感谢，已经完成前置检查。"),
			CreatedAt:      1730000020000,
		},
		{
			ID:             "msg-m-sys",
			ConversationID: convMulti,
			UserID:         401,
			Role:           "system",
			Content:        model.LongText("系统提示词包含置字，不应被搜索命中"),
			CreatedAt:      1730000040000,
		},
	}).Error)

	// 2. Title-only match conversation (title contains "置", messages do NOT).
	convTitleOnly := "conv-search-title-only"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convTitleOnly,
		UserID:    401,
		Title:     "环境部署与重置计划",
		CreatedAt: 1730000000000,
		UpdatedAt: 1730000025000,
	}).Error)
	require.NoError(t, db.Create(&model.ConversationMessage{
		ID:             "msg-to-1",
		ConversationID: convTitleOnly,
		UserID:         401,
		Role:           "user",
		Content:        model.LongText("这里没有任何匹配的字"),
		CreatedAt:      1730000024000,
	}).Error)

	// 3. Soft-deleted conversation (MUST NOT appear in search results).
	convDeleted := "conv-search-deleted"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convDeleted,
		UserID:    401,
		Title:     "已删除配置",
		IsDeleted: true,
		CreatedAt: 1730000000000,
		UpdatedAt: 1730000090000,
	}).Error)
	require.NoError(t, db.Create(&model.ConversationMessage{
		ID:             "msg-del-1",
		ConversationID: convDeleted,
		UserID:         401,
		Role:           "assistant",
		Content:        model.LongText("已删除对话里的设置内容"),
		CreatedAt:      1730000090000,
	}).Error)

	// 4. Case-insensitive ASCII & special characters conversation.
	convSpecial := "conv-search-special"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convSpecial,
		UserID:    401,
		Title:     "Special Chars & DeepSeek",
		CreatedAt: 1730000000000,
		UpdatedAt: 1730000060000,
	}).Error)
	require.NoError(t, db.Create(&[]model.ConversationMessage{
		{
			ID:             "msg-sp-1",
			ConversationID: convSpecial,
			UserID:         401,
			Role:           "user",
			Content:        model.LongText("Rate is 100% and key is foo_bar with path C:\\new\\dir and [tag] and 'quote' and !bang"),
			CreatedAt:      1730000061000,
		},
		{
			ID:             "msg-sp-2",
			ConversationID: convSpecial,
			UserID:         401,
			Role:           "assistant",
			Content:        model.LongText("Rate is 1000 and key is fooXbar without wildcards, DEEPSEEK-V4 works great"),
			CreatedAt:      1730000062000,
		},
	}).Error)

	// 5. User B conversation with identical keyword (MUST NOT leak to User A).
	convUserB := "conv-search-user-b"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convUserB,
		UserID:    402,
		Title:     "User B 机密配置",
		CreatedAt: 1730000000000,
		UpdatedAt: 1730000099000,
	}).Error)
	require.NoError(t, db.Create(&model.ConversationMessage{
		ID:             "msg-b-1",
		ConversationID: convUserB,
		UserID:         402,
		Role:           "assistant",
		Content:        model.LongText("这是用户B的私密设置内容"),
		CreatedAt:      1730000099000,
	}).Error)

	// Single-char Chinese query "置":
	// Expected order (newest first):
	// 1) msg-m-2 (1730000030000, message)
	// 2) convTitleOnly (1730000025000, title, message_id=null)
	// 3) msg-m-3 (1730000020000, message)
	// 4) msg-m-1 (1730000010000, message)
	// Excluded: msg-m-sys (system role), convMulti title duplicate, convDeleted, convUserB.
	rec, resp := doSearch(routerA, "?q="+url.QueryEscape("置"))
	require.Equal(t, http.StatusOK, rec.Code)
	require.True(t, resp.Success)
	require.Len(t, resp.Data.Items, 4)

	assert.Equal(t, convMulti, resp.Data.Items[0].ConversationID)
	require.NotNil(t, resp.Data.Items[0].MessageID)
	assert.Equal(t, "msg-m-2", *resp.Data.Items[0].MessageID)
	assert.Equal(t, "message", resp.Data.Items[0].MatchType)
	assert.Equal(t, "系统配置说明", resp.Data.Items[0].Title)
	assert.Equal(t, time.UnixMilli(1730000030000).UTC().Format("2006-01-02T15:04:05.000Z"), resp.Data.Items[0].UpdatedAt)
	// Markdown stripped, snake_case preserved.
	assert.NotContains(t, resp.Data.Items[0].Snippet, "###")
	assert.NotContains(t, resp.Data.Items[0].Snippet, "**")
	assert.NotContains(t, resp.Data.Items[0].Snippet, "https://example.com")
	assert.Contains(t, resp.Data.Items[0].Snippet, "配置中心")
	assert.Contains(t, resp.Data.Items[0].Snippet, "user_id")

	assert.Equal(t, convTitleOnly, resp.Data.Items[1].ConversationID)
	assert.Nil(t, resp.Data.Items[1].MessageID)
	assert.Equal(t, "title", resp.Data.Items[1].MatchType)
	assert.Equal(t, "环境部署与重置计划", resp.Data.Items[1].Title)
	assert.Equal(t, "环境部署与重置计划", resp.Data.Items[1].Snippet)
	assert.Equal(t, time.UnixMilli(1730000025000).UTC().Format("2006-01-02T15:04:05.000Z"), resp.Data.Items[1].UpdatedAt)
	assert.Contains(t, rec.Body.String(), `"message_id":null`)

	assert.Equal(t, convMulti, resp.Data.Items[2].ConversationID)
	require.NotNil(t, resp.Data.Items[2].MessageID)
	assert.Equal(t, "msg-m-3", *resp.Data.Items[2].MessageID)
	assert.Equal(t, "message", resp.Data.Items[2].MatchType)

	assert.Equal(t, convMulti, resp.Data.Items[3].ConversationID)
	require.NotNil(t, resp.Data.Items[3].MessageID)
	assert.Equal(t, "msg-m-1", *resp.Data.Items[3].MessageID)
	assert.Equal(t, "message", resp.Data.Items[3].MatchType)

	// Limit parameter caps returned items cleanly.
	rec, resp = doSearch(routerA, "?q="+url.QueryEscape("置")+"&limit=2")
	require.Equal(t, http.StatusOK, rec.Code)
	require.Len(t, resp.Data.Items, 2)
	require.NotNil(t, resp.Data.Items[0].MessageID)
	assert.Equal(t, "msg-m-2", *resp.Data.Items[0].MessageID)
	assert.Nil(t, resp.Data.Items[1].MessageID)
	assert.Equal(t, convTitleOnly, resp.Data.Items[1].ConversationID)

	// User B sees ONLY User B's data.
	rec, resp = doSearch(routerB, "?q="+url.QueryEscape("置"))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Len(t, resp.Data.Items, 1)
	assert.Equal(t, convUserB, resp.Data.Items[0].ConversationID)
	require.NotNil(t, resp.Data.Items[0].MessageID)
	assert.Equal(t, "msg-b-1", *resp.Data.Items[0].MessageID)

	// Case-insensitive ASCII multi-char query.
	rec, resp = doSearch(routerA, "?q=DeEpSeEk-v4")
	require.Equal(t, http.StatusOK, rec.Code)
	require.Len(t, resp.Data.Items, 1)
	require.NotNil(t, resp.Data.Items[0].MessageID)
	assert.Equal(t, "msg-sp-2", *resp.Data.Items[0].MessageID)

	// Special characters: no SQL errors, no wildcard leaks.
	specialCases := []struct {
		query     string
		wantMsgID string
		wantLen   int
	}{
		{query: "100%", wantMsgID: "msg-sp-1", wantLen: 1},
		{query: "foo_bar", wantMsgID: "msg-sp-1", wantLen: 1},
		{query: `C:\new\dir`, wantMsgID: "msg-sp-1", wantLen: 1},
		{query: "[tag]", wantMsgID: "msg-sp-1", wantLen: 1},
		{query: "'quote'", wantMsgID: "msg-sp-1", wantLen: 1},
		{query: "!bang", wantMsgID: "msg-sp-1", wantLen: 1},
		{query: "' OR 1=1 --", wantLen: 0},
		{query: "%", wantMsgID: "msg-sp-1", wantLen: 1},
	}
	for _, tc := range specialCases {
		rec, resp = doSearch(routerA, "?q="+url.QueryEscape(tc.query))
		require.Equal(t, http.StatusOK, rec.Code, "query=%q", tc.query)
		require.Len(t, resp.Data.Items, tc.wantLen, "query=%q", tc.query)
		if tc.wantLen > 0 {
			require.NotNil(t, resp.Data.Items[0].MessageID, "query=%q", tc.query)
			assert.Equal(t, tc.wantMsgID, *resp.Data.Items[0].MessageID, "query=%q", tc.query)
		}
	}

	// Long message Markdown stripping & snippet truncation (~20 runes context + leading/trailing "...").
	convLong := "conv-search-long-md"
	require.NoError(t, db.Create(&model.Conversation{
		ID:        convLong,
		UserID:    401,
		Title:     "长文本测试",
		CreatedAt: 1730000100000,
		UpdatedAt: 1730000100000,
	}).Error)
	longPrefix := strings.Repeat("前", 35)
	longSuffix := strings.Repeat("后", 35)
	require.NoError(t, db.Create(&model.ConversationMessage{
		ID:             "msg-long-1",
		ConversationID: convLong,
		UserID:         401,
		Role:           "assistant",
		Content:        model.LongText("```markdown\n" + longPrefix + " **核心关键词** " + longSuffix + "\n```"),
		CreatedAt:      1730000101000,
	}).Error)

	rec, resp = doSearch(routerA, "?q="+url.QueryEscape("核心关键词"))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Len(t, resp.Data.Items, 1)
	snippet := resp.Data.Items[0].Snippet
	assert.True(t, strings.HasPrefix(snippet, "..."), "expected leading ellipsis, got %q", snippet)
	assert.True(t, strings.HasSuffix(snippet, "..."), "expected trailing ellipsis, got %q", snippet)
	assert.Contains(t, snippet, "核心关键词")
	assert.NotContains(t, snippet, "```")
	assert.NotContains(t, snippet, "**")
	// 3 ("...") + 20 before + 5 ("核心关键词") + 20 after + 3 ("...") = 51 runes.
	assert.Equal(t, 51, utf8.RuneCountInString(snippet), "snippet=%q", snippet)
}
