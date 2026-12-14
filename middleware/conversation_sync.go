package middleware

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	maxConversationSyncCaptureBytes = 4 * 1024 * 1024
	maxConversationSyncRequestBytes = 16 * 1024 * 1024
	maxAttachmentsHeaderDecodedSize = 32 * 1024
	maxMessageMetaHeaderDecodedSize = 8 * 1024
	conversationSyncPersistTimeout  = 5 * time.Second
	conversationAutoTitleFallback   = 24
)

var conversationSyncIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type conversationSyncRequestBody struct {
	Model    string `json:"model"`
	Messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	} `json:"messages"`
}

type conversationSyncMetaHeader struct {
	Model          *string `json:"model,omitempty"`
	Thinking       *bool   `json:"thinking,omitempty"`
	Search         *bool   `json:"search,omitempty"`
	LatestReminder *string `json:"latestReminder,omitempty"`
}

type conversationSyncReplyError struct {
	Message string `json:"message"`
}

type conversationSyncReplyBlock struct {
	Type       string            `json:"type"`
	Text       string            `json:"text,omitempty"`
	Citations  []json.RawMessage `json:"citations,omitempty"`
	IsTemplate bool              `json:"isTemplate,omitempty"`
	Thinking   string            `json:"thinking,omitempty"`
	Signature  string            `json:"signature,omitempty"`
	StartedAt  *int64            `json:"startedAt,omitempty"`
	EndedAt    *int64            `json:"endedAt,omitempty"`
	raw        json.RawMessage
}

func (b conversationSyncReplyBlock) MarshalJSON() ([]byte, error) {
	if len(b.raw) > 0 {
		return b.raw, nil
	}
	switch b.Type {
	case "text":
		out := struct {
			Type       string            `json:"type"`
			Text       string            `json:"text"`
			Citations  []json.RawMessage `json:"citations,omitempty"`
			IsTemplate bool              `json:"isTemplate,omitempty"`
		}{
			Type:       "text",
			Text:       b.Text,
			Citations:  b.Citations,
			IsTemplate: b.IsTemplate,
		}
		return common.Marshal(out)
	case "thinking":
		out := struct {
			Type      string `json:"type"`
			Thinking  string `json:"thinking"`
			Signature string `json:"signature,omitempty"`
			StartedAt *int64 `json:"startedAt,omitempty"`
			EndedAt   *int64 `json:"endedAt,omitempty"`
		}{
			Type:      "thinking",
			Thinking:  b.Thinking,
			Signature: b.Signature,
			StartedAt: b.StartedAt,
			EndedAt:   b.EndedAt,
		}
		return common.Marshal(out)
	default:
		return common.Marshal(map[string]any{"type": b.Type})
	}
}

func (b *conversationSyncReplyBlock) UnmarshalJSON(data []byte) error {
	var header struct {
		Type string `json:"type"`
	}
	if err := common.Unmarshal(data, &header); err != nil {
		return err
	}
	b.Type = header.Type
	switch header.Type {
	case "text":
		var tb struct {
			Text       string            `json:"text"`
			Citations  []json.RawMessage `json:"citations,omitempty"`
			IsTemplate bool              `json:"isTemplate,omitempty"`
		}
		if err := common.Unmarshal(data, &tb); err != nil {
			return err
		}
		b.Text = tb.Text
		b.Citations = tb.Citations
		b.IsTemplate = tb.IsTemplate
		b.raw = nil
	case "thinking":
		var tk struct {
			Thinking  string `json:"thinking"`
			Signature string `json:"signature,omitempty"`
			StartedAt *int64 `json:"startedAt,omitempty"`
			EndedAt   *int64 `json:"endedAt,omitempty"`
		}
		if err := common.Unmarshal(data, &tk); err != nil {
			return err
		}
		b.Thinking = tk.Thinking
		b.Signature = tk.Signature
		b.StartedAt = tk.StartedAt
		b.EndedAt = tk.EndedAt
		b.raw = nil
	default:
		b.raw = append(json.RawMessage(nil), data...)
	}
	return nil
}

type conversationSyncAssistantMetadata struct {
	Status         string                       `json:"status"`
	Prefix         bool                         `json:"prefix"`
	ParentID       string                       `json:"parentId,omitempty"`
	Model          string                       `json:"model,omitempty"`
	Thinking       *bool                        `json:"thinking,omitempty"`
	Search         *bool                        `json:"search,omitempty"`
	LatestReminder string                       `json:"latestReminder,omitempty"`
	Blocks         []conversationSyncReplyBlock `json:"blocks,omitempty"`
	StopReason     string                       `json:"stopReason,omitempty"`
	StopDetails    json.RawMessage              `json:"stopDetails,omitempty"`
	Usage          json.RawMessage              `json:"usage,omitempty"`
	Error          *conversationSyncReplyError  `json:"error,omitempty"`
}

// ConversationSync auto-persists user and assistant messages for relay requests
// that carry an X-Conversation-Id header. Requests without that header pass through untouched.
func ConversationSync() gin.HandlerFunc {
	return func(c *gin.Context) {
		convID := strings.TrimSpace(c.GetHeader("X-Conversation-Id"))
		if convID == "" {
			c.Next()
			return
		}

		userID := c.GetInt("id")
		if userID <= 0 {
			abortWithOpenAiMessage(c, http.StatusUnauthorized, "unauthorized")
			return
		}

		conv, err := model.GetConversationByIDContext(c.Request.Context(), convID, userID)
		if err != nil {
			if errors.Is(err, model.ErrConversationNotFound) {
				abortWithOpenAiMessage(c, http.StatusNotFound, "conversation not found")
				return
			}
			common.SysError(fmt.Sprintf("conversation sync lookup failed (conv=%s, user=%d): %v", convID, userID, err))
			abortWithOpenAiMessage(c, http.StatusInternalServerError, "failed to verify conversation")
			return
		}
		if conv != nil && strings.TrimSpace(conv.Title) != "" {
			common.SetContextKey(c, constant.ContextKeyDisableNativeTitle, true)
		}

		userMsgID := parseConversationSyncHeaderID(c.GetHeader("X-User-Message-Id"))
		if userMsgID == "" {
			userMsgID = uuid.NewString()
		}
		assistantMsgID := parseConversationSyncHeaderID(c.GetHeader("X-Assistant-Message-Id"))
		if assistantMsgID == "" {
			assistantMsgID = uuid.NewString()
		}
		parentMsgID := parseConversationSyncHeaderID(c.GetHeader("X-Parent-Message-Id"))
		attachmentsJSON := parseConversationSyncAttachmentsHeader(c.GetHeader("X-Message-Attachments"))
		metaHeader := parseConversationSyncMetaHeader(c.GetHeader("X-Message-Meta"))

		latestUserText, reqModel := peekConversationSyncRequest(c)
		turnStartMs := time.Now().UnixMilli()

		writer := &conversationSyncWriter{
			ResponseWriter: c.Writer,
			parser:         newConversationSyncStreamParser(),
		}
		c.Writer = writer

		c.Next()

		writer.finalize()
		if writer.effectiveStatus() != http.StatusOK {
			return
		}

		reqCanceled := c.Request != nil && c.Request.Context().Err() != nil
		persistConversationSyncTurn(
			convID,
			userID,
			userMsgID,
			assistantMsgID,
			parentMsgID,
			latestUserText,
			reqModel,
			attachmentsJSON,
			metaHeader,
			turnStartMs,
			reqCanceled,
			writer.parser,
		)
	}
}

func parseConversationSyncHeaderID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !conversationSyncIDPattern.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

func decodeConversationSyncBase64Header(raw string, maxDecodedBytes int) ([]byte, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	maxEncodedBytes := ((maxDecodedBytes+2)/3)*4 + 4
	if len(raw) > maxEncodedBytes {
		return nil, errors.New("encoded header payload exceeds size limit")
	}

	var (
		decoded []byte
		err     error
	)
	if strings.ContainsAny(raw, "-_") {
		if strings.Contains(raw, "=") {
			decoded, err = base64.URLEncoding.DecodeString(raw)
		} else {
			decoded, err = base64.RawURLEncoding.DecodeString(raw)
		}
	} else {
		if strings.Contains(raw, "=") {
			decoded, err = base64.StdEncoding.DecodeString(raw)
		} else {
			decoded, err = base64.RawStdEncoding.DecodeString(raw)
		}
	}
	if err != nil {
		return nil, err
	}
	if len(decoded) > maxDecodedBytes {
		return nil, errors.New("decoded header payload exceeds size limit")
	}
	return decoded, nil
}

func parseConversationSyncAttachmentsHeader(raw string) string {
	decoded, err := decodeConversationSyncBase64Header(raw, maxAttachmentsHeaderDecodedSize)
	if err != nil {
		common.SysError(fmt.Sprintf("conversation sync invalid X-Message-Attachments header: %v", err))
		return ""
	}
	trimmed := bytes.TrimSpace(decoded)
	if len(trimmed) == 0 {
		return ""
	}
	var arr []json.RawMessage
	if err := common.Unmarshal(trimmed, &arr); err != nil || arr == nil {
		common.SysError("conversation sync X-Message-Attachments is not a valid JSON array")
		return ""
	}
	return string(trimmed)
}

func parseConversationSyncMetaHeader(raw string) conversationSyncMetaHeader {
	var meta conversationSyncMetaHeader
	decoded, err := decodeConversationSyncBase64Header(raw, maxMessageMetaHeaderDecodedSize)
	if err != nil {
		common.SysError(fmt.Sprintf("conversation sync invalid X-Message-Meta header: %v", err))
		return meta
	}
	trimmed := bytes.TrimSpace(decoded)
	if len(trimmed) == 0 {
		return meta
	}
	var obj map[string]json.RawMessage
	if err := common.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		common.SysError("conversation sync X-Message-Meta is not a valid JSON object")
		return meta
	}
	if err := common.Unmarshal(trimmed, &meta); err != nil {
		common.SysError(fmt.Sprintf("conversation sync failed to decode X-Message-Meta: %v", err))
	}
	return meta
}

func peekConversationSyncRequest(c *gin.Context) (string, string) {
	if c.Request == nil || c.Request.Body == nil {
		return "", ""
	}
	origBody := c.Request.Body
	raw, err := io.ReadAll(io.LimitReader(origBody, maxConversationSyncRequestBytes+1))
	if err != nil || len(raw) > maxConversationSyncRequestBytes {
		c.Request.Body = restoredReadCloser{
			Reader: io.MultiReader(bytes.NewReader(raw), origBody),
			Closer: origBody,
		}
		return "", ""
	}
	_ = origBody.Close()
	c.Request.Body = io.NopCloser(bytes.NewReader(raw))

	var req conversationSyncRequestBody
	if err := common.Unmarshal(raw, &req); err != nil {
		return "", ""
	}

	latestUserText := ""
	userMsgCount := 0
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i].Role == "user" {
			userMsgCount++
			if latestUserText == "" {
				latestUserText = extractConversationSyncText(req.Messages[i].Content)
			}
		}
	}
	if userMsgCount > 1 {
		common.SetContextKey(c, constant.ContextKeyDisableNativeTitle, true)
	}
	return latestUserText, strings.TrimSpace(req.Model)
}

func extractConversationSyncText(raw json.RawMessage) string {
	var plain string
	if err := common.Unmarshal(raw, &plain); err == nil {
		return plain
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := common.Unmarshal(raw, &parts); err == nil {
		var sb strings.Builder
		for _, part := range parts {
			if part.Type == "text" && part.Text != "" {
				if sb.Len() > 0 {
					sb.WriteByte('\n')
				}
				sb.WriteString(part.Text)
			}
		}
		return sb.String()
	}
	return ""
}

type conversationSyncWriter struct {
	gin.ResponseWriter
	status        int
	wroteHeader   bool
	isSSE         bool
	checkedHeader bool
	bytesCaptured int
	lineBuf       bytes.Buffer
	nonStreamBuf  bytes.Buffer
	parser        *conversationSyncStreamParser
}

func (w *conversationSyncWriter) WriteHeader(code int) {
	if !w.ResponseWriter.Written() {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *conversationSyncWriter) WriteHeaderNow() {
	if !w.wroteHeader {
		if st := w.ResponseWriter.Status(); st != 0 {
			w.status = st
		} else if w.status == 0 {
			w.status = http.StatusOK
		}
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeaderNow()
}

func (w *conversationSyncWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *conversationSyncWriter) effectiveStatus() int {
	if st := w.ResponseWriter.Status(); st != 0 {
		return st
	}
	if w.status != 0 {
		return w.status
	}
	if w.ResponseWriter.Written() {
		return http.StatusOK
	}
	return 0
}

func (w *conversationSyncWriter) capture(data []byte) {
	if len(data) == 0 {
		return
	}
	if !w.wroteHeader {
		if st := w.ResponseWriter.Status(); st != 0 {
			w.status = st
		} else if w.status == 0 {
			w.status = http.StatusOK
		}
		w.wroteHeader = true
	}
	if !w.checkedHeader {
		ct := strings.ToLower(w.Header().Get("Content-Type"))
		w.isSSE = strings.Contains(ct, "text/event-stream")
		w.checkedHeader = true
	}
	if st := w.effectiveStatus(); st != 0 && st != http.StatusOK {
		return
	}
	remaining := maxConversationSyncCaptureBytes - w.bytesCaptured
	if remaining <= 0 {
		return
	}
	if len(data) > remaining {
		data = data[:remaining]
	}
	w.bytesCaptured += len(data)

	if w.isSSE {
		w.feedSSEChunk(data)
	} else {
		_, _ = w.nonStreamBuf.Write(data)
	}
}

func (w *conversationSyncWriter) feedSSEChunk(data []byte) {
	for len(data) > 0 {
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			_, _ = w.lineBuf.Write(data)
			return
		}
		_, _ = w.lineBuf.Write(data[:idx])
		line := strings.TrimSuffix(w.lineBuf.String(), "\r")
		w.lineBuf.Reset()
		w.parser.feedSSELine(line)
		data = data[idx+1:]
	}
}

func (w *conversationSyncWriter) Write(data []byte) (int, error) {
	w.capture(data)
	return w.ResponseWriter.Write(data)
}

func (w *conversationSyncWriter) WriteString(s string) (int, error) {
	w.capture([]byte(s))
	return w.ResponseWriter.WriteString(s)
}

func (w *conversationSyncWriter) finalize() {
	if w.effectiveStatus() != http.StatusOK {
		return
	}
	if w.isSSE {
		if w.lineBuf.Len() > 0 {
			line := strings.TrimSuffix(w.lineBuf.String(), "\r")
			w.lineBuf.Reset()
			w.parser.feedSSELine(line)
		}
		w.parser.flushSSEEvent()
		return
	}
	if w.nonStreamBuf.Len() > 0 {
		w.parser.parseNonStreamJSON(w.nonStreamBuf.Bytes())
	}
}

type conversationSyncStreamParser struct {
	currentEvent      string
	dataLines         []string
	blocks            []conversationSyncReplyBlock
	blockIndexes      map[int]int
	openAIThinkingIdx int
	openAITextIdx     int
	prefix            bool
	stopReason        string
	stopDetails       json.RawMessage
	usage             json.RawMessage
	generatedTitle    string
	responseModel     string
	sawDone           bool
	sawError          bool
	errorMessage      string
}

func newConversationSyncStreamParser() *conversationSyncStreamParser {
	return &conversationSyncStreamParser{
		blockIndexes:      make(map[int]int),
		openAIThinkingIdx: -1,
		openAITextIdx:     -1,
		prefix:            true,
	}
}

func (p *conversationSyncStreamParser) feedSSELine(line string) {
	if line == "" {
		p.flushSSEEvent()
		return
	}
	if strings.HasPrefix(line, ":") {
		return
	}
	if val, ok := strings.CutPrefix(line, "event:"); ok {
		p.currentEvent = strings.TrimSpace(val)
		return
	}
	if val, ok := strings.CutPrefix(line, "data:"); ok {
		val = strings.TrimPrefix(val, " ")
		p.dataLines = append(p.dataLines, val)
	}
}

func (p *conversationSyncStreamParser) flushSSEEvent() {
	if len(p.dataLines) == 0 {
		p.currentEvent = ""
		return
	}
	payload := strings.TrimSpace(strings.Join(p.dataLines, "\n"))
	eventName := p.currentEvent
	p.currentEvent = ""
	p.dataLines = nil
	if payload == "" {
		return
	}
	if payload == "[DONE]" {
		p.sawDone = true
		return
	}
	p.handleSSEJSON(eventName, []byte(payload))
}

func (p *conversationSyncStreamParser) handleSSEJSON(eventName string, data []byte) {
	var env struct {
		Type  string          `json:"type"`
		Error json.RawMessage `json:"error"`
	}
	if err := common.Unmarshal(data, &env); err != nil {
		return
	}

	if eventName == "error" || env.Type == "error" || isNonNullJSON(env.Error) {
		p.sawError = true
		p.errorMessage = extractConversationSyncErrorMessage(env.Error)
		return
	}

	if env.Type != "" {
		p.handleAnthropicEvent(env.Type, data)
		return
	}

	p.handleOpenAIChunk(data)
}

func (p *conversationSyncStreamParser) handleAnthropicEvent(eventType string, data []byte) {
	now := time.Now().UnixMilli()
	switch eventType {
	case "message_start":
		var ev struct {
			Message struct {
				Model string          `json:"model"`
				Usage json.RawMessage `json:"usage"`
			} `json:"message"`
		}
		if common.Unmarshal(data, &ev) == nil {
			if ev.Message.Model != "" {
				p.responseModel = ev.Message.Model
			}
			if isNonNullJSON(ev.Message.Usage) {
				p.usage = append(json.RawMessage(nil), ev.Message.Usage...)
			}
		}

	case "content_block_start":
		var ev struct {
			Index        int             `json:"index"`
			ContentBlock json.RawMessage `json:"content_block"`
		}
		if common.Unmarshal(data, &ev) != nil || len(ev.ContentBlock) == 0 {
			return
		}
		delete(p.blockIndexes, ev.Index)
		var cb struct {
			Type      string            `json:"type"`
			Text      string            `json:"text"`
			Citations []json.RawMessage `json:"citations"`
			Thinking  string            `json:"thinking"`
			Signature string            `json:"signature"`
		}
		if common.Unmarshal(ev.ContentBlock, &cb) != nil {
			return
		}
		switch cb.Type {
		case "text":
			p.blockIndexes[ev.Index] = len(p.blocks)
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type:      "text",
				Text:      cb.Text,
				Citations: cb.Citations,
			})
		case "thinking":
			startedAt := now
			p.blockIndexes[ev.Index] = len(p.blocks)
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type:      "thinking",
				Thinking:  cb.Thinking,
				Signature: cb.Signature,
				StartedAt: &startedAt,
			})
		case "server_tool_use", "web_search_tool_result", "web_fetch_tool_result":
			p.blockIndexes[ev.Index] = len(p.blocks)
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type: cb.Type,
				raw:  append(json.RawMessage(nil), ev.ContentBlock...),
			})
		case "tool_use":
			p.prefix = false
		}

	case "content_block_delta":
		var ev struct {
			Index int `json:"index"`
			Delta struct {
				Type      string          `json:"type"`
				Text      string          `json:"text"`
				Thinking  string          `json:"thinking"`
				Signature string          `json:"signature"`
				Citation  json.RawMessage `json:"citation"`
			} `json:"delta"`
		}
		if common.Unmarshal(data, &ev) != nil {
			return
		}
		idx, ok := p.blockIndexes[ev.Index]
		if !ok || idx < 0 || idx >= len(p.blocks) {
			return
		}
		switch ev.Delta.Type {
		case "text_delta":
			if p.blocks[idx].Type == "text" {
				p.blocks[idx].Text += ev.Delta.Text
			}
		case "thinking_delta":
			if p.blocks[idx].Type == "thinking" {
				p.blocks[idx].Thinking += ev.Delta.Thinking
			}
		case "signature_delta":
			if p.blocks[idx].Type == "thinking" {
				p.blocks[idx].Signature += ev.Delta.Signature
			}
		case "citations_delta":
			if p.blocks[idx].Type == "text" && isNonNullJSON(ev.Delta.Citation) {
				p.blocks[idx].Citations = append(p.blocks[idx].Citations, append(json.RawMessage(nil), ev.Delta.Citation...))
			}
		}

	case "content_block_stop":
		var ev struct {
			Index int `json:"index"`
		}
		if common.Unmarshal(data, &ev) != nil {
			return
		}
		idx, ok := p.blockIndexes[ev.Index]
		delete(p.blockIndexes, ev.Index)
		if ok && idx >= 0 && idx < len(p.blocks) && p.blocks[idx].Type == "thinking" && p.blocks[idx].StartedAt != nil && p.blocks[idx].EndedAt == nil {
			endedAt := now
			p.blocks[idx].EndedAt = &endedAt
		}

	case "message_delta":
		var ev struct {
			Delta struct {
				StopReason  string          `json:"stop_reason"`
				StopDetails json.RawMessage `json:"stop_details"`
				Title       string          `json:"title"`
			} `json:"delta"`
			Usage json.RawMessage `json:"usage"`
		}
		if common.Unmarshal(data, &ev) != nil {
			return
		}
		if ev.Delta.StopReason != "" {
			p.stopReason = ev.Delta.StopReason
		}
		if isNonNullJSON(ev.Delta.StopDetails) {
			p.stopDetails = append(json.RawMessage(nil), ev.Delta.StopDetails...)
		}
		if title := strings.TrimSpace(ev.Delta.Title); title != "" {
			p.generatedTitle = title
		}
		if isNonNullJSON(ev.Usage) {
			p.usage = append(json.RawMessage(nil), ev.Usage...)
		}

	case "message_stop":
		p.sawDone = true
	}
}

func (p *conversationSyncStreamParser) handleOpenAIChunk(data []byte) {
	var chunk struct {
		Model   string          `json:"model"`
		Title   string          `json:"title"`
		Usage   json.RawMessage `json:"usage"`
		Choices []struct {
			Delta struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				Reasoning        string `json:"reasoning"`
				Title            string `json:"title"`
			} `json:"delta"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if common.Unmarshal(data, &chunk) != nil {
		return
	}
	if chunk.Model != "" {
		p.responseModel = chunk.Model
	}
	if title := strings.TrimSpace(chunk.Title); title != "" {
		p.generatedTitle = title
	}
	if isNonNullJSON(chunk.Usage) {
		p.usage = append(json.RawMessage(nil), chunk.Usage...)
	}
	if len(chunk.Choices) == 0 {
		return
	}
	now := time.Now().UnixMilli()
	ch := chunk.Choices[0]
	if title := strings.TrimSpace(ch.Delta.Title); title != "" {
		p.generatedTitle = title
	}
	reasoning := ch.Delta.ReasoningContent
	if reasoning == "" {
		reasoning = ch.Delta.Reasoning
	}
	if reasoning != "" {
		if p.openAIThinkingIdx < 0 {
			startedAt := now
			p.openAIThinkingIdx = len(p.blocks)
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type:      "thinking",
				StartedAt: &startedAt,
			})
		}
		p.blocks[p.openAIThinkingIdx].Thinking += reasoning
	}
	if ch.Delta.Content != "" {
		if p.openAIThinkingIdx >= 0 && p.blocks[p.openAIThinkingIdx].EndedAt == nil {
			endedAt := now
			p.blocks[p.openAIThinkingIdx].EndedAt = &endedAt
		}
		if p.openAITextIdx < 0 {
			p.openAITextIdx = len(p.blocks)
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type: "text",
			})
		}
		p.blocks[p.openAITextIdx].Text += ch.Delta.Content
	}
	if ch.FinishReason != "" {
		p.stopReason = mapOpenAIFinishReason(ch.FinishReason)
	}
}

func (p *conversationSyncStreamParser) parseNonStreamJSON(data []byte) {
	var env struct {
		Type        string            `json:"type"`
		Model       string            `json:"model"`
		Title       string            `json:"title"`
		Content     []json.RawMessage `json:"content"`
		StopReason  string            `json:"stop_reason"`
		StopDetails json.RawMessage   `json:"stop_details"`
		Usage       json.RawMessage   `json:"usage"`
		Error       json.RawMessage   `json:"error"`
		Choices     []struct {
			Message struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				Reasoning        string `json:"reasoning"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if common.Unmarshal(data, &env) != nil {
		return
	}
	if isNonNullJSON(env.Error) {
		p.sawError = true
		p.errorMessage = extractConversationSyncErrorMessage(env.Error)
		return
	}
	if env.Model != "" {
		p.responseModel = env.Model
	}
	if title := strings.TrimSpace(env.Title); title != "" {
		p.generatedTitle = title
	}
	if isNonNullJSON(env.Usage) {
		p.usage = append(json.RawMessage(nil), env.Usage...)
	}

	if env.Type == "message" || len(env.Content) > 0 {
		for _, rawBlock := range env.Content {
			var block conversationSyncReplyBlock
			if common.Unmarshal(rawBlock, &block) != nil {
				continue
			}
			switch block.Type {
			case "text", "thinking", "server_tool_use", "web_search_tool_result", "web_fetch_tool_result":
				p.blocks = append(p.blocks, block)
			case "tool_use":
				p.prefix = false
			}
		}
		if env.StopReason != "" {
			p.stopReason = env.StopReason
		}
		if isNonNullJSON(env.StopDetails) {
			p.stopDetails = append(json.RawMessage(nil), env.StopDetails...)
		}
		p.sawDone = true
		return
	}

	if len(env.Choices) > 0 {
		ch := env.Choices[0]
		reasoning := ch.Message.ReasoningContent
		if reasoning == "" {
			reasoning = ch.Message.Reasoning
		}
		if reasoning != "" {
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type:     "thinking",
				Thinking: reasoning,
			})
		}
		if ch.Message.Content != "" {
			p.blocks = append(p.blocks, conversationSyncReplyBlock{
				Type: "text",
				Text: ch.Message.Content,
			})
		}
		if ch.FinishReason != "" {
			p.stopReason = mapOpenAIFinishReason(ch.FinishReason)
		}
		p.sawDone = true
	}
}

func persistConversationSyncTurn(
	convID string,
	userID int,
	userMsgID string,
	assistantMsgID string,
	parentMsgID string,
	latestUserText string,
	reqModel string,
	attachmentsJSON string,
	metaHeader conversationSyncMetaHeader,
	turnStartMs int64,
	reqCanceled bool,
	parser *conversationSyncStreamParser,
) {
	defer func() {
		if r := recover(); r != nil {
			common.SysError(fmt.Sprintf("conversation sync persist panic (conv=%s, user=%d): %v", convID, userID, r))
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), conversationSyncPersistTimeout)
	defer cancel()

	nowMs := time.Now().UnixMilli()
	assistantCreatedAt := max(nowMs, turnStartMs+1)

	// 1. Insert user message (idempotent when X-User-Message-Id already exists for this conv+user).
	if latestUserText != "" || attachmentsJSON != "" {
		userMetaJSON := ""
		if parentMsgID != "" {
			if encoded, err := common.Marshal(map[string]any{"parentId": parentMsgID}); err == nil {
				userMetaJSON = string(encoded)
			}
		}
		userMsg := &model.ConversationMessage{
			ID:             userMsgID,
			ConversationID: convID,
			UserID:         userID,
			Role:           "user",
			Content:        model.LongText(latestUserText),
			Attachments:    attachmentsJSON,
			Metadata:       model.LongText(userMetaJSON),
			CreatedAt:      turnStartMs,
		}
		if err := model.InsertConversationMessageIfAbsent(ctx, userMsg); err != nil {
			common.SysError(fmt.Sprintf("conversation sync insert user message failed (conv=%s, msg=%s): %v", convID, userMsgID, err))
		}
	}

	// 2. Finalize blocks and status for assistant message.
	status := "interrupted"
	switch {
	case parser.sawError:
		status = "error"
	case parser.sawDone:
		status = "done"
	case reqCanceled:
		status = "stopped"
	}

	settledBlocks := settleConversationSyncBlocks(parser.blocks, parser.stopReason, nowMs)
	assistantPlainText := joinConversationSyncTextBlocks(settledBlocks)

	effectiveModel := reqModel
	if metaHeader.Model != nil && strings.TrimSpace(*metaHeader.Model) != "" {
		effectiveModel = strings.TrimSpace(*metaHeader.Model)
	}
	if effectiveModel == "" {
		effectiveModel = strings.TrimSpace(parser.responseModel)
	}

	if len(settledBlocks) > 0 || assistantPlainText != "" || status == "done" || status == "error" {
		meta := conversationSyncAssistantMetadata{
			Status:      status,
			Prefix:      parser.prefix,
			ParentID:    userMsgID,
			Model:       effectiveModel,
			Thinking:    metaHeader.Thinking,
			Search:      metaHeader.Search,
			Blocks:      settledBlocks,
			StopReason:  parser.stopReason,
			StopDetails: parser.stopDetails,
			Usage:       parser.usage,
		}
		if metaHeader.LatestReminder != nil && *metaHeader.LatestReminder != "" {
			meta.LatestReminder = *metaHeader.LatestReminder
		}
		if status == "error" && parser.errorMessage != "" {
			meta.Error = &conversationSyncReplyError{Message: parser.errorMessage}
		}

		encodedMeta, err := common.Marshal(meta)
		if err != nil {
			common.SysError(fmt.Sprintf("conversation sync marshal assistant metadata failed (conv=%s): %v", convID, err))
		} else {
			assistantMsg := &model.ConversationMessage{
				ID:             assistantMsgID,
				ConversationID: convID,
				UserID:         userID,
				Role:           "assistant",
				Content:        model.LongText(assistantPlainText),
				Metadata:       model.LongText(string(encodedMeta)),
				CreatedAt:      assistantCreatedAt,
			}
			if err := model.UpsertConversationMessage(ctx, assistantMsg, func(existing *model.ConversationMessage) (model.LongText, model.LongText) {
				return mergeContinuedAssistantMessage(existing, assistantPlainText, meta, nowMs)
			}); err != nil {
				common.SysError(fmt.Sprintf("conversation sync upsert assistant message failed (conv=%s, msg=%s): %v", convID, assistantMsgID, err))
			}
		}
	}

	// 3. Touch conversation updated_at, fill model if empty, and apply first-turn auto-title when title == ''.
	autoTitle := strings.TrimSpace(parser.generatedTitle)
	if autoTitle != "" {
		autoTitle = truncateRunes(autoTitle, 255)
	} else if latestUserText != "" {
		autoTitle = buildConversationFallbackTitle(latestUserText, conversationAutoTitleFallback)
	}
	convModel := truncateRunes(effectiveModel, 128)
	if err := model.TouchConversationAfterMessage(ctx, convID, userID, assistantCreatedAt, convModel, autoTitle); err != nil {
		common.SysError(fmt.Sprintf("conversation sync touch conversation failed (conv=%s): %v", convID, err))
	}
}

func settleConversationSyncBlocks(blocks []conversationSyncReplyBlock, stopReason string, nowMs int64) []conversationSyncReplyBlock {
	if len(blocks) == 0 {
		return nil
	}
	out := make([]conversationSyncReplyBlock, 0, len(blocks))
	for _, block := range blocks {
		if stopReason == "refusal" && (block.Type == "thinking" || block.Type == "text") {
			continue
		}
		if block.Type == "thinking" && block.StartedAt != nil && block.EndedAt == nil {
			endedAt := nowMs
			block.EndedAt = &endedAt
		}
		out = append(out, block)
	}
	return out
}

func joinConversationSyncTextBlocks(blocks []conversationSyncReplyBlock) string {
	var sb strings.Builder
	for _, block := range blocks {
		if block.Type == "text" {
			sb.WriteString(block.Text)
		}
	}
	return sb.String()
}

func mergeContinuedAssistantMessage(
	existing *model.ConversationMessage,
	newPlainText string,
	newMeta conversationSyncAssistantMetadata,
	nowMs int64,
) (model.LongText, model.LongText) {
	var merged conversationSyncAssistantMetadata
	if trimmed := strings.TrimSpace(string(existing.Metadata)); trimmed != "" {
		_ = common.Unmarshal([]byte(trimmed), &merged)
	}
	merged.Blocks = settleConversationSyncBlocks(append(merged.Blocks, newMeta.Blocks...), newMeta.StopReason, nowMs)
	merged.Status = newMeta.Status
	merged.Prefix = (merged.Prefix || len(existing.Metadata) == 0) && newMeta.Prefix
	if newMeta.StopReason != "" {
		merged.StopReason = newMeta.StopReason
	}
	if isNonNullJSON(newMeta.StopDetails) {
		merged.StopDetails = newMeta.StopDetails
	}
	if isNonNullJSON(newMeta.Usage) {
		merged.Usage = newMeta.Usage
	}
	merged.Error = newMeta.Error
	if merged.ParentID == "" {
		merged.ParentID = newMeta.ParentID
	}
	if merged.Model == "" {
		merged.Model = newMeta.Model
	}
	if merged.Thinking == nil {
		merged.Thinking = newMeta.Thinking
	}
	if merged.Search == nil {
		merged.Search = newMeta.Search
	}
	if merged.LatestReminder == "" {
		merged.LatestReminder = newMeta.LatestReminder
	}

	mergedText := string(existing.Content) + newPlainText
	if newMeta.StopReason == "refusal" {
		mergedText = joinConversationSyncTextBlocks(merged.Blocks)
	}

	encoded, err := common.Marshal(merged)
	if err != nil {
		return model.LongText(mergedText), existing.Metadata
	}
	return model.LongText(mergedText), model.LongText(string(encoded))
}

func buildConversationFallbackTitle(text string, maxRunes int) string {
	cleaned := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(cleaned) <= maxRunes {
		return cleaned
	}
	return string([]rune(cleaned)[:maxRunes])
}

func mapOpenAIFinishReason(reason string) string {
	switch reason {
	case "stop":
		return "end_turn"
	case "length":
		return "max_tokens"
	case "tool_calls":
		return "tool_use"
	case "content_filter":
		return "refusal"
	default:
		return reason
	}
}

func extractConversationSyncErrorMessage(raw json.RawMessage) string {
	if !isNonNullJSON(raw) {
		return ""
	}
	var obj struct {
		Message string `json:"message"`
	}
	if common.Unmarshal(raw, &obj) == nil && obj.Message != "" {
		return obj.Message
	}
	var plain string
	if common.Unmarshal(raw, &plain) == nil {
		return plain
	}
	return ""
}

func isNonNullJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}
