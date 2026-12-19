import { useEffect, useMemo, useState } from "react";
import {
  fetchSelf,
  loadAuth,
  requestWithAuth,
  readAvatar,
  saveAvatar,
  updateAuthUser,
  type StoredAuth,
  type AuthUser,
} from "../api/auth.js";
import { useTranslate } from "../../demo/i18n/index.js";
import { Button } from "../../demo/components/base/Button.js";
import { Toast } from "../../demo/components/base/Toast.js";
import { request } from "../api/http.js";
import { isReauthError } from "../api/wallet.js";
import { accountStorageScope, signOut } from "../session.js";
import { Recharge } from "./Recharge.js";
import { AppDialog } from "./AppDialog.js";
import { BillingContent } from "./Billing.js";
import { openSettings } from "../../demo/components/settings/settingsDialogState.js";
import { SettingsDialog } from "../../demo/components/settings/SettingsDialog.js";

type Self = AuthUser & { used_quota?: number; request_count?: number };
type LogRow = {
  id?: number;
  created_at: number;
  model_name?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  quota?: number;
  other?: string;
};
type Status = {
  base_currency?: string;
  quota_per_unit?: number;
  usd_exchange_rate?: number;
  quota_display_type?: string;
};
type LogPage = { items?: LogRow[]; total?: number };
type QuotaRow = { created_at: number; quota?: number; token_used?: number; model_name?: string };

const DAY = 86_400_000;
const pad = (value: number) => String(value).padStart(2, "0");
const IconChart = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor" />
    <rect x="6.5" y="5" width="3" height="9" rx="1" fill="currentColor" />
    <rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor" />
  </svg>
);

const IconWallet = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <rect x="2" y="4" width="12" height="9" rx="2" stroke="currentColor" strokeWidth="1.2" />
    <path d="M2 6.5h12" stroke="currentColor" strokeWidth="1.2" />
    <circle cx="11" cy="9.8" r="1" fill="currentColor" />
  </svg>
);

const IconBill = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M3.5 2.5h9v11l-2-1.4-2.5 1.4L5.5 12l-2 1.5z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
    <path d="M5.8 6h4.4M5.8 8.4h3" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
  </svg>
);

const IconChat = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M2.5 4.2c0-.9.7-1.7 1.6-1.7h7.8c.9 0 1.6.8 1.6 1.7v5c0 .9-.7 1.7-1.6 1.7H7l-3.2 2.4v-2.4h-.3c-.6 0-1-.5-1-1z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
  </svg>
);

const formatCny = (value: number) =>
  value > 0 && value < 0.01 ? "<¥0.01" : `¥${value.toFixed(2)}`;
const formatCnyDetail = (value: number) => {
  if (!value) return "¥0.00";
  if (Math.abs(value) < 0.01) return `¥${value.toFixed(4)}`;
  return `¥${value.toFixed(2)}`;
};
const formatLogUsage = (row: LogRow): string => {
  if (row.other) {
    try {
      const parsed = JSON.parse(row.other) as {
        billing_quantity?: number;
        billing_quantity_unit?: string;
      };
      if (typeof parsed.billing_quantity === "number") {
        const qty = parsed.billing_quantity.toLocaleString("en-US");
        switch (parsed.billing_quantity_unit) {
          case "request":
            return `${qty} 次成功请求`;
          case "page":
            return `${qty} 页`;
          case "char":
            return `${qty} 字符`;
          case "second":
            return `${qty} 秒音频`;
        }
      }
    } catch {
      // ignore malformed other json
    }
  }
  const p = row.prompt_tokens ?? 0;
  const c = row.completion_tokens ?? 0;
  if (p === 0 && c === 0) return "—";
  return `${p.toLocaleString("en-US")} / ${c.toLocaleString("en-US")} Tokens`;
};

/** 近 30 天每日消耗折线 + 柱状 */
const Chart = ({ rows, unit, rate }: { rows: QuotaRow[]; unit: number; rate: number }) => {
  const [mode, setMode] = useState<"type" | "key">("type");

  const series = useMemo(() => {
    const today = new Date();
    const points: { key: string; value: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const date = new Date(today.getTime() - i * DAY);
      const key = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
      const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / 1000;
      const end = start + 86400;
      const value = rows
        .filter((row) => row.created_at >= start && row.created_at < end)
        .reduce((sum, row) => sum + (row.quota ?? 0), 0);
      points.push({ key, value: (value / unit) * rate });
    }
    return points;
  }, [rows, unit, rate]);

  const max = Math.max(0.0001, ...series.map((item) => item.value));
  const total = series.reduce((sum, item) => sum + item.value, 0);
  const width = 900;
  const height = 240;
  const left = 56;
  const bottom = 28;
  const plotW = width - left - 12;
  const plotH = height - bottom - 12;
  const step = plotW / series.length;

  const ticks = [max, max / 2, 0];
  const path = series
    .map((item, index) => {
      const x = left + index * step + step / 2;
      const y = 12 + plotH - (item.value / max) * plotH;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
  const area = `${path} L${left + plotW - step / 2} ${12 + plotH} L${left + step / 2} ${12 + plotH} Z`;

  return (
    <div className="pf-chart-card">
      <div className="pf-chart-head">
        <div>
          <span className="pf-chart-title">消费金额（CNY）</span>
          <span className="pf-chart-total">{formatCny(total)}</span>
        </div>
        <div className="pf-seg">
          <button
            type="button"
            className={mode === "type" ? "on" : ""}
            onClick={() => setMode("type")}
          >
            调用类型
          </button>
          <button
            type="button"
            className={mode === "key" ? "on" : ""}
            onClick={() => setMode("key")}
          >
            API Key
          </button>
        </div>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="pf-chart-svg" role="img">
        <defs>
          <linearGradient id="pfArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#ff8c42" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#ff8c42" stopOpacity="0.04" />
          </linearGradient>
        </defs>
        {ticks.map((tick, index) => {
          const y = 12 + (plotH / (ticks.length - 1)) * index;
          return (
            <g key={index}>
              <line x1={left} y1={y} x2={width - 12} y2={y} stroke="#2c2f35" strokeWidth="1" />
              <text x={left - 8} y={y + 4} textAnchor="end" fontSize="10" fill="#7d838c">
                {tick === 0 ? "0" : tick.toFixed(3)}
              </text>
            </g>
          );
        })}
        <path d={area} fill="url(#pfArea)" />
        <path d={path} fill="none" stroke="#ff8c42" strokeWidth="1.6" />
        {series.map((item, index) => {
          if (item.value === 0) return null;
          const x = left + index * step + step / 2;
          const y = 12 + plotH - (item.value / max) * plotH;
          return <circle key={item.key} cx={x} cy={y} r="2.4" fill="#ff8c42" />;
        })}
        {[0, 10, 20, 29].map((index) => (
          <text
            key={index}
            x={left + index * step + step / 2}
            y={height - 8}
            textAnchor="middle"
            fontSize="10"
            fill="#7d838c"
          >
            {series[index]?.key}
          </text>
        ))}
      </svg>
    </div>
  );
};

export const Usage = ({
  billingView,
  auth: authProp,
}: {
  billingView: boolean;
  auth?: StoredAuth | null;
}) => {
  // 只读一次：每次渲染新建对象会让下面的 effect 反复请求
  const t = useTranslate();
  const [storedAuth] = useState(loadAuth);
  const auth = authProp !== undefined ? authProp : storedAuth;
  const [self, setSelf] = useState<Self | null>(null);
  const [status, setStatus] = useState<Status>({});
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [quotaRows, setQuotaRows] = useState<QuotaRow[]>([]);
  const [range, setRange] = useState(30);
  const [recharging, setRecharging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [appOpen, setAppOpen] = useState(false);
  const [avatar, setAvatar] = useState<string>(() => readAvatar() || "brand-avatar.png");
  const [error, setError] = useState("");
  const [reauthRequired, setReauthRequired] = useState(false);

  useEffect(() => {
    const sync = () => setAvatar(readAvatar() || "brand-avatar.png");
    window.addEventListener("whaleclient:avatar", sync);
    return () => window.removeEventListener("whaleclient:avatar", sync);
  }, []);

  useEffect(() => {
    const sync = () => {
      if (!auth || auth.keyOnly) return;
      void fetchSelf(auth)
        .then((profile) => {
          if (profile) setSelf(profile as Self);
        })
        .catch(() => {});
    };
    window.addEventListener("whaleclient:user", sync);
    return () => window.removeEventListener("whaleclient:user", sync);
  }, [auth]);

  useEffect(() => {
    setError("");
    setReauthRequired(false);
    if (!auth) return;
    if (auth.keyOnly) {
      setReauthRequired(true);
      setError(
        "本设备还没有完成授权，暂时无法查看用量。请点下方「重新登录」，微信登录时按提示在公众号再获取一次验证码即可完成授权。",
      );
      return;
    }
    let alive = true;
    const now = Math.floor(Date.now() / 1000);
    (async () => {
      try {
        const [profile, site, page, data] = await Promise.all([
          fetchSelf(auth),
          request<Status>(auth.server, "/api/status", { method: "GET" }).catch(
            () => ({}) as Status,
          ),
          requestWithAuth<LogPage>(auth, "/api/log/self?p=1&size=100", { method: "GET" }),
          requestWithAuth<QuotaRow[]>(
            auth,
            `/api/data/self?start_timestamp=${now - 30 * 86400}&end_timestamp=${now}`,
            { method: "GET" },
          ).catch(() => []),
        ]);
        if (!alive) return;
        setSelf((profile ?? {}) as Self);
        const remote = (profile as { avatar?: string } | null)?.avatar;
        if (remote) {
          saveAvatar(remote);
          setAvatar(remote);
        }
        setStatus(site ?? {});
        setLogs(page?.items ?? []);
        setQuotaRows(Array.isArray(data) ? data : []);
      } catch (err) {
        if (!alive) return;
        if (isReauthError(err)) setReauthRequired(true);
        setError((err as Error).message);
      }
    })();
    return () => {
      alive = false;
    };
  }, [auth]);

  const unit = status.quota_per_unit || 500000;
  const isUsdBase = status.base_currency === "USD";
  const rate = isUsdBase ? status.usd_exchange_rate || 7.3 : 1;
  const toCny = (quota: number) => (quota / unit) * rate;

  const days = useMemo(() => {
    const cutoff = Date.now() / 1000 - range * 86400;
    return quotaRows.filter((row) => row.created_at >= cutoff);
  }, [quotaRows, range]);

  const spent = days.reduce((sum, row) => sum + toCny(row.quota ?? 0), 0);
  const tokens = days.reduce((sum, row) => sum + (row.token_used ?? 0), 0);
  const requests = logs.filter((row) => row.created_at >= Date.now() / 1000 - range * 86400).length;

  if (!auth) {
    return (
      <div className="pf">
        <div className="pf-main">
          <div className="pf-empty">请先登录</div>
        </div>
      </div>
    );
  }

  return (
    <div className="pf">
      <header className="pf-mobile-bar">
        <div className="pf-mobile-top">
          <a className="pf-mobile-brand" href="/">
            <img src="brand-avatar.png" alt="" />
            <span>小虎鲸</span>
            <span className="pf-badge">开放平台</span>
          </a>
          <a className="pf-mobile-chat" href="#chat">
            <IconChat />
            <span>进入对话</span>
          </a>
        </div>
        <nav className="pf-mobile-tabs" aria-label="开放平台导航">
          <a className={billingView ? "" : "on"} href="#usage">
            用量信息
          </a>
          <button type="button" onClick={() => setRecharging(true)}>
            充值
          </button>
          <a className={billingView ? "on" : ""} href="#billing">
            账单
          </a>
        </nav>
      </header>
      <aside className="pf-side">
        <a className="pf-logo" href="/">
          <img src="brand-avatar.png" alt="" />
          <span>小虎鲸</span>
          <span className="pf-badge">开放平台</span>
        </a>
        <nav className="pf-nav">
          <a className={billingView ? "" : "on"} href="#usage">
            <IconChart />
            用量信息
          </a>
          <button type="button" onClick={() => setRecharging(true)}>
            <IconWallet />
            充值
          </button>
          <a href="#billing" className={billingView ? "on" : ""}>
            <IconBill />
            账单
          </a>
        </nav>
        <a className="pf-cta" href="#chat">
          <IconChat />
          进入对话
        </a>

        <div
          className="pf-account"
          role="button"
          tabIndex={0}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <img src={avatar} alt="" />
          <span>{self?.username || "未登录"}</span>
          <span className="pf-account-more">…</span>
        </div>
        {menuOpen ? (
          <div className="pf-menu">
            <button type="button" onClick={() => setAppOpen(true)}>
              下载手机应用
            </button>
            <a href="#usage">用量与余额</a>
            <a href="#chat">进入对话</a>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                openSettings("account");
              }}
            >
              账号管理
            </button>
            <button type="button" className="danger" onClick={signOut}>
              退出登录
            </button>
          </div>
        ) : null}
      </aside>

      {billingView ? (
        <main className="pf-main">
          <BillingContent auth={auth} />
        </main>
      ) : (
        <main className="pf-main">
          <div className="pf-heading">
            <h1 className="pf-title">用量信息</h1>
            {self && !auth.keyOnly && (
              <Button size="s" variant="outlined" onClick={() => openSettings("account")}>
                {t("settingDialogAsideAccountOptionLabel")}
              </Button>
            )}
          </div>
          <div className="pf-note">所有日期均按 GMT+8 时间显示，数据可能有 5 分钟延迟</div>

          {error ? <div className="pf-error">{error}</div> : null}
          {auth.keyOnly || reauthRequired ? (
            <button type="button" className="pf-topup pf-relogin" onClick={signOut}>
              重新登录
            </button>
          ) : null}

          <div className="pf-balance-row">
            <div className="pf-balance">
              <div className="pf-balance-label">充值余额</div>
              <div className="pf-balance-value">
                {formatCny(toCny(self?.quota ?? 0))}
                <span className="pf-unit">CNY</span>
                <button type="button" className="pf-topup" onClick={() => setRecharging(true)}>
                  去充值
                </button>
              </div>
            </div>
            <div className="pf-balance">
              <div className="pf-balance-label">累计消费金额</div>
              <div className="pf-balance-value">
                {formatCny(toCny(self?.used_quota ?? 0))}
                <span className="pf-unit">CNY</span>
              </div>
            </div>
          </div>

          <div className="pf-toolbar">
            <label className="pf-select">
              <span>时间维度</span>
              <select value={range} onChange={(event) => setRange(Number(event.target.value))}>
                <option value={7}>近 7 天</option>
                <option value={30}>近 30 天</option>
                <option value={90}>近 90 天</option>
              </select>
            </label>
            <label className="pf-select">
              <span>API Key</span>
              <select defaultValue="all">
                <option value="all">全部</option>
              </select>
            </label>
            <button type="button" className="pf-export">
              导出
            </button>
          </div>

          <div className="pf-stats">
            <div className="pf-stat">
              <div className="pf-stat-label">消费金额</div>
              <div className="pf-stat-value">
                {formatCny(spent)} <span className="pf-unit">CNY</span>
              </div>
            </div>
            <div className="pf-stat">
              <div className="pf-stat-label">API 请求次数</div>
              <div className="pf-stat-value">
                {requests} <span className="pf-unit">次</span>
              </div>
            </div>
            <div className="pf-stat">
              <div className="pf-stat-label">Tokens</div>
              <div className="pf-stat-value">{tokens.toLocaleString("en-US")}</div>
            </div>
          </div>

          <Chart rows={days} unit={unit} rate={rate} />

          {logs.length > 0 ? (
            <section className="pf-recent" style={{ marginTop: 24 }}>
              <h2
                className="pf-subtitle"
                style={{ fontSize: 15, fontWeight: 600, marginBottom: 12 }}
              >
                最近调用消费明细
              </h2>
              <div style={{ overflowX: "auto" }}>
                <table
                  className="pf-table"
                  style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}
                >
                  <thead>
                    <tr
                      style={{ textAlign: "left", borderBottom: "1px solid rgba(128,128,128,0.2)" }}
                    >
                      <th style={{ padding: "8px 10px" }}>时间</th>
                      <th style={{ padding: "8px 10px" }}>模型</th>
                      <th style={{ padding: "8px 10px" }}>计量用量</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>费用 (CNY)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.slice(0, 20).map((row, idx) => (
                      <tr
                        key={row.id ?? `${row.created_at}-${idx}`}
                        style={{ borderBottom: "1px solid rgba(128,128,128,0.1)" }}
                      >
                        <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>
                          {new Date(row.created_at * 1000).toLocaleString("zh-CN")}
                        </td>
                        <td style={{ padding: "8px 10px" }}>{row.model_name || "—"}</td>
                        <td style={{ padding: "8px 10px" }}>{formatLogUsage(row)}</td>
                        <td
                          style={{
                            padding: "8px 10px",
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {formatCnyDetail(toCny(row.quota ?? 0))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </main>
      )}

      {recharging && auth ? (
        <Recharge
          key={`${accountStorageScope(auth)}:${auth.sessionId ?? auth.token}`}
          auth={auth}
          unit={{ quotaPerUnit: unit, rate, displayType: status.quota_display_type }}
          onClose={() => setRecharging(false)}
          onPaid={() => {
            void fetchSelf(auth)
              .then((profile) => {
                setSelf(profile ?? null);
                if (profile) updateAuthUser(profile);
              })
              .catch((err: Error) => setError(err.message));
          }}
        />
      ) : null}
      {appOpen ? <AppDialog onClose={() => setAppOpen(false)} /> : null}
      <SettingsDialog />
      <Toast />
    </div>
  );
};
