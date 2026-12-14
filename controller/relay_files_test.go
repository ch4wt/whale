package controller

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func setupRelayFilesTestDB(t *testing.T) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	require.NoError(t, i18n.Init())
	service.InitHttpClient()

	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousCache, previousRedis, previousSQLite := common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousType, previousLogType)
		common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath = previousCache, previousRedis, previousSQLite
	})

	t.Setenv("SQL_DSN", "")
	t.Setenv("LOG_SQL_DSN", "")
	common.MemoryCacheEnabled = false
	common.RedisEnabled = false
	common.SQLitePath = filepath.Join(t.TempDir(), "relay-files.db")
	require.NoError(t, model.InitDB())
	sqlDB, err := model.DB.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
	model.LOG_DB = model.DB
	common.SetLogDatabaseType(common.MainDatabaseType())
	require.NoError(t, model.DB.AutoMigrate(
		&model.Option{},
		&model.User{},
		&model.Token{},
		&model.Channel{},
		&model.Ability{},
		&model.Log{},
		&model.UserSubscription{},
		&model.SubscriptionPlan{},
		&model.QuotaData{},
	))
}

func buildFilesMultipart(t *testing.T, purpose, filename string, data []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if purpose != "" {
		require.NoError(t, writer.WriteField("purpose", purpose))
	}
	part, err := writer.CreateFormFile("file", filename)
	require.NoError(t, err)
	_, err = part.Write(data)
	require.NoError(t, err)
	require.NoError(t, writer.Close())
	return buf.Bytes(), writer.FormDataContentType()
}

func TestRelayFilesEndToEnd(t *testing.T) {
	setupRelayFilesTestDB(t)

	var lastMethod, lastPath, lastQuery, lastAuth, lastBeta, lastContentType string
	var lastBody []byte
	var nextStatus int
	var nextContentType string
	var nextRespBody []byte

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastMethod = r.Method
		lastPath = r.URL.Path
		lastQuery = r.URL.RawQuery
		lastAuth = r.Header.Get("Authorization")
		lastBeta = r.Header.Get("anthropic-beta")
		lastContentType = r.Header.Get("Content-Type")
		lastBody, _ = io.ReadAll(r.Body)

		if nextContentType != "" {
			w.Header().Set("Content-Type", nextContentType)
		} else {
			w.Header().Set("Content-Type", "application/json")
		}
		if nextStatus == 0 {
			w.WriteHeader(http.StatusOK)
		} else {
			w.WriteHeader(nextStatus)
		}
		_, _ = w.Write(nextRespBody)
	}))
	t.Cleanup(upstream.Close)

	baseURL := upstream.URL
	ch := &model.Channel{
		Name:    "deepseek-files",
		Type:    constant.ChannelTypeDeepSeek,
		Key:     "sk-ds-upstream-key",
		BaseURL: &baseURL,
		Status:  common.ChannelStatusEnabled,
		Models:  "deepseek-flash",
		Group:   "default",
	}
	require.NoError(t, ch.Insert())

	ownerUser := &model.User{Username: "files-owner", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 100000, AffCode: "aff-owner"}
	require.NoError(t, model.DB.Create(ownerUser).Error)
	otherUser := &model.User{Username: "files-other", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 100000, AffCode: "aff-other"}
	require.NoError(t, model.DB.Create(otherUser).Error)

	ownerToken := &model.Token{
		UserId:         ownerUser.Id,
		Key:            "ownerfiletokenkey1234567890",
		Status:         common.TokenStatusEnabled,
		Name:           "owner-token",
		UnlimitedQuota: true,
		ExpiredTime:    -1,
	}
	require.NoError(t, model.DB.Create(ownerToken).Error)
	otherToken := &model.Token{
		UserId:         otherUser.Id,
		Key:            "otherfiletokenkey1234567890",
		Status:         common.TokenStatusEnabled,
		Name:           "other-token",
		UnlimitedQuota: true,
		ExpiredTime:    -1,
	}
	require.NoError(t, model.DB.Create(otherToken).Error)

	router := gin.New()
	router.Use(middleware.BodyStorageCleanup())
	filesGroup := router.Group("/v1/files")
	filesGroup.Use(middleware.TokenAuth())
	{
		filesGroup.POST("", RelayUploadFile)
		filesGroup.GET("", RelayListFiles)
		filesGroup.DELETE("/:id", RelayDeleteFile)
		filesGroup.GET("/:id/content", RelayGetFileContent)
	}

	t.Run("POST /v1/files accepts x-api-key, forwards multipart + anthropic-beta, and saves affinity", func(t *testing.T) {
		payload := bytes.Repeat([]byte("P"), 320*1024) // >256 KiB payload preserved intact
		bodyBytes, contentType := buildFilesMultipart(t, "rich_layout_recognition", "report.pdf", payload)
		nextStatus = http.StatusOK
		nextContentType = "application/json"
		nextRespBody = []byte(`{"id":"file-api-pdf-1","type":"file","filename":"report.pdf","size_bytes":327680}`)

		req := httptest.NewRequest(http.MethodPost, "/v1/files", bytes.NewReader(bodyBytes))
		req.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		req.Header.Set("anthropic-beta", "files-api-2025-04-14")
		req.Header.Set("Content-Type", contentType)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)

		require.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, http.MethodPost, lastMethod)
		assert.Equal(t, "/anthropic/v1/files", lastPath)
		assert.Equal(t, "Bearer sk-ds-upstream-key", lastAuth)
		assert.Equal(t, "files-api-2025-04-14", lastBeta)
		assert.Equal(t, contentType, lastContentType)
		assert.Equal(t, bodyBytes, lastBody)
		assert.JSONEq(t, string(nextRespBody), w.Body.String())

		binding, found := service.GetFileChannelBinding("file-api-pdf-1")
		require.True(t, found)
		assert.Equal(t, ch.Id, binding.ChannelId)
		assert.Equal(t, ownerUser.Id, binding.UserId)
		assert.Equal(t, ownerToken.Id, binding.TokenId)
	})

	t.Run("POST /v1/files preserves upstream 400 error JSON verbatim", func(t *testing.T) {
		bodyBytes, contentType := buildFilesMultipart(t, "user_data", "bad.txt", []byte("corrupt"))
		nextStatus = http.StatusBadRequest
		nextContentType = "application/json"
		nextRespBody = []byte(`{"type":"error","error":{"type":"invalid_request_error","message":"storageLimit exceeded"}}`)

		req := httptest.NewRequest(http.MethodPost, "/v1/files", bytes.NewReader(bodyBytes))
		req.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		req.Header.Set("anthropic-beta", "files-api-2025-04-14")
		req.Header.Set("Content-Type", contentType)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)

		require.Equal(t, http.StatusBadRequest, w.Code)
		assert.Equal(t, string(nextRespBody), w.Body.String())
	})

	t.Run("GET /v1/files proxies query string and filters strictly to caller-owned files", func(t *testing.T) {
		nextStatus = http.StatusOK
		nextContentType = "application/json"
		nextRespBody = []byte(`{"data":[{"id":"file-api-pdf-1","filename":"report.pdf"},{"id":"file-api-someone-else","filename":"secret.txt"}],"first_id":"file-api-pdf-1","last_id":"file-api-someone-else","has_more":false}`)

		// Owner sees only their own file and first_id/last_id are updated.
		ownerReq := httptest.NewRequest(http.MethodGet, "/v1/files?limit=10", nil)
		ownerReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		ownerReq.Header.Set("anthropic-beta", "files-api-2025-04-14")
		ownerW := httptest.NewRecorder()
		router.ServeHTTP(ownerW, ownerReq)

		require.Equal(t, http.StatusOK, ownerW.Code)
		assert.Equal(t, http.MethodGet, lastMethod)
		assert.Equal(t, "/anthropic/v1/files", lastPath)
		assert.Equal(t, "limit=10", lastQuery)
		assert.JSONEq(t, `{"data":[{"id":"file-api-pdf-1","filename":"report.pdf"}],"first_id":"file-api-pdf-1","last_id":"file-api-pdf-1","has_more":false}`, ownerW.Body.String())

		// Other user must NOT see owner's files.
		otherReq := httptest.NewRequest(http.MethodGet, "/v1/files", nil)
		otherReq.Header.Set("x-api-key", "sk-"+otherToken.Key)
		otherReq.Header.Set("anthropic-beta", "files-api-2025-04-14")
		otherW := httptest.NewRecorder()
		router.ServeHTTP(otherW, otherReq)

		require.Equal(t, http.StatusOK, otherW.Code)
		assert.JSONEq(t, `{"data":[],"first_id":null,"last_id":null,"has_more":false}`, otherW.Body.String())
	})

	t.Run("GET /v1/files/:id/content enforces ownership and streams content", func(t *testing.T) {
		// Another user must be rejected with 403.
		forbiddenReq := httptest.NewRequest(http.MethodGet, "/v1/files/file-api-pdf-1/content", nil)
		forbiddenReq.Header.Set("x-api-key", "sk-"+otherToken.Key)
		forbiddenW := httptest.NewRecorder()
		router.ServeHTTP(forbiddenW, forbiddenReq)
		assert.Equal(t, http.StatusForbidden, forbiddenW.Code)

		// Owner receives streamed upstream content.
		nextStatus = http.StatusOK
		nextContentType = "application/pdf"
		nextRespBody = []byte("%PDF-1.7-stream-bytes")
		ownerReq := httptest.NewRequest(http.MethodGet, "/v1/files/file-api-pdf-1/content", nil)
		ownerReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		ownerReq.Header.Set("anthropic-beta", "files-api-2025-04-14")
		ownerW := httptest.NewRecorder()
		router.ServeHTTP(ownerW, ownerReq)

		require.Equal(t, http.StatusOK, ownerW.Code)
		assert.Equal(t, "/anthropic/v1/files/file-api-pdf-1/content", lastPath)
		assert.Equal(t, "application/pdf", ownerW.Header().Get("Content-Type"))
		assert.Equal(t, "%PDF-1.7-stream-bytes", ownerW.Body.String())
	})

	t.Run("DELETE /v1/files/:id enforces ownership, routes to originating channel, and deletes binding", func(t *testing.T) {
		// Another user must be rejected with 403.
		forbiddenReq := httptest.NewRequest(http.MethodDelete, "/v1/files/file-api-pdf-1", nil)
		forbiddenReq.Header.Set("x-api-key", "sk-"+otherToken.Key)
		forbiddenW := httptest.NewRecorder()
		router.ServeHTTP(forbiddenW, forbiddenReq)
		assert.Equal(t, http.StatusForbidden, forbiddenW.Code)

		// Unknown file returns 404.
		missingReq := httptest.NewRequest(http.MethodDelete, "/v1/files/file-api-does-not-exist", nil)
		missingReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		missingW := httptest.NewRecorder()
		router.ServeHTTP(missingW, missingReq)
		assert.Equal(t, http.StatusNotFound, missingW.Code)

		// Owner delete succeeds and clears binding.
		nextStatus = http.StatusOK
		nextContentType = "application/json"
		nextRespBody = []byte(`{"id":"file-api-pdf-1","type":"file_deleted"}`)
		ownerReq := httptest.NewRequest(http.MethodDelete, "/v1/files/file-api-pdf-1", nil)
		ownerReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		ownerReq.Header.Set("anthropic-beta", "files-api-2025-04-14")
		ownerW := httptest.NewRecorder()
		router.ServeHTTP(ownerW, ownerReq)

		require.Equal(t, http.StatusOK, ownerW.Code)
		assert.Equal(t, http.MethodDelete, lastMethod)
		assert.Equal(t, "/anthropic/v1/files/file-api-pdf-1", lastPath)
		assert.Equal(t, string(nextRespBody), ownerW.Body.String())

		_, stillFound := service.GetFileChannelBinding("file-api-pdf-1")
		assert.False(t, stillFound)
	})

	t.Run("rejects invalid file_id characters and fails closed on zero-owner binding", func(t *testing.T) {
		for _, badID := range []string{"..", ".", "file?x=1", "file#frag", "file%20name", "file bad"} {
			assert.False(t, isValidFileID(badID), "expected %q to be rejected", badID)
		}
		assert.True(t, isValidFileID("file-api-abc_123.pdf"))

		// HTTP path smuggling attempt with encoded characters must be rejected with 400.
		badReq := httptest.NewRequest(http.MethodDelete, "/v1/files/file%3Fx=1", nil)
		badReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		badW := httptest.NewRecorder()
		router.ServeHTTP(badW, badReq)
		assert.Equal(t, http.StatusBadRequest, badW.Code)

		// Binding with UserId == 0 must fail closed with 403.
		const zeroOwnerID = "file-api-zero-owner"
		service.SaveFileChannelBinding(zeroOwnerID, service.FileChannelBinding{
			ChannelId: ch.Id,
			KeyIndex:  0,
			UserId:    0,
		})
		t.Cleanup(func() { service.DeleteFileChannelBinding(zeroOwnerID) })

		zeroReq := httptest.NewRequest(http.MethodDelete, "/v1/files/"+zeroOwnerID, nil)
		zeroReq.Header.Set("x-api-key", "sk-"+ownerToken.Key)
		zeroW := httptest.NewRecorder()
		router.ServeHTTP(zeroW, zeroReq)
		assert.Equal(t, http.StatusForbidden, zeroW.Code)
	})
}

func buildTestOfficeZip(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		require.NoError(t, err)
		_, err = w.Write(content)
		require.NoError(t, err)
	}
	require.NoError(t, zw.Close())
	return buf.Bytes()
}

func buildTestPDF(pages int) []byte {
	var sb strings.Builder
	sb.WriteString("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
	fmt.Fprintf(&sb, "2 0 obj\n<< /Type /Pages /Count %d >>\nendobj\n", pages)
	for i := range pages {
		fmt.Fprintf(&sb, "%d 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n", i+3)
	}
	return []byte(sb.String())
}

func TestRelayFilesOCRBillingEndToEnd(t *testing.T) {
	setupRelayFilesTestDB(t)

	prevLogConsume := common.LogConsumeEnabled
	common.LogConsumeEnabled = true
	t.Cleanup(func() { common.LogConsumeEnabled = prevLogConsume })

	var upstreamCalls int
	var nextStatus int
	var nextRespBody []byte

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if nextStatus == 0 {
			w.WriteHeader(http.StatusOK)
		} else {
			w.WriteHeader(nextStatus)
		}
		_, _ = w.Write(nextRespBody)
	}))
	t.Cleanup(upstream.Close)

	baseURL := upstream.URL
	ch := &model.Channel{
		Name:    "deepseek-files-billing",
		Type:    constant.ChannelTypeDeepSeek,
		Key:     "sk-ds-billing-key",
		BaseURL: &baseURL,
		Status:  common.ChannelStatusEnabled,
		Models:  constant.DeepSeekFilesOCRModel + ",deepseek-flash",
		Group:   "default",
	}
	require.NoError(t, ch.Insert())

	userA := &model.User{Username: "ocr-user-a", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 50000, AffCode: "ocr-a"}
	require.NoError(t, model.DB.Create(userA).Error)
	userB := &model.User{Username: "ocr-user-b", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 50000, AffCode: "ocr-b"}
	require.NoError(t, model.DB.Create(userB).Error)
	poorUser := &model.User{Username: "ocr-user-poor", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", Quota: 100, AffCode: "ocr-poor"}
	require.NoError(t, model.DB.Create(poorUser).Error)

	tokenA := &model.Token{
		UserId:         userA.Id,
		Key:            "ocra1234567890abcdefghij",
		Status:         common.TokenStatusEnabled,
		Name:           "token-a",
		UnlimitedQuota: false,
		RemainQuota:    20000,
		ExpiredTime:    -1,
	}
	require.NoError(t, model.DB.Create(tokenA).Error)
	tokenB := &model.Token{
		UserId:         userB.Id,
		Key:            "ocrb1234567890abcdefghij",
		Status:         common.TokenStatusEnabled,
		Name:           "token-b",
		UnlimitedQuota: true,
		ExpiredTime:    -1,
	}
	require.NoError(t, model.DB.Create(tokenB).Error)
	poorToken := &model.Token{
		UserId:         poorUser.Id,
		Key:            "ocrp1234567890abcdefghij",
		Status:         common.TokenStatusEnabled,
		Name:           "token-poor",
		UnlimitedQuota: true,
		ExpiredTime:    -1,
	}
	require.NoError(t, model.DB.Create(poorToken).Error)

	router := gin.New()
	router.Use(middleware.BodyStorageCleanup())
	filesGroup := router.Group("/v1/files")
	filesGroup.Use(middleware.TokenAuth())
	{
		filesGroup.POST("", RelayUploadFile)
	}

	uploadReq := func(tokenKey, purpose, filename string, data []byte) *httptest.ResponseRecorder {
		bodyBytes, contentType := buildFilesMultipart(t, purpose, filename, data)
		req := httptest.NewRequest(http.MethodPost, "/v1/files", bytes.NewReader(bodyBytes))
		req.Header.Set("x-api-key", "sk-"+tokenKey)
		req.Header.Set("anthropic-beta", "files-api-2025-04-14")
		req.Header.Set("Content-Type", contentType)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	t.Run("PDF, DOCX, PPTX, and explicit-OCR images settle per page per user", func(t *testing.T) {
		nextStatus = http.StatusOK
		nextRespBody = []byte(`{"id":"file-ocr-pdf-4","type":"file","filename":"doc.pdf","size_bytes":256}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-ocr-pdf-4") })

		// 4 pages * ¥1.5/1K pages * 500,000 = 3,000 quota
		w := uploadReq(tokenA.Key, "rich_layout_recognition", "doc.pdf", buildTestPDF(4))
		require.Equal(t, http.StatusOK, w.Code)

		var gotUserA model.User
		require.NoError(t, model.DB.First(&gotUserA, userA.Id).Error)
		assert.Equal(t, 50000-3000, gotUserA.Quota)
		assert.Equal(t, 3000, gotUserA.UsedQuota)
		assert.Equal(t, 1, gotUserA.RequestCount)

		var gotTokenA model.Token
		require.NoError(t, model.DB.First(&gotTokenA, tokenA.Id).Error)
		assert.Equal(t, 20000-3000, gotTokenA.RemainQuota)

		var logs []model.Log
		require.NoError(t, model.DB.Where("user_id = ? AND type = ?", userA.Id, model.LogTypeConsume).Find(&logs).Error)
		require.Len(t, logs, 1)
		assert.Equal(t, constant.DeepSeekFilesOCRModel, logs[0].ModelName)
		assert.Equal(t, 0, logs[0].PromptTokens)
		assert.Contains(t, logs[0].Other, `"billing_quantity":4`)
		assert.Equal(t, 3000, logs[0].Quota)

		// User B uploads 7-page DOCX (5,250 quota) and 3-slide PPTX (2,250 quota).
		docx := buildTestOfficeZip(t, map[string][]byte{
			"docProps/app.xml":  []byte(`<?xml version="1.0"?><Properties><Pages>7</Pages></Properties>`),
			"word/document.xml": []byte(`<w:document/>`),
		})
		nextRespBody = []byte(`{"id":"file-ocr-docx-7","type":"file","filename":"contract.docx","size_bytes":512}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-ocr-docx-7") })
		w = uploadReq(tokenB.Key, "text_recognition", "contract.docx", docx)
		require.Equal(t, http.StatusOK, w.Code)

		pptx := buildTestOfficeZip(t, map[string][]byte{
			"ppt/presentation.xml":  []byte(`<p:presentation/>`),
			"ppt/slides/slide1.xml": []byte(`<p:sld/>`),
			"ppt/slides/slide2.xml": []byte(`<p:sld/>`),
			"ppt/slides/slide3.xml": []byte(`<p:sld/>`),
		})
		nextRespBody = []byte(`{"id":"file-ocr-pptx-3","type":"file","filename":"slides.pptx","size_bytes":512}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-ocr-pptx-3") })
		w = uploadReq(tokenB.Key, "rich_layout_recognition", "slides.pptx", pptx)
		require.Equal(t, http.StatusOK, w.Code)

		// Explicit OCR on image bills 1 page (113 quota).
		pngMagic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
		nextRespBody = []byte(`{"id":"file-ocr-img-1","type":"file","filename":"scan.png","size_bytes":12}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-ocr-img-1") })
		w = uploadReq(tokenB.Key, "text_recognition", "scan.png", pngMagic)
		require.Equal(t, http.StatusOK, w.Code)

		// Omitted purpose on image & user_data text file do NOT bill OCR pages.
		nextRespBody = []byte(`{"id":"file-vision-img","type":"file","filename":"photo.png","size_bytes":12}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-vision-img") })
		w = uploadReq(tokenB.Key, "", "photo.png", pngMagic)
		require.Equal(t, http.StatusOK, w.Code)

		nextRespBody = []byte(`{"id":"file-user-data-txt","type":"file","filename":"notes.txt","size_bytes":12}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-user-data-txt") })
		w = uploadReq(tokenB.Key, "user_data", "notes.txt", []byte("hello world!"))
		require.Equal(t, http.StatusOK, w.Code)

		var gotUserB model.User
		require.NoError(t, model.DB.First(&gotUserB, userB.Id).Error)
		expectedB := 5250 + 2250 + 750
		assert.Equal(t, 50000-expectedB, gotUserB.Quota)
		assert.Equal(t, expectedB, gotUserB.UsedQuota)
		assert.Equal(t, 3, gotUserB.RequestCount)
	})

	t.Run("insufficient quota rejects before hitting upstream", func(t *testing.T) {
		beforeCalls := upstreamCalls
		w := uploadReq(poorToken.Key, "rich_layout_recognition", "doc.pdf", buildTestPDF(4))
		assert.Equal(t, http.StatusForbidden, w.Code)
		assert.Equal(t, beforeCalls, upstreamCalls)

		var gotPoor model.User
		require.NoError(t, model.DB.First(&gotPoor, poorUser.Id).Error)
		assert.Equal(t, 100, gotPoor.Quota)
	})

	t.Run("upstream failure refunds pre-consumed quota and records no consume log", func(t *testing.T) {
		var beforeUser model.User
		require.NoError(t, model.DB.First(&beforeUser, userA.Id).Error)
		var beforeToken model.Token
		require.NoError(t, model.DB.First(&beforeToken, tokenA.Id).Error)

		nextStatus = http.StatusInternalServerError
		nextRespBody = []byte(`{"type":"error","error":{"type":"api_error","message":"upstream error"}}`)
		w := uploadReq(tokenA.Key, "rich_layout_recognition", "fail.pdf", buildTestPDF(4))
		require.Equal(t, http.StatusInternalServerError, w.Code)

		require.Eventually(t, func() bool {
			var u model.User
			var tk model.Token
			_ = model.DB.First(&u, userA.Id).Error
			_ = model.DB.First(&tk, tokenA.Id).Error
			return u.Quota == beforeUser.Quota && tk.RemainQuota == beforeToken.RemainQuota
		}, 3*time.Second, 20*time.Millisecond)
	})

	t.Run("upstream page_count settles delta cleanly and oversized metadata returns 400", func(t *testing.T) {
		var beforeUser model.User
		require.NoError(t, model.DB.First(&beforeUser, userA.Id).Error)

		nextStatus = http.StatusOK
		nextRespBody = []byte(`{"id":"file-ocr-override","type":"file","filename":"override.pdf","size_bytes":128,"page_count":10}`)
		t.Cleanup(func() { service.DeleteFileChannelBinding("file-ocr-override") })

		w := uploadReq(tokenA.Key, "rich_layout_recognition", "override.pdf", buildTestPDF(2))
		require.Equal(t, http.StatusOK, w.Code)

		// Settled at 10 pages = 7,500 quota (¥0.015) despite 2-page pre-consume.
		var afterUser model.User
		require.NoError(t, model.DB.First(&afterUser, userA.Id).Error)
		assert.Equal(t, beforeUser.Quota-7500, afterUser.Quota)

		// Oversized forged page count fails validation with 400 without calling upstream.
		beforeCalls := upstreamCalls
		forgedPDF := []byte("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 999999 >>\nendobj\n")
		w = uploadReq(tokenA.Key, "rich_layout_recognition", "forged.pdf", forgedPDF)
		assert.Equal(t, http.StatusBadRequest, w.Code)
		assert.Equal(t, beforeCalls, upstreamCalls)
	})
}
