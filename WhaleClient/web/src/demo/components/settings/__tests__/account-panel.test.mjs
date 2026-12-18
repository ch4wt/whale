import { afterAll, afterEach, expect, test } from "bun:test";
import { installDOM } from "../../../../gate/__tests__/dom.mjs";
import { stubBrowserGlobals } from "../../../../gate/__tests__/browser-globals.mjs";

const restoreDOM = installDOM();
globalThis.__API_ORIGIN__ ??= "https://api.example.com";
let mobileViewport = false;
window.matchMedia = (query) => ({
  matches: query.includes("768px") ? mobileViewport : false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});
const { createElement } = await import("react");
const { cleanup, fireEvent, render, within } = await import("@testing-library/react");
const { saveAuth } = await import("../../../../gate/api/auth.js");
const { AccountPanel } = await import("../AccountPanel.js");
const { SettingsDialog } = await import("../SettingsDialog.js");
const { closeSettings, openSettings } = await import("../settingsDialogState.js");
const { setLocale } = await import("../../../services/settings.js");

const server = "https://chat.example";
const self = (user) => Response.json({ success: true, data: user });
const verificationMethods = () =>
  Response.json({
    success: true,
    data: {
      methods: [{ method: "password", available: true }],
      oauth_providers: [],
      password_encryption_enabled: false,
    },
  });

const account = (user) =>
  saveAuth({
    server,
    token: "token",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    user,
  });

afterEach(() => {
  cleanup();
  closeSettings();
  mobileViewport = false;
  localStorage.clear();
});
afterAll(restoreDOM);

test("desktop account settings show the supported items and confirm email changes before the form", async () => {
  setLocale("en-US");
  const user = {
    id: 1,
    username: "whale_57",
    email: "zx@example.com",
    has_password: true,
  };
  account(user);
  const requests = [];
  const restore = stubBrowserGlobals({
    Event: window.Event,
    fetch: async (url) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === "/api/user/self") return self(user);
      if (path === "/api/verify/methods") return verificationMethods();
      throw new Error(`Unexpected endpoint ${path}`);
    },
  });
  try {
    const view = render(createElement(AccountPanel));
    expect(view.getByText("Username")).toBeTruthy();
    expect(view.getByText("Security email")).toBeTruthy();
    expect(view.getByText("zx@example.com")).toBeTruthy();
    expect(view.getByText("WeChat")).toBeTruthy();
    expect(view.getByText("Not linked")).toBeTruthy();
    expect(view.getByText("Password")).toBeTruthy();
    expect(view.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(view.queryByText("Avatar")).toBeNull();

    const emailRow = view.getByText("Security email").closest("div");
    expect(within(emailRow).queryByText("Unlink")).toBeNull();
    fireEvent.click(within(emailRow).getByRole("button", { name: "Change" }));
    const confirm = await view.findByRole("dialog");
    expect(within(confirm).getByText("Change the bound security email?")).toBeTruthy();
    expect(within(confirm).getByText(/balance and history in the web app/)).toBeTruthy();
    expect(within(confirm).queryByText("Image verification")).toBeNull();

    fireEvent.click(within(confirm).getByRole("button", { name: "Change" }));
    await view.findByLabelText("Current password");
    expect(view.queryByText("Image verification")).toBeNull();
    expect(view.queryByText("Authenticator code")).toBeNull();
    expect(
      requests.some((path) => path.includes("captcha") || path === "/api/auth/email-code"),
    ).toBe(false);
    expect(requests).toContain("/api/verify/methods");
  } finally {
    restore();
  }
});

test("mobile settings keep account management inside the tab dialog", async () => {
  setLocale("en-US");
  const user = {
    id: 4,
    username: "mobile_user",
    email: "mobile@example.com",
    has_password: true,
  };
  account(user);
  const restore = stubBrowserGlobals({
    Event: window.Event,
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/user/self") return self(user);
      throw new Error(`Unexpected endpoint ${path}`);
    },
  });
  try {
    mobileViewport = true;
    openSettings("account");
    const view = render(createElement(SettingsDialog));
    const dialog = await view.findByRole("dialog");
    const tabs = within(dialog).getByRole("tablist");
    expect(within(tabs).getByRole("tab", { name: "Account" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(within(dialog).getByText("Username")).toBeTruthy();
    expect(await within(dialog).findByText("mobile@example.com")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(within(dialog).queryByRole("heading", { name: "Account" })).toBeNull();

    fireEvent.click(within(tabs).getByRole("tab", { name: "General" }));
    expect(within(dialog).getByText("Theme")).toBeTruthy();
    expect(view.getByRole("dialog")).toBe(dialog);
  } finally {
    restore();
  }
});

test("binding an unbound email starts with a security proof and no captcha", async () => {
  setLocale("en-US");
  const user = {
    id: 2,
    username: "wechat_user",
    wechat_openid: "openid",
    has_password: true,
  };
  account(user);
  const requests = [];
  const restore = stubBrowserGlobals({
    Event: window.Event,
    fetch: async (url, options = {}) => {
      const path = new URL(url).pathname;
      requests.push({ path, options });
      if (path === "/api/user/self") return self(user);
      if (path === "/api/verify/methods") return verificationMethods();
      if (path === "/api/user/login/encryption-key") {
        return Response.json({ success: true, data: { enabled: false } });
      }
      if (path === "/api/verify")
        return Response.json({ success: true, data: { proof_token: "proof" } });
      if (path === "/api/oauth/email/bind/start") {
        return Response.json({
          success: true,
          data: {
            flow_token: "flow",
            email: "new@example.com",
            old_email_required: false,
            expires_at: 0,
            resend_at: Math.floor(Date.now() / 1000) + 60,
            notification_warning: false,
          },
        });
      }
      throw new Error(`Unexpected endpoint ${path}`);
    },
  });
  try {
    const view = render(createElement(AccountPanel));
    const emailRow = view.getByText("Security email").closest("div");
    fireEvent.click(within(emailRow).getByRole("button", { name: "Bind" }));
    const dialog = await view.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Security email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(await view.findByLabelText("Current password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await view.findByLabelText("New email code");

    expect(
      requests.some(({ path }) => path.includes("captcha") || path === "/api/auth/email-code"),
    ).toBe(false);
    const verify = requests.find(({ path }) => path === "/api/verify");
    expect(JSON.parse(verify.options.body)).toEqual({
      scope: "account.binding.bind",
      context: { provider: "email", email: "new@example.com" },
      method: "password",
      password: "secret-password",
    });
    const start = requests.find(({ path }) => path === "/api/oauth/email/bind/start");
    expect(JSON.parse(start.options.body)).toEqual({ email: "new@example.com" });
    expect(start.options.headers.get("X-Security-Proof")).toBe("proof");
  } finally {
    restore();
  }
});

test("email code rate limits surface the server message and disable sending for the retry window", async () => {
  setLocale("en-US");
  const user = {
    id: 3,
    username: "limit_user",
    wechat_openid: "openid",
    has_password: true,
  };
  account(user);
  const restore = stubBrowserGlobals({
    Event: window.Event,
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/user/self") return self(user);
      if (path === "/api/verify/methods") return verificationMethods();
      if (path === "/api/user/login/encryption-key") {
        return Response.json({ success: true, data: { enabled: false } });
      }
      if (path === "/api/verify")
        return Response.json({ success: true, data: { proof_token: "proof" } });
      if (path === "/api/oauth/email/bind/start") {
        return new Response(JSON.stringify({ success: false, message: "Rate limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "45" },
        });
      }
      throw new Error(`Unexpected endpoint ${path}`);
    },
  });
  try {
    const view = render(createElement(AccountPanel));
    const emailRow = view.getByText("Security email").closest("div");
    fireEvent.click(within(emailRow).getByRole("button", { name: "Bind" }));
    const dialog = await view.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Security email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(await view.findByLabelText("Current password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    expect(await view.findByText("Rate limited")).toBeTruthy();
    expect(view.getByRole("button", { name: /Resend in \d+s/ }).disabled).toBe(true);
  } finally {
    restore();
  }
});
