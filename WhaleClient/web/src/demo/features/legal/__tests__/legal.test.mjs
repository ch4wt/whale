import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { installDOM } from "../../../../gate/__tests__/dom.mjs";
import { stubBrowserGlobals } from "../../../../gate/__tests__/browser-globals.mjs";
const restoreDOM = installDOM();
globalThis.__API_ORIGIN__ ??= "https://api.example.com";
let mobile = true;
window.matchMedia = (query) => ({
  matches: query.includes("768px") && mobile,
  addEventListener() {},
  removeEventListener() {},
});
const { createElement } = await import("react");
const { render, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const { LegalDocumentDialog, LegalDocumentPage } = await import("../LegalDocument.js");
const { SettingsDialog } = await import("../../../components/settings/SettingsDialog.js");
const { closeSettings, openSettings } =
  await import("../../../components/settings/settingsDialogState.js");
const { setLocale } = await import("../../../services/settings.js");
afterEach(() => {
  cleanup();
  closeSettings();
  localStorage.clear();
  mobile = true;
});
afterAll(restoreDOM);

for (const kind of ["user-agreement", "privacy-policy"]) {
  test(`${kind} renders the supplied initial document with headings, emphasis and readable tables`, async () => {
    setLocale("en-US");
    const content = readFileSync(
      new URL(`../../../../../../../setting/system_setting/${kind}.md`, import.meta.url),
      "utf8",
    );
    const restore = stubBrowserGlobals({
      fetch: async () => Response.json({ success: true, data: content }),
    });
    try {
      const view = render(
        createElement(LegalDocumentPage, { kind, server: "https://api.example.com" }),
      );
      await view.findByRole("heading", { level: 1 });
      expect(view.getAllByRole("heading", { level: 2 }).length).toBeGreaterThan(8);
      expect(view.container.querySelectorAll("strong").length).toBeGreaterThan(10);
      expect(view.container.textContent).toContain("2026年12月20日");
      if (kind === "privacy-policy") expect(view.getByRole("table")).toBeTruthy();
      expect(view.container.textContent).not.toContain("**");
    } finally {
      restore();
    }
  });
}

test("mobile settings open inline, trap focus, close with Escape and fetch the latest version on reopening", async () => {
  setLocale("en-US");
  let version = 1;
  const restore = stubBrowserGlobals({
    fetch: async () => Response.json({ success: true, data: `# Agreement version ${version}` }),
  });
  const originalOpen = window.open;
  window.open = () => {
    throw new Error("Mobile must stay in the app");
  };
  try {
    openSettings("terms");
    const view = render(createElement(SettingsDialog));
    const button = view.getAllByRole("button", { name: "View" })[0];
    button.focus();
    fireEvent.click(button);
    const dialog = await view.findByRole("dialog", { name: "User Agreement" });
    await within(dialog).findByRole("heading", { name: "Agreement version 1" });
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(view.queryByRole("dialog", { name: "User Agreement" })).toBeNull());
    expect(document.activeElement).toBe(button);
    expect(view.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    version = 2;
    fireEvent.click(button);
    await view.findByRole("heading", { name: "Agreement version 2" });
  } finally {
    window.open = originalOpen;
    restore();
  }
});

test("desktop settings open separate public pages for each document without fetching inline", () => {
  mobile = false;
  setLocale("en-US");
  const opened = [];
  const originalOpen = window.open;
  window.open = (...args) => {
    opened.push(args);
    return null;
  };
  try {
    openSettings("terms");
    const view = render(createElement(SettingsDialog));
    const buttons = view.getAllByRole("button", { name: "View" });
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    expect(opened.length).toBe(2);
    expect(opened[0][0]).toContain("#legal/user-agreement");
    expect(opened[1][0]).toContain("#legal/privacy-policy");
    expect(opened[0].slice(1)).toEqual(["_blank", "noopener,noreferrer"]);
    expect(view.queryByRole("dialog", { name: "User Agreement" })).toBeNull();
  } finally {
    window.open = originalOpen;
  }
});

test("failed loading offers retry, empty content has a message, and raw HTML remains inert", async () => {
  setLocale("en-US");
  let response = { success: false, message: "Unavailable" };
  const restore = stubBrowserGlobals({ fetch: async () => Response.json(response) });
  try {
    const view = render(
      createElement(LegalDocumentDialog, {
        kind: "privacy-policy",
        server: "https://api.example.com",
        onClose() {},
      }),
    );
    const retry = await view.findByRole("button", { name: "Retry" });
    response = { success: true, data: "" };
    fireEvent.click(retry);
    await view.findByText("This agreement has not been configured yet.");
    view.unmount();
    response = {
      success: true,
      data: "# Safe\n\n<script>alert(1)</script>\n\n[link](javascript:alert(1))",
    };
    const safe = render(
      createElement(LegalDocumentPage, {
        kind: "privacy-policy",
        server: "https://api.example.com",
      }),
    );
    await safe.findByRole("heading", { name: "Safe" });
    expect(safe.container.querySelector("script")).toBeNull();
    expect(safe.container.querySelector('[href^="javascript:"]')).toBeNull();
  } finally {
    restore();
  }
});

test("reading an agreement during registration preserves the form and never implies consent or submits", async () => {
  setLocale("en-US");
  const { Login } = await import("../../../../gate/views/Login.js");
  const requests = [];
  const restore = stubBrowserGlobals({
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push([path, init?.method ?? "GET"]);
      if (path === "/api/auth/capabilities")
        return Response.json({
          success: true,
          data: {
            email_register_enabled: true,
            captcha_enabled: false,
            wechat_mode: "disabled",
            sms_enabled: false,
          },
        });
      if (path === "/api/privacy-policy")
        return Response.json({ success: true, data: "# Current privacy policy" });
      throw new Error("Unexpected request " + path);
    },
  });
  try {
    const view = render(
      createElement(Login, {
        onDone() {
          throw new Error("Must not sign in");
        },
      }),
    );
    fireEvent.click(await view.findByRole("button", { name: "Register", exact: true }));
    const email = view.getByPlaceholderText("Email for account recovery");
    fireEvent.change(email, { target: { value: "reader@example.com" } });
    fireEvent.click(view.getByRole("button", { name: "Privacy Policy", exact: true }));
    const dialog = await view.findByRole("dialog", { name: "Privacy Policy" });
    await within(dialog).findByRole("heading", { name: "Current privacy policy" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(view.queryByRole("dialog")).toBeNull();
    expect(email.value).toBe("reader@example.com");
    expect(view.getByRole("checkbox").checked).toBe(false);
    expect(requests.some(([, method]) => method === "POST")).toBe(false);
  } finally {
    restore();
  }
});

test("the native Android shell keeps agreements inline even in a wide viewport", async () => {
  mobile = false;
  setLocale("en-US");
  const restore = stubBrowserGlobals({
    __WHALE_APP__: true,
    fetch: async () => Response.json({ success: true, data: "# Native agreement" }),
  });
  const originalOpen = window.open;
  window.open = () => {
    throw new Error("Native shell must not open a browser");
  };
  try {
    openSettings("terms");
    const view = render(createElement(SettingsDialog));
    fireEvent.click(view.getAllByRole("button", { name: "View" })[0]);
    const dialog = await view.findByRole("dialog", { name: "User Agreement" });
    expect(await within(dialog).findByRole("heading", { name: "Native agreement" })).toBeTruthy();
  } finally {
    window.open = originalOpen;
    restore();
  }
});

test("long documents scroll inside the dialog and wide tables keep their own horizontal scroll area", async () => {
  setLocale("en-US");
  const style = document.createElement("style");
  style.textContent = readFileSync(new URL("../legal.css", import.meta.url), "utf8");
  document.head.append(style);
  const restore = stubBrowserGlobals({
    fetch: async () =>
      Response.json({
        success: true,
        data: "# Long policy\n\n| Partner | Information |\n| --- | --- |\n| Provider | Conversation |",
      }),
  });
  try {
    const view = render(
      createElement(LegalDocumentDialog, {
        kind: "privacy-policy",
        server: "https://api.example.com",
        onClose() {},
      }),
    );
    const dialog = view.getByRole("dialog", { name: "Privacy Policy" });
    await within(dialog).findByRole("table");
    expect(getComputedStyle(dialog).maxHeight).toBe("calc(100dvh - 32px)");
    const scroll = dialog.querySelector(".whale-legal-scroll");
    expect(getComputedStyle(scroll).overflowY).toBe("auto");
    expect(getComputedStyle(scroll).overscrollBehavior).toBe("contain");
    const tableScroll = dialog.querySelector(".markdown-table-wrapper");
    expect(getComputedStyle(tableScroll).overflowX).toBe("auto");
    expect(getComputedStyle(tableScroll).maxWidth).toBe("100%");
  } finally {
    style.remove();
    restore();
  }
});
