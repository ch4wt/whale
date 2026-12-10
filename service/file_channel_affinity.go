package service

import (
	"strings"
	"sync"
	"time"

	"github.com/MoeForge/moego/ojson"
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/cachex"
	"github.com/samber/hot"
)

const (
	fileChannelBindingCacheNamespace = "new-api:file_channel_binding:v1"
	fileChannelBindingDefaultTTL     = 30 * 24 * time.Hour
	fileChannelBindingMaxEntries     = 100_000
)

// FileChannelBinding maps an upstream file_id returned by POST /v1/files to the
// originating channel, key slot, and user/token owner so DELETE/GET enforce
// ownership and POST /v1/messages pins to the same upstream account.
type FileChannelBinding struct {
	ChannelId int `json:"channel_id"`
	KeyIndex  int `json:"key_index"`
	UserId    int `json:"user_id"`
	TokenId   int `json:"token_id"`
}

var (
	fileChannelBindingCacheOnce sync.Once
	fileChannelBindingCache     *cachex.HybridCache[FileChannelBinding]
)

func getFileChannelBindingCache() *cachex.HybridCache[FileChannelBinding] {
	fileChannelBindingCacheOnce.Do(func() {
		fileChannelBindingCache = cachex.NewHybridCache[FileChannelBinding](cachex.HybridCacheConfig[FileChannelBinding]{
			Namespace: cachex.Namespace(fileChannelBindingCacheNamespace),
			Redis:     common.RDB,
			RedisEnabled: func() bool {
				return common.RedisEnabled && common.RDB != nil
			},
			RedisCodec: cachex.JSONCodec[FileChannelBinding]{},
			Memory: func() *hot.HotCache[string, FileChannelBinding] {
				return hot.NewHotCache[string, FileChannelBinding](hot.LRU, fileChannelBindingMaxEntries).
					WithTTL(fileChannelBindingDefaultTTL).
					WithJanitor().
					Build()
			},
		})
	})
	return fileChannelBindingCache
}

// SaveFileChannelBinding stores a file_id -> channel/owner binding.
func SaveFileChannelBinding(fileID string, binding FileChannelBinding) {
	fileID = strings.TrimSpace(fileID)
	if fileID == "" || binding.ChannelId <= 0 {
		return
	}
	_ = getFileChannelBindingCache().SetWithTTL(fileID, binding, fileChannelBindingDefaultTTL)
}

// GetFileChannelBinding looks up a file_id -> channel/owner binding.
func GetFileChannelBinding(fileID string) (FileChannelBinding, bool) {
	fileID = strings.TrimSpace(fileID)
	if fileID == "" {
		return FileChannelBinding{}, false
	}
	binding, found, err := getFileChannelBindingCache().Get(fileID)
	if err != nil || !found {
		return FileChannelBinding{}, false
	}
	return binding, true
}

// DeleteFileChannelBinding removes a stored file_id binding.
func DeleteFileChannelBinding(fileID string) {
	fileID = strings.TrimSpace(fileID)
	if fileID == "" {
		return
	}
	_, _ = getFileChannelBindingCache().DeleteMany([]string{fileID})
}

// ExtractAnthropicFileIDs scans an Anthropic /v1/messages JSON payload for
// content blocks referencing source.type == "file" with a non-empty file_id.
func ExtractAnthropicFileIDs(body []byte) []string {
	if len(body) == 0 {
		return nil
	}
	messages := ojson.GetBytes(body, "messages")
	if !messages.IsArray() {
		return nil
	}

	var ids []string
	seen := make(map[string]struct{})
	appendFromBlocks := func(blocks ojson.Result) {
		if !blocks.IsArray() {
			return
		}
		blocks.ForEach(func(_, block ojson.Result) bool {
			if block.Get("source.type").String() == "file" {
				if id := strings.TrimSpace(block.Get("source.file_id").String()); id != "" {
					if _, exists := seen[id]; !exists {
						seen[id] = struct{}{}
						ids = append(ids, id)
					}
				}
			}
			return true
		})
	}

	messages.ForEach(func(_, msg ojson.Result) bool {
		content := msg.Get("content")
		appendFromBlocks(content)
		if content.IsArray() {
			content.ForEach(func(_, block ojson.Result) bool {
				if inner := block.Get("content"); inner.IsArray() {
					appendFromBlocks(inner)
				}
				return true
			})
		}
		return true
	})
	return ids
}
