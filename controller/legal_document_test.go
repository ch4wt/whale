package controller

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/system_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLegalDocumentsPublishLatestContent(t *testing.T) {
	settings := system_setting.GetLegalSettings()
	original := *settings
	t.Cleanup(func() { *settings = original })

	for _, tc := range []struct {
		path    string
		title   string
		handler gin.HandlerFunc
		content *string
	}{
		{"/api/user-agreement", "# 小虎鲸用户服务协议", GetUserAgreement, &settings.UserAgreement},
		{"/api/privacy-policy", "# 小虎鲸隐私政策", GetPrivacyPolicy, &settings.PrivacyPolicy},
	} {
		t.Run(tc.path, func(t *testing.T) {
			router := gin.New()
			router.GET(tc.path, tc.handler)
			response := httptest.NewRecorder()
			router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, tc.path, nil))
			require.Equal(t, http.StatusOK, response.Code)
			var body struct {
				Success bool   `json:"success"`
				Data    string `json:"data"`
			}
			require.NoError(t, common.Unmarshal(response.Body.Bytes(), &body))
			assert.True(t, body.Success)
			assert.Contains(t, body.Data, tc.title)
			assert.Contains(t, body.Data, "2026年12月20日")
			etag := response.Header().Get("ETag")
			require.NotEmpty(t, etag)

			*tc.content = "# Updated agreement\n\n**New terms**"
			request := httptest.NewRequest(http.MethodGet, tc.path, nil)
			request.Header.Set("If-None-Match", etag)
			response = httptest.NewRecorder()
			router.ServeHTTP(response, request)
			require.Equal(t, http.StatusOK, response.Code)
			require.NoError(t, common.Unmarshal(response.Body.Bytes(), &body))
			assert.Equal(t, *tc.content, body.Data)
			assert.NotEqual(t, etag, response.Header().Get("ETag"))

			request = httptest.NewRequest(http.MethodGet, tc.path, nil)
			request.Header.Set("If-None-Match", response.Header().Get("ETag"))
			response = httptest.NewRecorder()
			router.ServeHTTP(response, request)
			assert.Equal(t, http.StatusNotModified, response.Code)

			*tc.content = ""
			response = httptest.NewRecorder()
			router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, tc.path, nil))
			require.NoError(t, common.Unmarshal(response.Body.Bytes(), &body))
			assert.Empty(t, body.Data, "explicitly cleared configuration must remain empty")
		})
	}
}
