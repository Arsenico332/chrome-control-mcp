#!/usr/bin/env node
// MCP server that controls Chrome through CDP (puppeteer-core). No extension needed.
// Env:
//   CHROME_PATH        path to the Chrome executable (default: standard macOS path)
//   CHROME_DEBUG_URL   if set (e.g. http://127.0.0.1:9222) attach to an already running Chrome
//   CHROME_USER_DATA   dedicated profile (default: ~/.chrome-control-mcp-profile)
//   CHROME_HEADLESS    "1" for headless

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import puppeteer from "puppeteer-core";
import { z } from "zod";
import os from "node:os";
import path from "node:path";

const CHROME_PATH =
  process.env.CHROME_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DEBUG_URL = process.env.CHROME_DEBUG_URL;
const USER_DATA =
  process.env.CHROME_USER_DATA || path.join(os.homedir(), ".chrome-control-mcp-profile");

let browser = null;
let currentPage = null;
const consoleLogs = new WeakMap();

async function getBrowser() {
  if (browser && browser.connected) return browser;
  if (DEBUG_URL) {
    browser = await puppeteer.connect({ browserURL: DEBUG_URL, defaultViewport: null });
  } else {
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: process.env.CHROME_HEADLESS === "1",
      userDataDir: USER_DATA,
      defaultViewport: null,
      args: ["--no-first-run", "--no-default-browser-check"],
    });
  }
  browser.on("disconnected", () => {
    browser = null;
    currentPage = null;
  });
  return browser;
}

function track(page) {
  if (consoleLogs.has(page)) return;
  const logs = [];
  consoleLogs.set(page, logs);
  page.on("console", (m) => {
    logs.push(`[${m.type()}] ${m.text()}`);
    if (logs.length > 500) logs.shift();
  });
  page.on("pageerror", (e) => {
    logs.push(`[pageerror] ${e.message}`);
    if (logs.length > 500) logs.shift();
  });
}

async function getPage() {
  const b = await getBrowser();
  if (currentPage && !currentPage.isClosed()) return currentPage;
  const pages = await b.pages();
  currentPage = pages[pages.length - 1] || (await b.newPage());
  track(currentPage);
  return currentPage;
}

const text = (t) => ({ content: [{ type: "text", text: String(t) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `Error: ${e?.message || e}` }] });
const safe = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(e);
  }
};

const server = new McpServer({ name: "chrome-control", version: "1.0.0" });

server.tool(
  "list_tabs",
  "List the open tabs (index, title, URL).",
  {},
  safe(async () => {
    const pages = await (await getBrowser()).pages();
    const rows = await Promise.all(
      pages.map(async (p, i) => `${i}${p === currentPage ? "*" : ""}\t${await p.title()}\t${p.url()}`)
    );
    return text(rows.join("\n") || "No tabs");
  })
);

server.tool(
  "new_tab",
  "Open a new tab (optional URL) and make it the active tab.",
  { url: z.string().optional() },
  safe(async ({ url }) => {
    const p = await (await getBrowser()).newPage();
    track(p);
    currentPage = p;
    if (url) await p.goto(url, { waitUntil: "domcontentloaded" });
    return text(`Tab opened: ${p.url()}`);
  })
);

server.tool(
  "select_tab",
  "Select the active tab by index (see list_tabs).",
  { index: z.number().int().min(0) },
  safe(async ({ index }) => {
    const pages = await (await getBrowser()).pages();
    const p = pages[index];
    if (!p) throw new Error("Invalid tab index");
    await p.bringToFront();
    track(p);
    currentPage = p;
    return text(`Active: ${p.url()}`);
  })
);

server.tool(
  "close_tab",
  "Close the tab with the given index (default: active tab).",
  { index: z.number().int().min(0).optional() },
  safe(async ({ index }) => {
    const pages = await (await getBrowser()).pages();
    const p = index === undefined ? await getPage() : pages[index];
    if (!p) throw new Error("Invalid tab index");
    await p.close();
    if (p === currentPage) currentPage = null;
    return text("Tab closed");
  })
);

server.tool(
  "navigate",
  "Go to a URL, or 'back' / 'forward' / 'reload'.",
  { url: z.string() },
  safe(async ({ url }) => {
    const p = await getPage();
    if (url === "back") await p.goBack();
    else if (url === "forward") await p.goForward();
    else if (url === "reload") await p.reload();
    else await p.goto(/^[a-z]+:/i.test(url) ? url : `https://${url}`, { waitUntil: "domcontentloaded" });
    return text(`${await p.title()} — ${p.url()}`);
  })
);

server.tool(
  "get_page_text",
  "Return the visible text of the page (innerText), truncated to max_chars.",
  { max_chars: z.number().int().positive().optional() },
  safe(async ({ max_chars = 20000 }) => {
    const p = await getPage();
    const t = await p.evaluate(() => document.body?.innerText || "");
    return text(t.length > max_chars ? t.slice(0, max_chars) + "\n…[truncated]" : t);
  })
);

server.tool(
  "snapshot",
  "List interactive elements (links, buttons, inputs) with a CSS selector usable in click/type.",
  { limit: z.number().int().positive().optional() },
  safe(async ({ limit = 80 }) => {
    const p = await getPage();
    const items = await p.evaluate((limit) => {
      const sel = 'a[href],button,input,textarea,select,[role=button],[role=link],[onclick]';
      const cssPath = (el) => {
        if (el.id) return `#${CSS.escape(el.id)}`;
        const parts = [];
        while (el && el.nodeType === 1 && el !== document.body) {
          let part = el.tagName.toLowerCase();
          const sibs = [...el.parentNode.children].filter((c) => c.tagName === el.tagName);
          if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(el) + 1})`;
          parts.unshift(part);
          el = el.parentNode;
        }
        return "body > " + parts.join(" > ");
      };
      return [...document.querySelectorAll(sel)]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
        })
        .slice(0, limit)
        .map((el) => {
          const label = (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || el.title || "")
            .trim().replace(/\s+/g, " ").slice(0, 60);
          return `${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ""} "${label}" → ${cssPath(el)}`;
        });
    }, limit);
    return text(items.join("\n") || "No interactive elements");
  })
);

server.tool(
  "click",
  "Click an element (CSS selector) or x,y coordinates.",
  { selector: z.string().optional(), x: z.number().optional(), y: z.number().optional() },
  safe(async ({ selector, x, y }) => {
    const p = await getPage();
    if (selector) {
      await p.waitForSelector(selector, { timeout: 10000 });
      await p.click(selector);
    } else if (x !== undefined && y !== undefined) {
      await p.mouse.click(x, y);
    } else throw new Error("Provide either selector or x,y");
    return text("Clicked");
  })
);

server.tool(
  "type",
  "Type text into a field (CSS selector). clear=true empties it first; submit=true presses Enter afterwards.",
  {
    selector: z.string(),
    text: z.string(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
  },
  safe(async ({ selector, text: t, clear, submit }) => {
    const p = await getPage();
    await p.waitForSelector(selector, { timeout: 10000 });
    if (clear) {
      await p.click(selector, { clickCount: 3 });
      await p.keyboard.press("Backspace");
    }
    await p.type(selector, t);
    if (submit) await p.keyboard.press("Enter");
    return text("Text entered");
  })
);

server.tool(
  "press_key",
  "Press a key (e.g. Enter, Tab, Escape, ArrowDown, Control+A).",
  { key: z.string() },
  safe(async ({ key }) => {
    const p = await getPage();
    const parts = key.split("+");
    const main = parts.pop();
    for (const m of parts) await p.keyboard.down(m);
    await p.keyboard.press(main);
    for (const m of parts.reverse()) await p.keyboard.up(m);
    return text(`Pressed ${key}`);
  })
);

server.tool(
  "scroll",
  "Scroll the page vertically by 'pixels' (negative = up).",
  { pixels: z.number() },
  safe(async ({ pixels }) => {
    const p = await getPage();
    await p.evaluate((n) => window.scrollBy(0, n), pixels);
    return text("Scrolled");
  })
);

server.tool(
  "wait_for",
  "Wait for a CSS selector or a number of milliseconds.",
  { selector: z.string().optional(), ms: z.number().int().min(0).max(30000).optional() },
  safe(async ({ selector, ms }) => {
    const p = await getPage();
    if (selector) await p.waitForSelector(selector, { timeout: 15000 });
    else await new Promise((r) => setTimeout(r, ms ?? 1000));
    return text("OK");
  })
);

server.tool(
  "screenshot",
  "Screenshot of the page (PNG). full_page=true for the whole page.",
  { full_page: z.boolean().optional() },
  safe(async ({ full_page }) => {
    const p = await getPage();
    const data = await p.screenshot({ type: "png", fullPage: !!full_page, encoding: "base64" });
    return { content: [{ type: "image", data, mimeType: "image/png" }] };
  })
);

server.tool(
  "evaluate",
  "Run JavaScript in the page and return the result (JSON). Expression or async function body.",
  { script: z.string() },
  safe(async ({ script }) => {
    const p = await getPage();
    const res = await p.evaluate(async (code) => {
      try {
        return await (0, eval)(code);
      } catch {
        return await new Function(`return (async()=>{${code}})()`)();
      }
    }, script);
    return text(JSON.stringify(res, null, 2) ?? "undefined");
  })
);

server.tool(
  "console_logs",
  "Return the latest console messages/errors of the active tab.",
  { clear: z.boolean().optional() },
  safe(async ({ clear }) => {
    const p = await getPage();
    const logs = consoleLogs.get(p) || [];
    const out = logs.slice(-100).join("\n") || "No logs";
    if (clear) logs.length = 0;
    return text(out);
  })
);

process.on("exit", () => {
  if (browser && !DEBUG_URL) browser.process()?.kill();
});

await server.connect(new StdioServerTransport());
