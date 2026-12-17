package controller

import (
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"testing/cryptotest"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/auth"

	"github.com/gin-gonic/gin"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWhaleAuthentication(t *testing.T) {
	inviter, _ := setupSecurityEnrollmentTest(t)
	cache := setupAuthCodeStore(t)
	t.Setenv("AUTH_CAPTCHA_ENABLED", "true")
	t.Setenv("AUTH_SMS_ENABLED", "false")
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "false")
	t.Setenv("AUTH_EMAIL_REGISTER_ENABLED", "true")
	t.Setenv("AUTHING_ENABLED", "false")
	previous := constant.GenerateDefaultToken
	constant.GenerateDefaultToken = false
	t.Cleanup(func() { constant.GenerateDefaultToken = previous })
	db := model.DB
	require.NoError(t, db.AutoMigrate(&model.IdentityLock{}, &model.Conversation{}, &model.TopUp{}, &model.GiftRecord{}, &model.Token{}))
	require.NoError(t, model.LOG_DB.AutoMigrate(&model.Log{}))
	require.NoError(t, db.Model(inviter).Update("aff_code", "buddy").Error)
	for range 2 {
		require.NoError(t, model.MigrateUserIdentities(db))
	}
	configureEmailDelivery(t, map[string]string{"EmailProvider": "resend", "ResendApiKey": "test-key", "ResendFrom": "Whale <hello@example.org>"})
	var codes []string
	http.DefaultTransport = emailHTTPTransport(func(r *http.Request) (*http.Response, error) {
		var mail struct{ HTML string }
		require.NoError(t, common.DecodeJson(r.Body, &mail))
		if found := regexp.MustCompile(`<strong>([0-9]{6})</strong>`).FindStringSubmatch(mail.HTML); found != nil {
			codes = append(codes, found[1])
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"id":"sent"}`)), Header: make(http.Header)}, nil
	})
	router := gin.New()
	router.GET("/captcha", Captcha)
	router.GET("/wechat", WeChatURL)
	router.GET("/callback", WeChatCallback)
	router.POST("/send", EmailCode)
	router.POST("/register", Register)
	router.POST("/login", Login)
	router.POST("/reset", ResetEmailPassword)
	router.PATCH("/username", middleware.UserAuth(), ChangeUsername)
	router.PUT("/self", middleware.UserAuth(), UpdateSelf)
	router.GET("/api/user/self", middleware.UserAuth(), GetSelf)
	router.GET("/wallet", middleware.UserAuth(), GetSelf)
	router.POST("/api/auth/sms-code", RequireSMS, middleware.UserAuth(), PhoneCode)
	router.GET("/v1/models", middleware.TokenAuth(), func(c *gin.Context) { common.ApiSuccess(c, nil) })
	type result struct {
		Success bool
		Code    string
		Message string
		Data    struct {
			State  string `json:"flow_token"`
			Secret string `json:"browser_secret"`
			URL    string `json:"authorization_url"`
			ID     string `json:"captcha_id"`
			Image  string
			Token  string `json:"access_token"`
			User   struct {
				ID       int
				Username string
				Email    string
				Inviter  int `json:"inviter_id"`
			}
			Compliance struct {
				Required bool `json:"requires_phone_binding"`
			}
		}
	}
	bearer := ""
	call := func(method, path string, body gin.H, status int) result {
		t.Helper()
		b, err := common.Marshal(body)
		require.NoError(t, err)
		r := httptest.NewRequest(method, path, strings.NewReader(string(b)))
		if path == "/callback" {
			r.Header.Set("Origin", "https://chat.example.com")
			r.Header.Set("X-Authing-Flow", body["secret"].(string))
			r.URL.RawQuery = url.Values{"code": {"temporary"}, "state": {body["state"].(string)}}.Encode()
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		require.Equal(t, status, w.Code, path)
		var res result
		require.NoError(t, common.Unmarshal(w.Body.Bytes(), &res))
		return res
	}
	challenge := func(seed uint64) gin.H {
		// Reproduce the secret only in this test, without exposing it in the API or Redis.
		cryptotest.SetGlobalRandom(t, seed)
		rand.Text()
		answer := auth.RandomString("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 4)
		cryptotest.SetGlobalRandom(t, seed)
		res := call("GET", "/captcha", nil, 200)
		require.True(t, strings.HasPrefix(res.Data.Image, "data:image/png;base64,"))
		return gin.H{"captcha_id": res.Data.ID, "captcha_code": strings.ToLower(answer)}
	}
	email := "Whale@Example.org"
	proof := challenge(1)
	proof["email"] = email
	proof["scene"] = "register"
	answer := proof["captcha_code"]
	proof["captcha_code"] = "0000"
	assert.Equal(t, "CAPTCHA_REQUIRED", call("POST", "/send", proof, 200).Code)
	proof["captcha_code"] = answer
	assert.False(t, call("POST", "/send", proof, 200).Success)
	assert.Empty(t, codes)
	proof = challenge(2)
	proof["email"] = email
	proof["scene"] = "register"
	send := call("POST", "/send", proof, 200)
	require.True(t, send.Success, send.Message)
	assert.False(t, call("POST", "/send", proof, 200).Success)
	require.Len(t, codes, 1)
	const pass = "Whales12345"
	req := gin.H{"email": email, "password": pass, "email_code": codes[0], "invite_code": "wrong"}
	assert.False(t, call("POST", "/register", req, 200).Success)
	req["agreed_terms"] = true
	assert.Equal(t, "Invalid invitation code", call("POST", "/register", req, 200).Message)
	req["invite_code"] = "buddy"
	registered := call("POST", "/register", req, 200)
	require.True(t, registered.Success, registered.Message)
	bearer = registered.Data.Token
	require.NotEmpty(t, bearer)
	user := registered.Data.User
	assert.GreaterOrEqual(t, user.ID, 100001)
	assert.Equal(t, inviter.Id, user.Inviter)
	assert.Equal(t, "whale@example.org", user.Email)
	assert.Regexp(t, `^whale_[abcdefghjkmnpqrstuvwxyz23456789]{8}$`, user.Username)
	assert.False(t, call("POST", "/register", req, 200).Success)
	login := func(identifier, password string) result {
		return call("POST", "/login", gin.H{"identifier": identifier, "password": password}, 200)
	}
	require.True(t, login(email, pass).Success)
	require.True(t, login(user.Username, pass).Success)
	require.NoError(t, db.Model(&model.User{}).Where("id=?", user.ID).Updates(map[string]any{"quota": 240, "paid_quota": 205, "gift_quota": 35}).Error)
	require.NoError(t, db.Create(&model.Conversation{ID: "conv", Title: "history", UserID: user.ID}).Error)
	require.NoError(t, db.Create(&model.TopUp{TradeNo: "trade", UserId: user.ID, Amount: 7}).Error)
	for _, name := range []string{"abc", "WHaLe_admin", "ab@cd", "ENROLLMENT-USER"} {
		assert.False(t, call("PATCH", "/username", gin.H{"username": name}, 200).Success, name)
	}
	updated := call("PATCH", "/username", gin.H{"username": "New_Name", "user_id": inviter.Id}, 200)
	require.True(t, updated.Success, updated.Message)
	assert.Equal(t, "Username change is on cooldown", call("PUT", "/self", gin.H{"username": "another"}, 200).Message)
	assert.False(t, login(user.Username, pass).Success)
	require.True(t, login("New_Name", pass).Success)
	require.True(t, login(email, pass).Success)
	require.True(t, call("GET", "/api/user/self?user_id=1", nil, 200).Success)
	row, err := model.GetUserById(user.ID, true)
	require.NoError(t, err)
	assert.Equal(t, []int{240, 205, 35}, []int{row.Quota, row.PaidQuota, row.GiftQuota})
	assert.Equal(t, 1, row.UsernameChangeCount)
	conv, err := model.ListConversations(user.ID, 10)
	require.NoError(t, err)
	require.Len(t, conv, 1)
	assert.Equal(t, "history", conv[0].Title)
	var order model.TopUp
	require.NoError(t, db.First(&order, "user_id=? AND trade_no=?", user.ID, "trade").Error)
	assert.EqualValues(t, 7, order.Amount)
	token := &model.Token{UserId: user.ID, Key: "whaleapitest", Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 1000}
	require.NoError(t, token.Insert())
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "true")
	originalBearer := bearer
	bearer = "sk-" + token.Key
	assert.Equal(t, "PHONE_BINDING_REQUIRED", call("GET", "/v1/models", nil, 403).Code)
	bearer = originalBearer
	assert.True(t, login(email, pass).Data.Compliance.Required)
	assert.True(t, call("GET", "/api/user/self", nil, 200).Data.Compliance.Required)
	assert.Equal(t, "PHONE_BINDING_REQUIRED", call("GET", "/wallet", nil, 403).Code)
	assert.Equal(t, "FEATURE_DISABLED", call("POST", "/api/auth/sms-code", nil, 501).Code)
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "false")
	assert.True(t, call("GET", "/wallet", nil, 200).Success)
	bearer = "sk-" + token.Key
	assert.True(t, call("GET", "/v1/models", nil, 200).Success)
	bearer = originalBearer
	for range 2 {
		assert.False(t, login(email, "wrong").Success)
	}
	assert.Equal(t, "CAPTCHA_REQUIRED", login("New_Name", "wrong").Code)
	assert.Equal(t, "CAPTCHA_REQUIRED", login(email, pass).Code)
	proof = challenge(3)
	proof["identifier"] = email
	proof["password"] = pass
	require.True(t, call("POST", "/login", proof, 200).Success)
	cache.SetTime(time.Now().Add(time.Minute))
	proof = challenge(4)
	proof["email"] = email
	proof["scene"] = "reset_password"
	require.True(t, call("POST", "/send", proof, 200).Success)
	require.Len(t, codes, 2)
	reset := gin.H{"email": email, "email_code": codes[1], "new_password": "Different1234"}
	require.True(t, call("POST", "/reset", reset, 200).Success)
	assert.False(t, call("POST", "/reset", reset, 200).Success)
	assert.False(t, login(email, pass).Success)
	assert.True(t, login(email, "Different1234").Success)
	assert.False(t, call("GET", "/api/user/self", nil, 401).Success)
	t.Setenv("AUTH_SMS_ENABLED", "true")
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "true")
	t.Setenv("AUTH_SMS_GATEWAY_URL", "https://sms.example.org/send")
	t.Setenv("AUTH_SMS_GATEWAY_TOKEN", "fixture")
	bearer = login(email, "Different1234").Data.Token
	var sms struct {
		Phone string
		Code  string
	}
	http.DefaultTransport = emailHTTPTransport(func(r *http.Request) (*http.Response, error) {
		require.NoError(t, common.DecodeJson(r.Body, &sms))
		return &http.Response{StatusCode: 204, Body: http.NoBody}, nil
	})
	router.POST("/api/auth/bind-phone", RequireSMS, middleware.UserAuth(), BindPhone)
	require.True(t, call("POST", "/api/auth/sms-code", gin.H{"phone": "13800138000"}, 200).Success)
	assert.Equal(t, "+8613800138000", sms.Phone)
	bind := gin.H{"phone": sms.Phone, "sms_code": sms.Code}
	require.True(t, call("POST", "/api/auth/bind-phone", bind, 200).Success)
	assert.False(t, call("POST", "/api/auth/bind-phone", bind, 200).Success)
	assert.True(t, call("GET", "/wallet", nil, 200).Success)
	t.Setenv("AUTH_WECHAT_MODE", "coming_soon")
	assert.Equal(t, "FEATURE_DISABLED", call("GET", "/wechat", nil, 501).Code)
	t.Setenv("AUTH_WECHAT_PROVIDER", "direct")
	t.Setenv("AUTH_WECHAT_MODE", "enabled")
	t.Setenv("AUTH_WECHAT_APP_ID", "fixture")
	t.Setenv("AUTH_WECHAT_APP_SECRET", "test-app-secret")
	t.Setenv("AUTH_WECHAT_REDIRECT_URI", "https://chat.example.com/authing.html")
	require.NoError(t, db.Model(&model.User{}).Where("id=?", user.ID).Update("wechat_id", "wx-test").Error)
	bearer = ""
	start := call("GET", "/wechat", nil, 200)
	require.True(t, start.Success)
	assert.Contains(t, start.Data.URL, "https://open.weixin.qq.com/connect/qrconnect?")
	assert.NotContains(t, start.Data.URL, start.Data.Secret)
	var exchanges int
	http.DefaultTransport = emailHTTPTransport(func(r *http.Request) (*http.Response, error) {
		exchanges++
		require.Equal(t, "api.weixin.qq.com", r.URL.Host)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"openid":"wx-test","access_token":"fixture"}`))}, nil
	})
	callback := gin.H{"secret": start.Data.Secret, "state": "invalid"}
	assert.False(t, call("GET", "/callback", callback, 403).Success)
	callback["state"] = start.Data.State
	resultWX := call("GET", "/callback", callback, 200)
	require.True(t, resultWX.Success, resultWX.Message)
	assert.Equal(t, user.ID, resultWX.Data.User.ID)
	assert.False(t, call("GET", "/callback", callback, 403).Success)
	assert.Equal(t, 1, exchanges)

	// A checkout contact cannot become a recovery address or prevent credit.
	credit := &model.TopUp{TradeNo: "other-contact", UserId: inviter.Id, Amount: 1, PaymentProvider: model.PaymentProviderCreem, Status: common.TopUpStatusPending}
	require.NoError(t, db.Create(credit).Error)
	before, err := model.GetUserById(inviter.Id, true)
	require.NoError(t, err)
	require.Empty(t, before.Email)
	require.NoError(t, model.RechargeCreem(credit.TradeNo, user.Email, "", "127.0.0.1"))
	after, err := model.GetUserById(inviter.Id, true)
	require.NoError(t, err)
	assert.Empty(t, after.Email)
	assert.Equal(t, before.PaidQuota+int(credit.Amount), after.PaidQuota)
	assert.Equal(t, before.GiftQuota, after.GiftQuota)
}

func TestWhaleCodeLimits(t *testing.T) {
	cache := setupAuthCodeStore(t)
	ctx := t.Context()
	var code string
	issue := func() error {
		return auth.DeliverCode(ctx, "register", "a", func(value string) error { code = value; return nil })
	}
	require.NoError(t, issue())
	for range 5 {
		assert.False(t, auth.ConsumeCode(ctx, "register", "a", "bad"))
	}
	assert.False(t, auth.ConsumeCode(ctx, "register", "a", code))
	require.NoError(t, issue())
	cache.FastForward(10 * time.Minute)
	assert.False(t, auth.ConsumeCode(ctx, "register", "a", code))
	now := time.Now()
	for i := range 10 {
		cache.SetTime(now.Add(time.Duration(i/5)*time.Hour + time.Duration(i%5)*time.Minute))
		require.NoError(t, auth.ReserveDelivery(ctx, "email", "a", "ip"))
		assert.ErrorIs(t, auth.ReserveDelivery(ctx, "email", "a", "other"), auth.ErrLimited)
		if i == 4 {
			cache.SetTime(now.Add(6 * time.Minute))
			assert.ErrorIs(t, auth.ReserveDelivery(ctx, "email", "a", "ip"), auth.ErrLimited)
		}
	}
	cache.SetTime(now.Add(3 * time.Hour))
	assert.ErrorIs(t, auth.ReserveDelivery(ctx, "email", "a", "ip"), auth.ErrLimited)

	for i := range 30 {
		cache.SetTime(now.Add(time.Duration(i/5) * time.Minute))
		address := "test" + strconv.Itoa(i)
		require.NoError(t, auth.ReserveDelivery(ctx, "email", address, "newip"))
		if i%5 == 4 {
			assert.ErrorIs(t, auth.ReserveDelivery(ctx, "email", "other", "newip"), auth.ErrLimited)
		}
	}
	cache.SetTime(now.Add(time.Hour))
	assert.ErrorIs(t, auth.ReserveDelivery(ctx, "email", "other", "newip"), auth.ErrLimited)
}
