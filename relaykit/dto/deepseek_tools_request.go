package dto

import (
	"encoding/json"
	"net/http"

	"github.com/QuantumNous/new-api/relaykit/types"
)

// DeepSeekToolsRequest is a DeepSeek Search or Fetch API request
// (/v1/tools/search, /v1/tools/fetch). The body names no model; Model holds
// the routing name. RawBody preserves the original JSON so the body is
// forwarded with unknown fields intact.
type DeepSeekToolsRequest struct {
	Model   string          `json:"model,omitempty"`
	RawBody json.RawMessage `json:"-"`
}

func (r *DeepSeekToolsRequest) GetTokenCountMeta() *types.TokenCountMeta {
	return &types.TokenCountMeta{
		CombineText: string(r.RawBody),
		TokenType:   types.TokenTypeTokenizer,
	}
}

func (r *DeepSeekToolsRequest) IsStream(_ *http.Request) bool {
	return false
}

func (r *DeepSeekToolsRequest) SetModelName(modelName string) {
	if modelName != "" {
		r.Model = modelName
	}
}

// DeepSeekToolsASRRequest is a DeepSeek Tools ASR API request (/v1/tools/asr).
// The request carries multipart/form-data audio with no model in the body; Model
// holds the routing name, and FileSize / AudioDurationSec record validated bounds.
type DeepSeekToolsASRRequest struct {
	Model            string  `json:"model,omitempty"`
	FileSize         int64   `json:"-"`
	AudioDurationSec float64 `json:"-"`
}

func (r *DeepSeekToolsASRRequest) GetTokenCountMeta() *types.TokenCountMeta {
	return &types.TokenCountMeta{
		TokenType: types.TokenTypeTokenizer,
	}
}

func (r *DeepSeekToolsASRRequest) IsStream(_ *http.Request) bool {
	return false
}

func (r *DeepSeekToolsASRRequest) SetModelName(modelName string) {
	if modelName != "" {
		r.Model = modelName
	}
}

// DeepSeekToolsTTSRequest is a DeepSeek Tools TTS API request (/v1/tools/tts).
// The body names no model; Model holds the routing name. RawBody preserves the
// original JSON so the body is forwarded with unknown fields intact, and
// BilledChars records the validated billed character count.
type DeepSeekToolsTTSRequest struct {
	Model       string          `json:"model,omitempty"`
	Text        string          `json:"text"`
	VoiceID     string          `json:"voice_id,omitempty"`
	Format      string          `json:"format,omitempty"`
	RawBody     json.RawMessage `json:"-"`
	BilledChars int             `json:"-"`
}

func (r *DeepSeekToolsTTSRequest) GetTokenCountMeta() *types.TokenCountMeta {
	return &types.TokenCountMeta{
		TokenType: types.TokenTypeTokenizer,
	}
}

func (r *DeepSeekToolsTTSRequest) IsStream(_ *http.Request) bool {
	return false
}

func (r *DeepSeekToolsTTSRequest) SetModelName(modelName string) {
	if modelName != "" {
		r.Model = modelName
	}
}
