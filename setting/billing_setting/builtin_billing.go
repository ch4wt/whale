package billing_setting

import "github.com/QuantumNous/new-api/constant"

// deepSeekPeak is DeepSeek's peak window: Monday to Friday, 09:00-12:00 and
// 14:00-18:00 Beijing time. The Chinese public holidays DeepSeek bills
// off-peak are not known in advance and bill at peak here.
const deepSeekPeak = `weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5 && ((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18))`

const deepSeekFlashExpr = deepSeekPeak + ` ? tier("peak", p * 2 + cr * 0.04 + c * 8) : tier("off_peak", p * 1 + cr * 0.02 + c * 4)`

// Built-in prices are denominated in CNY (¥1.00 = QuotaPerUnit = 500,000 quota):
//   - DeepSeek models use official CNY list prices (https://api-docs.deepseek.com/zh-cn/quick_start/pricing/).
//   - Non-DeepSeek USD-priced models are converted from published USD prices at
//     operation_setting.DefaultUSDToCNYRate (7.3).
var builtinBillingExpr = map[string]string{
	// https://developers.openai.com/api/docs/pricing (Standard, 2026-09-09),
	// USD ($5 / $1.25 / $8 / $2 / $30) converted to CNY at 7.3.
	"gpt-image-2":            `tier("standard", p * 36.5 + cr * 9.125 + img * 58.4 + img_cr * 14.6 + c * 219)`,
	"gpt-image-2.5-sunburst": `tier("standard", p * 36.5 + cr * 9.125 + img * 58.4 + img_cr * 14.6 + c * 219)`,
	"gpt-image-2.5-flare":    `tier("standard", p * 36.5 + cr * 9.125 + img * 58.4 + img_cr * 14.6 + c * 219)`,
	// https://developers.openai.com/api/docs/models/gpt-6-astra
	// USD standard ($10/$50/$1/$12.5/$25) and long_context ($20/$75/$2/$25/$50)
	// converted to CNY at 7.3.
	"gpt-6-astra": `len <= 272000 ? tier("standard", p * 73 + c * 365 + cr * 7.3 + cc * 91.25 + cc12h * 182.5) : tier("long_context", p * 146 + c * 547.5 + cr * 14.6 + cc * 182.5 + cc12h * 365)`,
	// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
	// Off-peak is half the peak price. deepseek-chat and deepseek-reasoner align
	// with deepseek-flash official CNY pricing.
	"deepseek-chat":                deepSeekFlashExpr,
	"deepseek-reasoner":            deepSeekFlashExpr,
	"deepseek-flash":               deepSeekFlashExpr,
	"deepseek-v4-flash":            deepSeekFlashExpr,
	"deepseek-v4-flash-vision-exp": deepSeekFlashExpr,
	"deepseek-v4-pro":              deepSeekPeak + ` ? tier("peak", p * 9 + cr * 0.3 + c * 27) : tier("off_peak", p * 4.5 + cr * 0.15 + c * 13.5)`,
	// Search and Fetch APIs: ¥5 per 1,000 successful requests (¥0.005 / request).
	constant.DeepSeekSearchModel: `tier("request", per_1k_requests(5))`,
	constant.DeepSeekFetchModel:  `tier("request", per_1k_requests(5))`,
	// Files API OCR: ¥1.5 per 1,000 billed pages (¥0.0015 / page).
	constant.DeepSeekFilesOCRModel: `tier("base", per_1k_pages(1.5))`,
	// Tools TTS: 50% discounted official CNY rate ¥1.5 per 10,000 billed chars
	// (list price ¥3 / 10K chars; editable anytime in Model Pricing).
	constant.DeepSeekTTSModel: `tier("base", per_10k_chars(1.5))`,
	// Tools ASR: 50% discounted official CNY rate ¥0.39 per audio hour
	// (list price ¥0.78 / hour; editable anytime in Model Pricing).
	constant.DeepSeekASRModel: `tier("base", per_audio_hour(0.39))`,
}
