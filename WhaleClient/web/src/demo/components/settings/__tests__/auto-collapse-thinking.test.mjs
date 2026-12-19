import { afterAll, afterEach, expect, test } from "bun:test";
import { installDOM } from "../../../../gate/__tests__/dom.mjs";

const restoreDOM = installDOM();
globalThis.__API_ORIGIN__ ??= "https://api.example.com";
let mobileViewport = false;
window.matchMedia = (query) => ({
  get matches() {
    return query.includes("768px") ? mobileViewport : false;
  },
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

const { createElement } = await import("react");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { SettingsDialog } = await import("../SettingsDialog.js");
const { closeSettings, openSettings } = await import("../settingsDialogState.js");
const { ReplyArea } = await import("../../messages/ReplyArea.js");
const { setAutoCollapseThinking, setLocale } = await import("../../../services/settings.js");

const thinkingMessage = {
  id: "msg-1",
  role: "assistant",
  thinking: true,
  status: "done",
  createdAt: 1000,
  blocks: [{ type: "thinking", thinking: "Step-by-step reasoning content", startedAt: 1000, endedAt: 3000 }],
};

const thinkingView = {
  steps: [
    {
      type: "thinking",
      key: "thinking-0",
      blocks: [{ type: "thinking", thinking: "Step-by-step reasoning content", startedAt: 1000, endedAt: 3000 }],
    },
  ],
  answer: { text: "Final answer", markdown: "Final answer" },
  sources: [],
  searchResults: [],
};

afterEach(() => {
  cleanup();
  closeSettings();
  mobileViewport = false;
  localStorage.clear();
  setAutoCollapseThinking(true);
});

afterAll(restoreDOM);

test("desktop general settings hide auto-collapse thinking switch", () => {
  mobileViewport = false;
  setLocale("zh-CN");
  openSettings("general");
  const view = render(createElement(SettingsDialog));
  expect(view.queryByRole("switch", { name: "思考内容自动折叠" })).toBeNull();
  expect(view.queryByText("思考内容自动折叠")).toBeNull();
});

test("mobile general settings show auto-collapse thinking switch enabled by default and allow toggling off", () => {
  mobileViewport = true;
  setLocale("zh-CN");
  openSettings("general");
  const view = render(createElement(SettingsDialog));
  const toggle = view.getByRole("switch", { name: "思考内容自动折叠" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(localStorage.getItem("chat-demo:auto-collapse-thinking")).toBe("false");

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem("chat-demo:auto-collapse-thinking")).toBe("true");
});

test("desktop keeps thinking expanded by default even when autoCollapseThinking setting is true", () => {
  mobileViewport = false;
  setLocale("zh-CN");
  setAutoCollapseThinking(true);

  const view = render(
    createElement(ReplyArea, {
      message: thinkingMessage,
      view: thinkingView,
      streaming: false,
      hasResponse: true,
    }),
  );
  expect(view.getByText("Step-by-step reasoning content")).toBeTruthy();
});

test("mobile auto-collapses thinking when response arrives and respects manual expand and off setting", () => {
  mobileViewport = true;
  setLocale("zh-CN");
  setAutoCollapseThinking(true);

  // Streaming without response: expanded
  const view = render(
    createElement(ReplyArea, {
      message: thinkingMessage,
      view: { ...thinkingView, answer: null },
      streaming: true,
      hasResponse: false,
    }),
  );
  expect(view.getByText("Step-by-step reasoning content")).toBeTruthy();

  // Response starts arriving: auto-collapses
  view.rerender(
    createElement(ReplyArea, {
      message: thinkingMessage,
      view: thinkingView,
      streaming: true,
      hasResponse: true,
    }),
  );
  expect(view.queryByText("Step-by-step reasoning content")).toBeNull();

  // User manually clicks title to expand: stays expanded across re-render
  fireEvent.click(view.getByText(/已思考/));
  expect(view.getByText("Step-by-step reasoning content")).toBeTruthy();

  view.rerender(
    createElement(ReplyArea, {
      message: thinkingMessage,
      view: thinkingView,
      streaming: false,
      hasResponse: true,
    }),
  );
  expect(view.getByText("Step-by-step reasoning content")).toBeTruthy();

  // When setting is turned off on mobile, finished messages stay expanded by default
  cleanup();
  setAutoCollapseThinking(false);
  const offView = render(
    createElement(ReplyArea, {
      message: thinkingMessage,
      view: thinkingView,
      streaming: false,
      hasResponse: true,
    }),
  );
  expect(offView.getByText("Step-by-step reasoning content")).toBeTruthy();
});
