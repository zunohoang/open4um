const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const outputDir =
  process.env.QA_OUTPUT_DIR ||
  path.resolve(__dirname, "../../../tmp/qa-functional-review-2026-11-30");
const results = [];
const id = "a".repeat(24),
  owner = "b".repeat(24),
  guest = "c".repeat(24);
const makeLecture = () => ({
  _id: id,
  userId: owner,
  access: "owner",
  title: "QA kiểm tra thực tế",
  folderId: null,
  prompt: "",
  theme: "classic-editorial",
  revision: 2,
  deletedAt: null,
  createdAt: "2026-11-29T00:00:00Z",
  updatedAt: "2026-11-30T00:00:00Z",
  aiChatHistory: [],
  slides: [
    {
      id: "slide-1",
      title: "Kiểm tra",
      bullets: [],
      components: [
        {
          id: "title-slide-1",
          type: "title",
          content: "Kiểm tra tiếng Việt",
          x: 8,
          y: 8,
          width: 84,
          fontSize: 32,
          fontFamily: "sans",
          color: "#1c1917",
        },
        {
          id: "comp-note",
          type: "text",
          content: "Nội dung kiểm tra xuống dòng tiếng Việt. ".repeat(6),
          x: 8,
          y: 30,
          width: 55,
          fontSize: 23,
          fontFamily: "sans",
          color: "#10b981",
        },
        {
          id: "shape-one",
          type: "shape",
          shapeType: "rounded-rect",
          x: 70,
          y: 40,
          width: 20,
          height: 20,
          fillColor: "#eeeeee",
          borderRadius: 0,
        },
        {
          id: "shape-two",
          type: "shape",
          shapeType: "rectangle",
          x: 70,
          y: 68,
          width: 20,
          height: 20,
          fillColor: "#eeeeee",
        },
      ],
    },
  ],
});
async function fixture(browser, access = "owner", draft) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
  });
  let lecture = makeLecture();
  lecture.access = access;
  let failWrites = false;
  let shares = [];
  const userId = access === "owner" ? owner : guest;
  const user = {
    id: userId,
    name: "QA Local",
    email: "qa@example.test",
    role: "user",
    creditBalance: 100,
  };
  const requests = [],
    errors = [];
  await context.addInitScript(
    ({ draft, userId }) => {
      localStorage.setItem("accessToken", "qa-local-token");
      localStorage.setItem("refreshToken", "qa-local-refresh");
      if (draft)
        localStorage.setItem(
          "abslider_offline_draft_" + draft.lecture._id,
          JSON.stringify(draft),
        );
    },
    { draft, userId },
  );
  await context.route("http://127.0.0.1:5199/api/v1/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.replace("/api/v1", "");
    requests.push({ method: req.method(), path, body: req.postDataJSON() });
    let data = {};
    if (path.startsWith("/auth/")) data = user;
    else if (path === `/lectures/${id}`) data = lecture;
    else if (path === `/lectures/${id}/autosave`) {
      if (failWrites) return route.abort("internetdisconnected");
      const body = req.postDataJSON();
      if (body.revision !== lecture.revision)
        return route.fulfill({
          status: 409,
          json: { success: false, message: "Phiên bản đã thay đổi" },
        });
      lecture = { ...lecture, ...body, revision: lecture.revision + 1 };
      data = { revision: lecture.revision, savedAt: new Date().toISOString() };
    } else if (path.endsWith("/shares")) {
      if (req.method() === "POST") {
        const body = req.postDataJSON();
        shares = [
          {
            userId: guest,
            email: body.email.trim().toLowerCase(),
            role: body.role,
          },
        ];
      }
      data = shares;
    } else if (path.includes("/shares/") && req.method() === "DELETE") {
      shares = [];
      data = [];
    } else if (path === "/lectures/shared-with-me") data = [];
    else if (path === "/lectures/counts") data = { total: 1, folders: {} };
    else if (path === "/lectures")
      data = { items: [], total: 0, page: 1, limit: 20 };
    else if (path === "/folders") data = [];
    else if (path.endsWith("/ai-chat"))
      data = {
        reply: "Xin chào kiểm thử",
        action: "CHAT_ONLY",
        creditSpent: 0,
        creditBalance: 100,
        aiChatHistory: [
          { id: "user-1", role: "user", text: "Xin chào" },
          { id: "ai-1", role: "assistant", text: "Xin chào kiểm thử" },
        ],
      };
    return route.fulfill({ json: { success: true, data } });
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`http://127.0.0.1:5187/editor/${id}`);
  if (access === "viewer")
    await page
      .getByText("Chỉ xem", { exact: true })
      .waitFor({ timeout: 20000 });
  await page
    .locator(access === "viewer" ? "main" : "[data-slide-editor-canvas]")
    .waitFor({ timeout: 20000 });
  return {
    context,
    page,
    requests,
    errors,
    getLecture: () => lecture,
    failWrites: () => {
      failWrites = true;
    },
  };
}
async function run(name, fn) {
  if (process.env.QA_CASE && !name.includes(process.env.QA_CASE)) return;
  try {
    await fn();
    results.push({ name, pass: true });
    console.log("PASS", name);
  } catch (e) {
    results.push({ name, pass: false, error: String(e) });
    console.log("FAIL", name, String(e));
  }
}
(async () => {
  await fs.mkdir(outputDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath:
      process.env.QA_CHROME_PATH ||
      (process.platform === "win32"
        ? "C:/Program Files/Google/Chrome/Application/chrome.exe"
        : undefined),
    headless: true,
  });
  await run("viewer: locked controls and no autosave", async () => {
    const f = await fixture(browser, "viewer");
    for (const label of ["Thêm slide", "Xóa slide", "Nhân bản slide"])
      assert(
        await f.page
          .getByRole("button", { name: label, exact: true })
          .isDisabled(),
      );
    await f.page.keyboard.press("Control+s");
    await f.page.keyboard.press("Delete");
    assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 0);
    assert.deepEqual(f.errors, []);
    await f.context.close();
  });
  await run(
    "popup bounds, custom color, invalid font size and radius zero",
    async () => {
      const f = await fixture(browser);
      for (const width of [1280, 1440, 1920]) {
        await f.page.setViewportSize({ width, height: 1000 });
        await f.page.locator('[data-component-id="comp-note"]').click();
        await f.page.getByTitle("Màu chữ", { exact: true }).click();
        const popup = f.page.locator("[data-color-picker]");
        await popup.waitFor();
        const box = await popup.boundingBox();
        assert(
          box.x >= 0 &&
            box.x + box.width <= width &&
            box.y >= 0 &&
            box.y + box.height <= 1000,
        );
        await f.page.keyboard.press("Escape");
        assert.equal(await popup.count(), 0);
      }
      const input = f.page.getByTitle("Nhập cỡ chữ", { exact: true });
      await input.fill("23");
      await input.press("Tab");
      await input.click();
      await input.press("Control+a");
      await input.pressSequentially("abc");
      assert.equal(await input.inputValue(), "23");
      await f.page.locator('[data-component-id="shape-one"]').click();
      const radius = await f.page
        .locator('[data-component-id="shape-one"] > div')
        .first()
        .evaluate((el) => getComputedStyle(el).borderRadius);
      assert.equal(radius, "0px");
      assert.deepEqual(f.errors, []);
      await f.context.close();
    },
  );
  await run("IME Enter and persistent greeting", async () => {
    const f = await fixture(browser);
    const input = f.page.getByPlaceholder("Prompt vào đây");
    await input.fill("Xin chào");
    const before = f.requests.filter((r) => r.path.endsWith("/ai-chat")).length;
    await input.dispatchEvent("keydown", {
      key: "Enter",
      keyCode: 13,
      isComposing: true,
      bubbles: true,
    });
    assert.equal(
      f.requests.filter((r) => r.path.endsWith("/ai-chat")).length,
      before,
    );
    await input.press("Enter");
    await f.page.getByText("Xin chào kiểm thử", { exact: true }).waitFor();
    assert(
      await f.page.getByText(/Xin chào! Tôi là trợ lý slide AI/).isVisible(),
    );
    assert.deepEqual(f.errors, []);
    await f.context.close();
  });
  await run("stale draft requires extra overwrite confirmation", async () => {
    const old = makeLecture();
    old.revision = 1;
    old.title = "Bản nháp cũ";
    const f = await fixture(browser, "owner", {
      lecture: old,
      savedAt: "2026-11-29T12:00:00Z",
      savedBy: owner,
    });
    await f.page
      .getByRole("button", { name: "Khôi phục", exact: true })
      .click();
    assert(await f.page.getByText(/CẢNH BÁO: Máy chủ đã thay đổi/).isVisible());
    assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 0);
    await f.page.getByRole("button", { name: "Bỏ qua", exact: true }).click();
    assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 0);
    assert.deepEqual(f.errors, []);
    await f.context.close();
  });
  await run(
    "editor shared draft belongs to the editing account and can restore",
    async () => {
      const f = await fixture(browser, "editor");
      f.failWrites();
      const title = f.page.getByTitle("Click để đổi tên bài giảng");
      await title.fill("Nháp của editor");
      await title.press("Enter");
      await f.page.keyboard.press("Control+s");
      await f.page.waitForFunction(
        (id) => !!localStorage.getItem("abslider_offline_draft_" + id),
        id,
      );
      const draft = await f.page.evaluate(
        (id) =>
          JSON.parse(localStorage.getItem("abslider_offline_draft_" + id)),
        id,
      );
      assert.equal(draft.savedBy, guest);
      await f.page.reload();
      await f.page
        .getByRole("button", { name: "Khôi phục", exact: true })
        .waitFor();
      assert.deepEqual(f.errors, []);
      await f.context.close();
    },
  );
  await run("custom white title color survives theme change", async () => {
    const f = await fixture(browser);
    const color = await f.page.evaluate(async () => {
      const { syncSlideWithTheme } =
        await import("/src/features/slide-editor/utils/slide.ts");
      const updated = syncSlideWithTheme(
        {
          id: "s",
          title: "",
          bullets: [],
          theme: "classic-editorial",
          components: [
            {
              id: "title-s",
              type: "title",
              content: "Custom white",
              color: "#ffffff",
            },
          ],
        },
        "warm-coral",
      );
      return updated.components[0].color;
    });
    assert.equal(color, "#ffffff");
    await f.context.close();
  });
  await run(
    "PNG export has exact resolution and preserves text wrapping",
    async () => {
      const f = await fixture(browser);
      await f.page.evaluate(() => {
        function lines(el) {
          const range = document.createRange();
          range.selectNodeContents(el);
          return [
            ...new Set(
              [...range.getClientRects()]
                .filter((r) => r.height > 0)
                .map((r) => Math.round(r.top)),
            ),
          ].length;
        }
        window.qaEditorLines = lines(
          document.querySelector('[data-component-id="comp-note"] span'),
        );
        new MutationObserver(() => {
          const capture = document.querySelector(
            '[aria-hidden="true"] > .relative',
          );
          if (capture) {
            const el = [...capture.querySelectorAll("span")].find((el) =>
              el.textContent.startsWith("Nội dung kiểm tra"),
            );
            if (el) window.qaCaptureLines = lines(el);
          }
        }).observe(document.body, { childList: true, subtree: true });
      });
      await f.page.getByTitle("Xuất bài giảng (ảnh PNG hoặc PDF)").click();
      const downloadPromise = f.page.waitForEvent("download", {
        timeout: 30000,
      });
      await f.page.getByRole("button", { name: /Xuất slide hiện tại/ }).click();
      const download = await downloadPromise;
      const path = await download.path();
      const png = await fs.readFile(path);
      assert.equal(png.readUInt32BE(16), 2560);
      assert.equal(png.readUInt32BE(20), 1440);
      const counts = await f.page.evaluate(() => [
        window.qaEditorLines,
        window.qaCaptureLines,
      ]);
      assert.equal(counts[0], counts[1]);
      await f.page.screenshot({ path: outputDir + "/editor-export.png" });
      assert.deepEqual(f.errors, []);
      await f.context.close();
    },
  );
  await run(
    "source paste shows exact truncation and respects selection",
    async () => {
      const f = await fixture(browser);
      await f.page
        .getByTitle("Tài liệu nguồn & Ghi chú tham khảo", { exact: true })
        .click();
      const input = f.page.getByRole("dialog").locator("textarea");
      await input.fill("x".repeat(9999));
      await input.evaluate((el) => {
        el.setSelectionRange(9999, 9999);
        const data = new DataTransfer();
        data.setData("text/plain", "a".repeat(10));
        el.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      assert.equal((await input.inputValue()).length, 10000);
      assert(await f.page.getByText(/đã cắt 9 ký tự thừa/).isVisible());
      await input.evaluate((el) => {
        el.setSelectionRange(0, 10);
        const data = new DataTransfer();
        data.setData("text/plain", "a".repeat(11));
        el.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      assert.equal((await input.inputValue()).length, 10000);
      assert(await f.page.getByText(/đã cắt 1 ký tự thừa/).isVisible());
      await f.context.close();
    },
  );
  await run("snap to another object and Undo restores the drag", async () => {
    const f = await fixture(browser);
    const canvas = await f.page
      .locator("[data-slide-editor-canvas]")
      .boundingBox();
    await f.page.mouse.move(
      canvas.x + canvas.width * 0.8,
      canvas.y + canvas.height * 0.78,
    );
    await f.page.mouse.down();
    await f.page.mouse.move(
      canvas.x + canvas.width * 0.8,
      canvas.y + canvas.height * 0.5,
      { steps: 10 },
    );
    const guide = f.page.locator(
      "[data-slide-editor-canvas] > div.pointer-events-none.inset-x-0",
    );
    assert(await guide.isVisible());
    await f.page.mouse.up();
    assert.equal(
      await f.page
        .locator('[data-component-id="shape-two"]')
        .evaluate((el) => el.style.top),
      "40%",
    );
    await f.page.keyboard.press("Control+z");
    assert.equal(
      await f.page
        .locator('[data-component-id="shape-two"]')
        .evaluate((el) => el.style.top),
      "68%",
    );
    await f.context.close();
  });
  await run("offline logout clears the local session", async () => {
    const f = await fixture(browser);
    await f.context.route("**/auth/logout", (route) =>
      route.abort("internetdisconnected"),
    );
    await f.page
      .getByRole("button", { name: "Mở menu tài khoản", exact: true })
      .click();
    await f.page.getByRole("menuitem", { name: "Đăng xuất" }).click();
    await f.page.getByRole("button", { name: "Xác nhận", exact: true }).click();
    await f.page.waitForURL("http://127.0.0.1:5187/");
    assert.equal(
      await f.page.evaluate(() => localStorage.getItem("accessToken")),
      null,
    );
    assert.equal(
      await f.page.evaluate(() => localStorage.getItem("refreshToken")),
      null,
    );
    await f.context.close();
  });
  await run("share dialog: add viewer, change editor, revoke", async () => {
    const f = await fixture(browser);
    await f.page
      .getByRole("button", { name: "Chia sẻ bài giảng", exact: true })
      .click();
    await f.page
      .getByRole("button", { name: "Chia sẻ", exact: true })
      .waitFor();
    await f.page
      .getByRole("textbox", { name: "Email người dùng" })
      .fill("guest@example.test");
    await f.page.getByRole("button", { name: "Chia sẻ", exact: true }).click();
    const role = f.page.getByRole("combobox", {
      name: "Quyền của guest@example.test",
    });
    await role.waitFor();
    assert.equal(await role.inputValue(), "viewer");
    await role.selectOption("editor");
    await f.page.waitForFunction(
      () =>
        document.querySelector(
          'select[aria-label="Quyền của guest@example.test"]',
        )?.value === "editor",
    );
    assert(
      f.requests.some(
        (r) =>
          r.path.endsWith("/shares") &&
          r.method === "POST" &&
          r.body.role === "editor",
      ),
    );
    await f.page.screenshot({ path: outputDir + "/sharing-dialog.png" });
    await f.page.getByRole("button", { name: "Thu hồi", exact: true }).click();
    await f.page.getByText("Chưa chia sẻ với ai.", { exact: true }).waitFor();
    assert.deepEqual(f.errors, []);
    await f.context.close();
  });
  await run(
    "text selection keeps inline color when using the portal picker",
    async () => {
      const f = await fixture(browser);
      await f.page.locator('[data-component-id="comp-note"]').dblclick();
      const input = f.page.locator("textarea[data-slide-canvas-text]");
      await input.press("Control+Home");
      for (let i = 0; i < 8; i++) await input.press("Shift+ArrowRight");
      await f.page.getByTitle("Màu chữ", { exact: true }).click();
      await f.page.getByPlaceholder("#HEX").fill("#ff0000");
      const saved = f.page.waitForResponse(
        (r) => r.url().includes("/autosave") && r.status() === 200,
      );
      await f.page.keyboard.press("Control+s");
      await saved;
      const component = f
        .getLecture()
        .slides[0].components.find((c) => c.id === "comp-note");
      assert(
        component.textFormats?.some(
          (run) =>
            run.start === 0 && run.end === 8 && run.style.color === "#ff0000",
        ),
      );
      assert.equal(component.color, "#10b981");
      await f.context.close();
    },
  );
  await run(
    "viewer PDF export and presentation use the selected slide",
    async () => {
      const f = await fixture(browser, "viewer");
      const second = structuredClone(f.getLecture().slides[0]);
      second.id = "slide-2";
      second.components = [
        {
          ...second.components[0],
          id: "title-slide-2",
          content: "Slide thứ hai",
        },
      ];
      f.getLecture().slides.push(second);
      await f.page.reload();
      await f.page.getByRole("button", { name: "2", exact: true }).click();
      await f.page
        .getByRole("button", { name: "Xuất file", exact: true })
        .click();
      const ready = f.page.waitForEvent("download", { timeout: 30000 });
      await f.page
        .getByRole("button", { name: /Xuất toàn bộ bài giảng/ })
        .click();
      const download = await ready;
      await download.saveAs(outputDir + "/viewer-export.pdf");
      const bytes = await fs.readFile(outputDir + "/viewer-export.pdf");
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
      await f.page
        .getByRole("button", { name: "Trình chiếu", exact: true })
        .click();
      await f.page.waitForURL("**/presentation/" + id);
      await f.page
        .locator("main.bg-black")
        .getByText("Slide thứ hai", { exact: true })
        .waitFor();
      assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 0);
      assert.deepEqual(f.errors, []);
      await f.context.close();
    },
  );
  await browser.close();
  await fs.writeFile(
    outputDir + "/results.json",
    JSON.stringify(results, null, 2),
  );
  if (results.some((r) => !r.pass)) process.exitCode = 1;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
