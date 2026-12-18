package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/go-redis/redis/v8"
	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"
)

var ErrUnavailable = errors.New("authentication store unavailable")
var ErrLimited = errors.New("too many verification requests")

// DeliveryLimitError describes a cooldown that the caller may show to the user.
type DeliveryLimitError struct {
	RetryAfter time.Duration
	Daily      bool
}

func (e *DeliveryLimitError) Error() string {
	if e.Daily {
		return "daily verification code limit reached"
	}
	return "verification code cooldown"
}

func (e *DeliveryLimitError) Is(target error) bool {
	return target == ErrLimited
}

func RandomUsername() string {
	return "whale_" + RandomString("abcdefghjkmnpqrstuvwxyz23456789", 8)
}

func RandomString(chars string, n int) string {
	b := make([]byte, n)
	bound := big.NewInt(int64(len(chars)))
	for i := range b {
		v, err := rand.Int(rand.Reader, bound)
		if err != nil {
			panic(err)
		}
		b[i] = chars[v.Int64()]
	}
	return string(b)
}

func digest(key, value string) string {
	mac := hmac.New(sha256.New, []byte(common.SessionSecret))
	mac.Write([]byte(key + "\x00" + value))
	return hex.EncodeToString(mac.Sum(nil))
}

type Captcha struct {
	ID    string `json:"captcha_id"`
	Image string `json:"image"`
}

func NewCaptcha(ctx context.Context) (Captcha, error) {
	if common.RDB == nil {
		return Captcha{}, ErrUnavailable
	}
	id := rand.Text()
	code := RandomString("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 4)
	// Rasterize glyphs before scaling so neither markup nor image metadata contains the answer.
	small := image.NewRGBA(image.Rect(0, 0, 48, 18))
	draw.Draw(small, small.Bounds(), image.NewUniform(color.RGBA{236, 243, 255, 255}), image.Point{}, draw.Src)
	d := font.Drawer{Dst: small, Face: basicfont.Face7x13, Src: image.NewUniform(color.RGBA{22, 64, 124, 255})}
	noise := make([]byte, 220)
	rand.Read(noise)
	for i, ch := range code {
		d.Dot = fixed.P(3+11*i, 12+int(noise[i]%4))
		d.DrawString(string(ch))
	}
	img := image.NewRGBA(image.Rect(0, 0, 144, 54))
	for y := range 54 {
		for x := range 144 {
			img.Set(x, y, small.At(x/3, y/3))
		}
	}
	ink := color.RGBA{106, 151, 209, 255}
	for x := range 144 {
		img.Set(x, 9+x/5+int(noise[4]%6), ink)
		img.Set(x, 45-x/6, ink)
	}
	for i := 8; i < len(noise); i += 2 {
		img.Set(int(noise[i])%144, int(noise[i+1])%54, ink)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return Captcha{}, err
	}
	key := "auth:captcha:" + id
	if err := common.RDB.Set(ctx, key, digest(key, code), 5*time.Minute).Err(); err != nil {
		return Captcha{}, err
	}
	return Captcha{id, "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())}, nil
}

func ConsumeCaptcha(ctx context.Context, id, answer string) bool {
	if !common.Authentication().Captcha {
		return true
	}
	if id == "" || common.RDB == nil {
		return false
	}
	key := "auth:captcha:" + id
	value, err := common.RDB.Eval(ctx, `local v=redis.call('GET',KEYS[1]); redis.call('DEL',KEYS[1]); return v`, []string{key}).Text()
	return err == nil && subtle.ConstantTimeCompare([]byte(value), []byte(digest(key, strings.ToUpper(answer)))) == 1
}

// All five sliding windows are checked and reserved in one Redis operation.
const reserveDelivery = `
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
local windows={60000,3600000,86400000,60000,86400000}
local limits={1,5,10,5,30}
for i,k in ipairs(KEYS) do
 redis.call('ZREMRANGEBYSCORE',k,'-inf',now-windows[i])
 if redis.call('ZCARD',k)>=limits[i] then return 0 end
end
for i,k in ipairs(KEYS) do
 redis.call('ZADD',k,now,ARGV[1])
 redis.call('PEXPIRE',k,windows[i])
end
return 1`

func ReserveDelivery(ctx context.Context, channel, address, ip string) error {
	if common.RDB == nil {
		return ErrUnavailable
	}
	prefix := "auth:send:" + channel + ":"
	recipient := prefix + digest(channel, address)
	client := prefix + "ip:" + digest(channel, ip)
	ok, err := common.RDB.Eval(ctx, reserveDelivery, []string{recipient + ":m", recipient + ":h", recipient + ":d", client + ":m", client + ":d"}, rand.Text()).Int()
	if err != nil {
		return ErrUnavailable
	}
	if ok != 1 {
		return ErrLimited
	}
	return nil
}

// ReserveAccountEmailDelivery limits one account and one target address to a
// single send per minute and three sends per sliding day. Binding and changing
// the email share the same key, so neither path can bypass the other's budget.
const reserveAccountEmail = `
local t=redis.call('TIME')
local now=t[1]*1000+math.floor(t[2]/1000)
local k=KEYS[1]
local recent=redis.call('ZCOUNT',k,now-59999,now)
if recent>=1 then
 local latest=redis.call('ZREVRANGE',k,0,0,'WITHSCORES')
 local retry=tonumber(latest[2])+60000-now
 if retry<1 then retry=1 end
 return {0,1,retry}
end
redis.call('ZREMRANGEBYSCORE',k,'-inf',now-86400000)
if redis.call('ZCARD',k)>=3 then
 local oldest=redis.call('ZRANGE',k,0,0,'WITHSCORES')
 local retry=tonumber(oldest[2])+86400000-now
 if retry<1 then retry=1 end
 return {0,2,retry}
end
redis.call('ZADD',k,now,ARGV[1])
redis.call('PEXPIRE',k,86400000)
return {1,0,0}`

func ReserveAccountEmailDelivery(ctx context.Context, userID int, email string) error {
	if common.RDB == nil {
		return ErrUnavailable
	}
	key := "auth:send:email:user:" + strconv.Itoa(userID) + ":" + digest("email-account", email+":"+strconv.Itoa(userID))
	values, err := common.RDB.Eval(ctx, reserveAccountEmail, []string{key}, rand.Text()).Int64Slice()
	if err != nil {
		return ErrUnavailable
	}
	if len(values) != 3 {
		return ErrUnavailable
	}
	if values[0] == 1 {
		return nil
	}
	return &DeliveryLimitError{RetryAfter: time.Duration(values[2]) * time.Millisecond, Daily: values[1] == 2}
}

func DeliverCode(ctx context.Context, channel, scene, address string, send func(string) error) error {
	base, _, _ := strings.Cut(scene, ":")
	if (channel != "email" && channel != "sms") || (base != "register" && base != "login" && base != "reset_password" && base != "bind") {
		return ErrInvalid
	}
	if common.RDB == nil {
		return ErrUnavailable
	}
	key := "auth:code:" + channel + ":" + scene + ":" + digest(channel+":"+scene, address)
	code := RandomString("0123456789", 6)
	value := rand.Text()
	hash := value + ":" + digest(key+value, code)
	_, err := common.RDB.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
		pipe.HSet(ctx, key, "hash", hash, "attempts", 0)
		pipe.Expire(ctx, key, 10*time.Minute)
		return nil
	})
	if err != nil {
		return ErrUnavailable
	}
	if err := send(code); err != nil {
		common.RDB.Eval(ctx, `if redis.call('HGET',KEYS[1],'hash')==ARGV[1] then redis.call('DEL',KEYS[1]) end`, []string{key}, hash)
		return err
	}
	return nil
}

// Compare the proof in Go. Redis checks the random issuance identifier again
// before consuming, so concurrent checks cannot redeem or invalidate a newer code.
func ConsumeCode(ctx context.Context, channel, scene, address, answer string) bool {
	if common.RDB == nil {
		return false
	}
	key := "auth:code:" + channel + ":" + scene + ":" + digest(channel+":"+scene, address)
	stored, err := common.RDB.HGet(ctx, key, "hash").Result()
	salt, hash, ok := strings.Cut(stored, ":")
	if err != nil || !ok {
		return false
	}
	match := subtle.ConstantTimeCompare([]byte(hash), []byte(digest(key+salt, answer)))
	n, err := common.RDB.Eval(ctx, `
 if redis.call('HGET',KEYS[1],'hash')~=ARGV[1] then return 0 end
 if ARGV[2]=='1' or redis.call('HINCRBY',KEYS[1],'attempts',1)>=5 then redis.call('DEL',KEYS[1]) end
 return tonumber(ARGV[2])`, []string{key}, stored, match).Int()
	return err == nil && n == 1
}

func LoginFailures(ctx context.Context, account, ip, action string) (bool, error) {
	if !common.Authentication().Captcha {
		return false, nil
	}
	if common.RDB == nil {
		return false, ErrUnavailable
	}
	keys := []string{"auth:fail:user:" + digest("account", account), "auth:fail:ip:" + digest("ip", ip)}
	n, err := common.RDB.Eval(ctx, `
 local high=0
 for _,k in ipairs(KEYS) do
 if ARGV[1]=='reset' then redis.call('DEL',k)
 elseif ARGV[1]=='fail' then redis.call('INCR',k);redis.call('EXPIRE',k,900) end
 high=math.max(high,tonumber(redis.call('GET',k) or '0'))
 end
 return high`, keys, action).Int()
	return n >= 3, err
}
