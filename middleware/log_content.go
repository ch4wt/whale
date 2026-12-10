package middleware

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/gin-gonic/gin"
)

const (
	logChatContentKey        = "log_chat_content"
	maxCaptureChatContentLen = 256 * 1024
)

type restoredReadCloser struct {
	io.Reader
	io.Closer
}

// CaptureChatContent 把请求里的对话内容暂存到上下文，供计费日志记录
// 只在开关打开时才读取并保存
func CaptureChatContent() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !enabledLogChatContent() || c.Request == nil || c.Request.Body == nil {
			c.Next()
			return
		}
		path := c.Request.URL.Path
		contentType := strings.ToLower(c.Request.Header.Get("Content-Type"))
		if strings.Contains(contentType, "multipart/form-data") ||
			path == "/v1/files" ||
			strings.HasPrefix(path, "/v1/files/") ||
			strings.HasPrefix(path, "/v1/tools/asr") ||
			strings.HasPrefix(path, "/v1/tools/tts") {
			c.Next()
			return
		}

		origBody := c.Request.Body
		raw, err := io.ReadAll(io.LimitReader(origBody, maxCaptureChatContentLen+1))
		if err != nil {
			c.Request.Body = restoredReadCloser{
				Reader: io.MultiReader(bytes.NewReader(raw), origBody),
				Closer: origBody,
			}
			c.Next()
			return
		}
		// Never truncate c.Request.Body: when the payload exceeds the capture
		// cap, splice the peeked prefix back in front of the remaining stream.
		if len(raw) > maxCaptureChatContentLen {
			c.Request.Body = restoredReadCloser{
				Reader: io.MultiReader(bytes.NewReader(raw), origBody),
				Closer: origBody,
			}
			c.Next()
			return
		}
		_ = origBody.Close()
		c.Request.Body = io.NopCloser(bytes.NewReader(raw))

		var payload struct {
			Messages []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
		}
		if common.Unmarshal(raw, &payload) == nil && len(payload.Messages) > 0 {
			// 只记录用户这一轮的新输入，不存助手回复和历史上下文
			var lastUser string
			for _, msg := range payload.Messages {
				if msg.Role != "user" {
					continue
				}
				text := string(msg.Content)
				var plain string
				if common.Unmarshal(msg.Content, &plain) == nil {
					text = plain
				}
				lastUser = text
			}
			if lastUser != "" {
				parts := []map[string]string{{"role": "user", "content": lastUser}}
				if encoded, err := common.Marshal(parts); err == nil {
					c.Set(logChatContentKey, string(encoded))
				}
			}
		}
		c.Next()
	}
}

// ChatContentFromContext 取出暂存的对话内容
func ChatContentFromContext(c *gin.Context) string {
	value, ok := c.Get(logChatContentKey)
	if !ok {
		return ""
	}
	text, _ := value.(string)
	return text
}
