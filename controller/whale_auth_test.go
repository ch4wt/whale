package controller

import (
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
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
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/auth"

	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis/v8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWhaleAuthentication(t *testing.T) {
	inviter, _ := setupSecurityEnrollmentTest(t)
	cache := setupAuthCodeStore(t)
	t.Setenv("AUTH_CAPTCHA_ENABLED", "true")
	t.Setenv("ENABLE_SMS_AUTH", "false")
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "false")
	t.Setenv("AUTH_EMAIL_REGISTER_ENABLED", "true")
	t.Setenv("ENABLE_WECHAT_LOGIN", "false")
	previous := constant.GenerateDefaultToken
	constant.GenerateDefaultToken = false
	t.Cleanup(func() { constant.GenerateDefaultToken = previous })
	db := model.DB
	require.NoError(t, db.AutoMigrate(&model.IdentityLock{}, &model.Conversation{}, &model.TopUp{}, &model.GiftRecord{}, &model.Token{}))
	require.NoError(t, model.LOG_DB.AutoMigrate(&model.Log{}))
	require.NoError(t, db.Model(inviter).Update("aff_code", "buddy").Error)
	for range 2 {
		require.NoError(t, model.InitializeUserIdentitySchema(db))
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
	router.GET("/api/verify/methods", middleware.UserAuth(), GetVerificationMethods)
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
	var oauthCookie *http.Cookie
	call := func(method, path string, body gin.H, status int) result {
		t.Helper()
		b, err := common.Marshal(body)
		require.NoError(t, err)
		r := httptest.NewRequest(method, path, strings.NewReader(string(b)))
		r.Host = "chat.example.com"
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		if path == "/callback" {
			r.Header.Set("Origin", "https://chat.example.com")
			if oauthCookie != nil {
				r.AddCookie(oauthCookie)
			}
			r.URL.RawQuery = url.Values{"code": {"temporary"}, "state": {body["state"].(string)}}.Encode()
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
			if path == "/api/auth/bind-phone" {
				identity, err := service.ParseAccessToken(bearer)
				require.NoError(t, err)
				r.Header.Set("X-Security-Proof", issueSecurityEnrollmentProof(t, identity, service.VerificationOperation{Scope: service.VerificationScopeAccountBind, Context: []byte(`{"provider":"phone"}`)}, service.VerificationMethodPassword))
			}
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		for _, cookie := range w.Result().Cookies() {
			if cookie.Name == "__Host-wechat-flow" && cookie.MaxAge > 0 {
				oauthCookie = cookie
				assert.Equal(t, http.SameSiteLaxMode, cookie.SameSite)
				assert.True(t, cookie.HttpOnly)
				assert.True(t, cookie.Secure)
			}
		}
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
	t.Setenv("ENABLE_SMS_AUTH", "true")
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "true")
	originalBearer := bearer
	bearer = "sk-" + token.Key
	assert.Equal(t, "PHONE_BINDING_REQUIRED", call("GET", "/v1/models", nil, 403).Code)
	bearer = originalBearer
	assert.True(t, login(email, pass).Data.Compliance.Required)
	assert.True(t, call("GET", "/api/user/self", nil, 200).Data.Compliance.Required)
	assert.True(t, call("GET", "/api/verify/methods?scope=account.binding.bind", nil, 200).Success, "forced phone enrollment must allow its own security verification")
	assert.Equal(t, "PHONE_BINDING_REQUIRED", call("GET", "/wallet", nil, 403).Code)
	t.Setenv("ENABLE_SMS_AUTH", "false")
	assert.Equal(t, "FEATURE_DISABLED", call("POST", "/api/auth/sms-code", nil, 501).Code)
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "false")
	bearer = login(email, pass).Data.Token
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
	t.Setenv("ENABLE_SMS_AUTH", "true")
	t.Setenv("ENABLE_SMS_AUTH", "true")
	t.Setenv("AUTH_FORCE_PHONE_BINDING", "true")
	t.Setenv("ALIYUN_SMS_ACCESS_KEY_ID", "fixture")
	t.Setenv("ALIYUN_SMS_ACCESS_KEY_SECRET", "fixture-secret")
	t.Setenv("ALIYUN_SMS_SIGN_NAME", "Whale")
	t.Setenv("ALIYUN_SMS_TEMPLATE_CODE", "SMS_fixture")
	bearer = login(email, "Different1234").Data.Token
	var sms struct {
		Phone string
		Code  string
	}
	http.DefaultTransport = emailHTTPTransport(func(r *http.Request) (*http.Response, error) {
		sms.Phone = "+86" + r.URL.Query().Get("PhoneNumbers")
		var template map[string]string
		require.NoError(t, common.UnmarshalJsonStr(r.URL.Query().Get("TemplateParam"), &template))
		sms.Code = template["code"]
		assert.NotEmpty(t, r.URL.Query().Get("Signature"))
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"Code":"OK"}`))}, nil
	})
	router.POST("/api/auth/bind-phone", RequireSMS, middleware.UserAuth(), BindPhone)
	cache.SetTime(time.Now().Add(2 * time.Minute))
	smsProof := challenge(8)
	smsProof["phone"] = "13800138000"
	require.True(t, call("POST", "/api/auth/sms-code", smsProof, 200).Success)
	assert.Equal(t, "+8613800138000", sms.Phone)
	bind := gin.H{"phone": sms.Phone, "sms_code": sms.Code}
	require.True(t, call("POST", "/api/auth/bind-phone", bind, 200).Success)
	bearer = login(email, "Different1234").Data.Token
	assert.False(t, call("POST", "/api/auth/bind-phone", bind, 200).Success)
	bearer = login(email, "Different1234").Data.Token
	assert.True(t, call("GET", "/wallet", nil, 200).Success)
	t.Setenv("ENABLE_WECHAT_LOGIN", "false")
	assert.True(t, call("GET", "/wechat", nil, 200).Success)

	t.Setenv("ENABLE_WECHAT_LOGIN", "true")
	t.Setenv("WECHAT_OPEN_APP_ID", "fixture")
	t.Setenv("WECHAT_OPEN_APP_SECRET", "test-app-secret")
	t.Setenv("WECHAT_OPEN_REDIRECT_URI", "https://chat.example.com/wechat-callback.html")
	require.NoError(t, db.Model(&model.User{}).Where("id=?", user.ID).Update("wechat_openid", "wx-test").Error)
	bearer = ""
	expired := call("GET", "/wechat", nil, 200)
	require.True(t, expired.Success)
	cache.FastForward(10 * time.Minute)
	assert.False(t, call("GET", "/callback", gin.H{"state": expired.Data.State}, 403).Success)
	start := call("GET", "/wechat", nil, 200)
	require.True(t, start.Success)
	assert.Contains(t, start.Data.URL, "https://open.weixin.qq.com/connect/qrconnect?")
	require.NotNil(t, oauthCookie)
	assert.NotContains(t, start.Data.URL, oauthCookie.Value)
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
		return auth.DeliverCode(ctx, "email", "register", "a", func(value string) error { code = value; return nil })
	}
	require.NoError(t, issue())
	assert.False(t, auth.ConsumeCode(ctx, "sms", "register", "a", code), "channels cannot share a code")
	assert.False(t, auth.ConsumeCode(ctx, "email", "login", "a", code), "scenes cannot share a code")
	assert.True(t, auth.ConsumeCode(ctx, "email", "register", "a", code))
	assert.False(t, auth.ConsumeCode(ctx, "email", "register", "a", code), "successful verification consumes the code")
	require.NoError(t, issue())
	for range 5 {
		assert.False(t, auth.ConsumeCode(ctx, "email", "register", "a", "bad"))
	}
	assert.False(t, auth.ConsumeCode(ctx, "email", "register", "a", code))
	require.NoError(t, issue())
	cache.FastForward(10 * time.Minute)
	assert.False(t, auth.ConsumeCode(ctx, "email", "register", "a", code))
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

func TestAccountEmailDeliveryLimits(t *testing.T) {
	cache := setupAuthCodeStore(t)
	ctx := t.Context()
	now := time.Now()
	cache.SetTime(now)
	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com"))

	limitErr := auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com")
	var limit *auth.DeliveryLimitError
	require.ErrorIs(t, limitErr, auth.ErrLimited)
	require.ErrorAs(t, limitErr, &limit)
	assert.False(t, limit.Daily)
	assert.Positive(t, limit.RetryAfter)
	assert.LessOrEqual(t, limit.RetryAfter, time.Minute)

	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 1, "other@example.com"), "the target address has its own budget")
	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 2, "target@example.com"), "another account has its own budget")

	cache.SetTime(now.Add(61 * time.Second))
	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com"))
	cache.SetTime(now.Add(122 * time.Second))
	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com"))
	cache.SetTime(now.Add(183 * time.Second))
	limitErr = auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com")
	require.ErrorIs(t, limitErr, auth.ErrLimited)
	require.ErrorAs(t, limitErr, &limit)
	assert.True(t, limit.Daily)
	assert.Positive(t, limit.RetryAfter)

	cache.SetTime(now.Add(24 * time.Hour))
	require.NoError(t, auth.ReserveAccountEmailDelivery(ctx, 1, "target@example.com"), "the oldest send leaves the sliding day")
}

func TestAccountEmailDeliveryLimitResponses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	cases := []struct {
		name       string
		err        error
		code       string
		retryAfter int
	}{
		{
			name:       "cooldown",
			err:        &auth.DeliveryLimitError{RetryAfter: 45 * time.Second},
			code:       "EMAIL_CODE_RATE_LIMITED",
			retryAfter: 45,
		},
		{
			name: "daily",
			err:  &auth.DeliveryLimitError{RetryAfter: 24 * time.Hour, Daily: true},
			code: "EMAIL_CODE_DAILY_LIMIT",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(recorder)
			ctx.Request = httptest.NewRequest(http.MethodPost, "/", nil)

			writeSecurityOperationError(ctx, tc.err)

			require.Equal(t, http.StatusTooManyRequests, recorder.Code)
			if tc.retryAfter > 0 {
				assert.Equal(t, strconv.Itoa(tc.retryAfter), recorder.Header().Get("Retry-After"))
			}
			var body struct {
				Code       string `json:"code"`
				RetryAfter int    `json:"retry_after"`
			}
			require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &body))
			assert.Equal(t, tc.code, body.Code)
			assert.Equal(t, tc.retryAfter, body.RetryAfter)
		})
	}
}

func TestLocalCredentialSchemaInitialization(t *testing.T) {
	seed, _ := setupSecurityEnrollmentTest(t)
	db := model.DB
	empty := ""
	second := &model.User{Username: "second-seed", Password: seed.Password, Phone: &empty, WeChatUnionId: &empty, AffCode: "seed-two"}
	require.NoError(t, db.Create(second).Error)
	for range 2 {
		require.NoError(t, db.AutoMigrate(&model.User{}))
		require.NoError(t, model.InitializeUserIdentitySchema(db))
	}
	var unbound int64
	require.NoError(t, db.Raw("SELECT COUNT(*) FROM users WHERE email IS NULL AND phone IS NULL AND wechat_unionid IS NULL AND wechat_openid IS NULL").Scan(&unbound).Error)
	assert.EqualValues(t, 2, unbound, "seed users must not claim empty credentials")
	owner := &model.User{Username: "email-owner", Email: "Owner@Example.com", Password: seed.Password, AffCode: "seed-three"}
	require.NoError(t, db.Create(owner).Error)
	duplicate := &model.User{Username: "email-duplicate", Email: "owner@example.com", Password: seed.Password, AffCode: "seed-four"}
	assert.Error(t, db.Create(duplicate).Error, "the database must reject duplicate normalized email")
	for _, field := range []string{"phone", "wechat_unionid"} {
		require.NoError(t, db.Model(seed).Update(field, "unique-identity").Error)
		assert.Error(t, db.Model(second).Update(field, "unique-identity").Error)
		require.NoError(t, db.Model(seed).Update(field, "").Error)
		require.NoError(t, db.Model(second).Update(field, "").Error)
	}
}

func TestPasswordlessWeChatFirstEmailAndLastMethod(t *testing.T) {
	user, identity := setupSecurityEnrollmentTest(t)
	mailbox := newSecurityMailbox(t)
	require.NoError(t, model.DB.Model(user).Update("wechat_openid", "pure-wechat").Error)
	assert.False(t, service.InitialWeChatEmailBinding(identity), "a local password must still require reauthentication")

	require.NoError(t, model.DB.Model(user).Updates(map[string]any{"password": "", "wechat_openid": "pure-wechat"}).Error)
	require.NoError(t, model.PublishUserAuthCache(user.Id))
	require.True(t, service.InitialWeChatEmailBinding(identity))
	response := securityEnrollmentRequest("POST", "/api/oauth/email/bind/start", `{"email":"first@example.com"}`, "", identity, EmailBindStart)
	var envelope struct {
		Success bool
		Data    service.EmailBindingData
	}
	require.NoError(t, common.Unmarshal(response.Body.Bytes(), &envelope))
	require.True(t, envelope.Success, response.Body.String())
	assert.False(t, envelope.Data.OldEmailRequired)
	code := mailbox.code(t, "first@example.com")
	_, err := service.FinishEmailBinding(identity, envelope.Data.FlowToken, code, "")
	require.NoError(t, err)
	_, err = service.FinishEmailBinding(identity, envelope.Data.FlowToken, code, "")
	assert.ErrorIs(t, err, model.ErrAuthFlowConsumed)
	stored, err := model.GetUserById(user.Id, false)
	require.NoError(t, err)
	assert.Equal(t, "first@example.com", stored.Email)
	assert.False(t, stored.HasLocalPassword())
	require.NoError(t, stored.ClearBinding("wechat"), "the verified email is an alternative login method")
	assert.Error(t, stored.ClearBinding("email"), "the last login method cannot be removed")
	require.NoError(t, model.DB.First(stored, user.Id).Error)
	assert.Equal(t, "first@example.com", stored.Email)
}

func TestWeChatWithoutPhoneCreatesLocalAccountAndLogsInDirectly(t *testing.T) {
	_, _ = setupSecurityEnrollmentTest(t)
	require.NoError(t, model.DB.AutoMigrate(&model.IdentityLock{}))
	require.NoError(t, model.LOG_DB.AutoMigrate(&model.Log{}))
	registration := common.RegisterEnabled
	common.RegisterEnabled = true
	t.Cleanup(func() { common.RegisterEnabled = registration })
	identity := auth.VerifiedIdentity{Provider: "wechat", WeChatOpenID: "pc-openid", WeChatUnionID: "cross-device-union"}
	user, err := auth.ResolveLogin(identity)
	require.NoError(t, err)
	assert.Nil(t, user.Phone)
	assert.Empty(t, user.Email)
	assert.False(t, user.HasLocalPassword())
	challenge, err := service.StartIdentityVerification(user, identity)
	require.NoError(t, err)
	assert.Nil(t, challenge, "ordinary users must not be forced to enroll MFA")
	same, err := auth.ResolveLogin(auth.VerifiedIdentity{Provider: "wechat", WeChatUnionID: identity.WeChatUnionID})
	require.NoError(t, err)
	assert.Equal(t, user.Id, same.Id)
	assert.Error(t, user.ClearBinding("wechat"))
	t.Setenv("ENABLE_SMS_AUTH", "false")
	require.NoError(t, model.DB.Model(user).Update("phone", "+8613800138000").Error)
	assert.Error(t, user.ClearBinding("wechat"), "a disabled SMS port is not an alternative login method")

}

func TestOfficialWeChatWithExistingRedis(t *testing.T) {
	endpoint := os.Getenv("TEST_AUTH_REDIS_URL")
	if endpoint == "" {
		t.Skip("set TEST_AUTH_REDIS_URL to exercise the existing local Redis")
	}
	account, session := setupSecurityEnrollmentTest(t)
	require.NoError(t, model.DB.AutoMigrate(&model.IdentityLock{}))
	require.NoError(t, model.LOG_DB.AutoMigrate(&model.Log{}))
	options, err := redis.ParseURL(endpoint)
	require.NoError(t, err)
	client := redis.NewClient(options)
	require.NoError(t, client.Ping(t.Context()).Err())
	previous := common.RDB
	common.RDB = client
	t.Cleanup(func() { common.RDB = previous; _ = client.Close() })
	info, err := client.Info(t.Context(), "server").Result()
	require.NoError(t, err)
	for line := range strings.SplitSeq(info, "\n") {
		if strings.HasPrefix(line, "redis_version:") {
			t.Log(strings.TrimSpace(line))
		}
	}
	t.Setenv("ENABLE_WECHAT_LOGIN", "true")
	t.Setenv("WECHAT_OPEN_APP_ID", "fixture")
	t.Setenv("WECHAT_OPEN_APP_SECRET", "fixture-secret")
	t.Setenv("WECHAT_OPEN_REDIRECT_URI", "https://chat.example.com/wechat-callback.html")
	registration := common.RegisterEnabled
	common.RegisterEnabled = true
	t.Cleanup(func() { common.RegisterEnabled = registration })
	started := securityEnrollmentRequest("GET", "/api/auth/wechat/url", "", "", service.AuthIdentity{}, func(c *gin.Context) {
		c.Request.Header.Set("Sec-Fetch-Site", "same-origin")
		c.Request.Host = "chat.example.com"
		WeChatURL(c)
	})
	var response struct {
		Success bool
		Data    struct {
			State string `json:"flow_token"`
		}
	}
	require.NoError(t, common.Unmarshal(started.Body.Bytes(), &response))
	require.True(t, response.Success, started.Body.String())
	state := response.Data.State
	require.NotEmpty(t, state)
	t.Cleanup(func() { _ = client.Del(t.Context(), "auth:wechat:"+state).Err() })
	ttl, err := client.TTL(t.Context(), "auth:wechat:"+state).Result()
	require.NoError(t, err)
	assert.Greater(t, ttl, time.Duration(0))
	assert.LessOrEqual(t, ttl, 10*time.Minute)
	cookies := started.Result().Cookies()
	require.Len(t, cookies, 1)
	cookie := cookies[0]
	assert.Equal(t, http.SameSiteLaxMode, cookie.SameSite)
	assert.True(t, cookie.HttpOnly)
	assert.True(t, cookie.Secure)
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	exchanges := 0
	http.DefaultTransport = emailHTTPTransport(func(req *http.Request) (*http.Response, error) {
		exchanges++
		assert.Equal(t, "api.weixin.qq.com", req.URL.Host)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"openid":"real-redis-open","unionid":"real-redis-union","access_token":"upstream-private"}`))}, nil
	})
	callback := func(withCookie bool) *httptest.ResponseRecorder {
		return securityEnrollmentRequest("GET", "/api/auth/wechat/callback?code=one-use&state="+state, "", "", service.AuthIdentity{}, func(c *gin.Context) {
			if withCookie {
				c.Request.AddCookie(cookie)
			}
			WeChatCallback(c)
		})
	}
	assert.Equal(t, 403, callback(false).Code)
	completed := callback(true)
	assert.Equal(t, 200, completed.Code)
	assert.Contains(t, completed.Body.String(), `"access_token"`)
	assert.NotContains(t, completed.Body.String(), "upstream-private")
	assert.Equal(t, 403, callback(true).Code)
	assert.Equal(t, 1, exchanges)
	exists, err := client.Exists(t.Context(), "auth:wechat:"+state).Result()
	require.NoError(t, err)
	assert.Zero(t, exists)
	// Binding requires a server-consumed proof and the original session must
	// remain active until the callback; the browser cookie alone is insufficient.
	missingProof := securityEnrollmentRequest("GET", "/api/auth/wechat/url?intent=bind", "", "", session, func(c *gin.Context) {
		c.Request.Host = "chat.example.com"
		c.Request.Header.Set("Sec-Fetch-Site", "same-origin")
		WeChatURL(c)
	})
	var rejected struct{ Success bool }
	require.NoError(t, common.Unmarshal(missingProof.Body.Bytes(), &rejected))
	assert.False(t, rejected.Success)
	assert.Empty(t, missingProof.Result().Cookies())
	proof := issueSecurityEnrollmentProof(t, session, weChatBindOperation, service.VerificationMethodPassword)
	binding := securityEnrollmentRequest("GET", "/api/auth/wechat/url?intent=bind", "", proof, session, func(c *gin.Context) {
		c.Request.Host = "chat.example.com"
		c.Request.Header.Set("Sec-Fetch-Site", "same-origin")
		WeChatURL(c)
	})
	require.NoError(t, common.Unmarshal(binding.Body.Bytes(), &response))
	require.True(t, response.Success, binding.Body.String())
	state = response.Data.State
	cookies = binding.Result().Cookies()
	require.Len(t, cookies, 1)
	cookie = cookies[0]
	_, err = model.RevokeUserSession(session.UserID, session.SessionID, "test-signout")
	require.NoError(t, err)
	http.DefaultTransport = emailHTTPTransport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"openid":"unclaimed-binding-open","unionid":"unclaimed-binding-union","access_token":"upstream-private"}`))}, nil
	})
	refused := callback(true)
	require.NoError(t, common.Unmarshal(refused.Body.Bytes(), &rejected))
	assert.False(t, rejected.Success, "signing out must invalidate the pending binding")
	stored, err := model.GetUserById(account.Id, false)
	require.NoError(t, err)
	assert.Empty(t, stored.WeChatId)
	assert.Nil(t, stored.WeChatUnionId)

}
