import { afterAll, afterEach, expect, test } from "bun:test";
import { installDOM } from "../../../../gate/__tests__/dom.mjs";
const restore = installDOM();
window.matchMedia = (media) => ({
  matches: false,
  media,
  addEventListener() {},
  removeEventListener() {},
});
window.scrollTo = () => {};
const { createElement } = await import("react");
const { cleanup, fireEvent, render, within } = await import("@testing-library/react");
const { CodeBlock } = await import("../CodeBlock.js");
const { Markdown } = await import("../Markdown.js");
const { setLocale } = await import("../../../services/settings.js");
const code =
  '<html><head><title>Canvas example</title></head><body><canvas style="touch-action:none"></canvas></body></html>';
afterEach(cleanup);
afterAll(restore);

test("streaming and unclosed fences allow source viewing without mounting an iframe", () => {
  setLocale("en-US");
  const view = render(
    createElement(Markdown, {
      content: "```html\n" + code,
      loading: true,
      cacheKey: "stream",
      disableLink: false,
    }),
  );
  expect(view.getByRole("button", { name: "Preview" }).disabled).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Code" }));
  const dialog = within(document.body).getByRole("dialog");
  expect(dialog.querySelector("iframe")).toBeNull();
  expect(dialog.textContent).toContain("Canvas example");
  view.rerender(
    createElement(Markdown, {
      content: "```html\n" + code,
      loading: false,
      cacheKey: "stream",
      disableLink: false,
    }),
  );
  expect(within(dialog).getByRole("button", { name: "Preview" }).disabled).toBe(true);
  view.rerender(
    createElement(Markdown, {
      content: "```html\n" + code + "\n```",
      loading: false,
      cacheKey: "stream",
      disableLink: false,
    }),
  );
  expect(dialog.querySelector("iframe")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Preview" }));
  expect(dialog.querySelector("iframe")).not.toBeNull();
});

test("preview uses strict sandbox, accepts only own runtime errors, refreshes and restores scroll on close", () => {
  setLocale("en-US");
  document.body.style.position = "relative";
  document.body.style.overflow = "auto";
  const view = render(
    createElement(CodeBlock, { code, infostring: "html", loading: false, closed: true }),
  );
  const opener = view.getByRole("button", { name: "Preview" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = within(document.body).getByRole("dialog");
  const frame = dialog.querySelector("iframe");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(document.body.style.position).toBe("fixed");
  const data = { artifactRuntime: "whale-artifact-runtime-v1", message: "runtime failure" };
  window.dispatchEvent(new window.MessageEvent("message", { source: window, data }));
  expect(within(dialog).queryByRole("alert")).toBeNull();
  fireEvent(window, new window.MessageEvent("message", { source: frame.contentWindow, data }));
  expect(within(dialog).getByRole("alert").textContent).toBe("runtime failure");
  fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
  expect(dialog.querySelector("iframe")).not.toBe(frame);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(within(document.body).queryByRole("dialog")).toBeNull();
  expect(document.body.style.position).toBe("relative");
  expect(document.body.style.overflow).toBe("auto");
  expect(document.activeElement === opener).toBe(true);
});

test("ordinary HTML teaching snippets keep original code rendering", () => {
  const view = render(
    createElement(CodeBlock, { code: "<div>示例</div>", infostring: "html", closed: true }),
  );
  expect(view.container.querySelector("pre")?.textContent).toBe("<div>示例</div>");
  expect(view.queryByRole("button", { name: "Preview" })).toBeNull();
});
