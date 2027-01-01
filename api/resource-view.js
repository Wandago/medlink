// Authenticated, same-origin resource reader. Never return the original file.
import { verifyToken } from "@clerk/backend";
import sharp from "sharp";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
const require = createRequire(import.meta.url);
const pdfRoot = dirname(require.resolve("pdfjs-dist/package.json"));
const pdfAssets = dir => join(pdfRoot, dir) + sep;
import { createCanvas, DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { unzipSync, strFromU8 } from "fflate";
import WordExtractor from "word-extractor";
import CFB from "cfb";

globalThis.DOMMatrix ||= DOMMatrix;
globalThis.ImageData ||= ImageData;
globalThis.Path2D ||= Path2D;
let pdfModule;
const MAX_BYTES = 20 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const escapeXml = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&apos;" })[c]);
const pathUrl = path => path.split("/").map(encodeURIComponent).join("/");
function fail(status, message) { const e = new Error(message); e.status = status; throw e; }
function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}
function settings() {
  const env = name => (process.env[name] || "").trim().replace(/^["']+|["']+$/g, "");
  let raw = env("SUPABASE_URL") || env("NEXT_PUBLIC_SUPABASE_URL");
  const dashboard = /supabase\.com\/dashboard\/project\/([a-z0-9]+)/i.exec(raw);
  if (dashboard) raw = "https://" + dashboard[1] + ".supabase.co";
  let url = "";
  try { const parsed = new URL(raw); if (parsed.protocol === "https:") url = parsed.origin; } catch {}
  const key = env("SUPABASE_SERVICE_ROLE_KEY") || env("SUPABASE_SECRET_KEY");
  const clerk = env("CLERK_SECRET_KEY");
  if (!url || !key || !clerk) fail(503, "Document viewing needs to be configured by the MedLink administrator. Check the Vercel reader credentials.");
  return { url, key, clerk };
}
function serviceHeaders(cfg) {
  return { apikey: cfg.key, ...(/^sb_secret_/.test(cfg.key) ? {} : { Authorization: "Bearer " + cfg.key }) };
}
async function db(cfg, table, query, method = "GET") {
  const res = await fetch(cfg.url + "/rest/v1/" + table + "?" + new URLSearchParams(query), {
    method, headers: { ...serviceHeaders(cfg), "Content-Type": "application/json", Prefer: "return=representation" }
  });
  if (!res.ok) fail(502, "The resource service is unavailable.");
  return res.json();
}
async function storage(cfg, path, method = "GET") {
  const headers = serviceHeaders(cfg);
  const url = cfg.url + "/storage/v1/object/" + (method === "GET" ? "authenticated/resources/" + pathUrl(path) : "resources");
  const res = await fetch(url, { method, headers: method === "GET" ? headers : { ...headers, "Content-Type":"application/json" },
    body: method === "GET" ? undefined : JSON.stringify({ prefixes: [path] }) });
  if (!res.ok) {
    if (res.status === 404) fail(404, "The uploaded file could not be found in storage. Contact the uploader or administrator.");
    if (res.status === 401 || res.status === 403) fail(503, "The administrator needs to check the reader's storage credentials.");
    fail(502, "The resource storage service is unavailable. Please try again.");
  }
  return res;
}
async function readLimited(res) {
  if (Number(res.headers.get("content-length")) > MAX_BYTES) fail(413, "Resource is too large.");
  const reader = res.body.getReader();
  const chunks = []; let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) { await reader.cancel(); fail(413, "Resource is too large."); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
function wrap(text, width = 72) {
  return String(text).replace(/\r/g, "").split("\n").flatMap(line => {
    const words = line.trim().split(/\s+/); const lines = []; let current = "";
    for (const word of words) {
      if (current && current.length + word.length + 1 > width) { lines.push(current); current = ""; }
      current += (current ? " " : "") + word;
    }
    lines.push(current); return lines;
  });
}
async function textPage(text, page) {
  const lines = wrap(text); const pages = Math.max(1, Math.ceil(lines.length / 48));
  if (page > pages) fail(400, "Page does not exist.");
  const rows = lines.slice((page - 1) * 48, page * 48);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1320"><rect width="100%" height="100%" fill="white"/>' +
    rows.map((line, i) => '<text x="55" y="' + (70 + i * 24) + '" font-family="sans-serif" font-size="18" fill="#18243a">' + escapeXml(line.slice(0, 160)) + '</text>').join("") + '</svg>';
  return { image: await sharp(Buffer.from(svg)).webp().toBuffer(), pages };
}
async function render(bytes, row, page) {
  const ext = (row.file_name || row.file_path || "").split(".").pop().toLowerCase();
  if (ext === "pdf" && bytes.subarray(0, 5).toString() === "%PDF-") {
    pdfModule ||= import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjs = await pdfModule;
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, disableFontFace: true, standardFontDataUrl: pdfAssets("standard_fonts"), cMapUrl: pdfAssets("cmaps"), cMapPacked: true });
    let doc;
    try {
      doc = await task.promise;
      if (page > doc.numPages) fail(400, "Page does not exist.");
      const pdfPage = await doc.getPage(page);
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(1.65, 1500 / Math.max(base.width, base.height));
      const viewport = pdfPage.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await pdfPage.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      return { image: await sharp(canvas.toBuffer("image/png")).webp().toBuffer(), pages: doc.numPages };
    } finally { await task.destroy(); }
  }
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
    if (page !== 1) fail(400, "Page does not exist.");
    return { image: await sharp(bytes, { limitInputPixels: 40000000 }).rotate().resize({ width: 1500, height: 1500, fit: "inside", withoutEnlargement: true }).webp().toBuffer(), pages: 1 };
  }
  if (ext === "txt") return textPage(bytes.toString("utf8").slice(0, 1000000), page);
  if (ext === "doc") {
    const doc = await new WordExtractor().extract(bytes);
    return textPage(doc.getBody().slice(0, 1000000), page);
  }
  if (ext === "ppt") {
    const container = CFB.read(bytes, { type: "buffer" });
    const stream = CFB.find(container, "PowerPoint Document");
    if (!stream) fail(422, "Presentation text could not be read.");
    const data = Buffer.from(stream.content), lines = [];
    function scan(start, end, depth) {
      if (depth > 30) return;
      for (let at = start; at + 8 <= end;) {
        const flags = data.readUInt16LE(at), type = data.readUInt16LE(at + 2), len = data.readUInt32LE(at + 4);
        const from = at + 8, to = from + len;
        if (to > end || to <= at) break;
        if ((flags & 15) === 15) scan(from, to, depth + 1);
        else if (type === 4000 || type === 4008) lines.push(data.subarray(from, to).toString(type === 4000 ? "utf16le" : "latin1"));
        at = to;
      }
    }
    scan(0, data.length, 0);
    if (!lines.length) fail(422, "Presentation text could not be read.");
    return textPage(lines.join("\n").slice(0, 1000000), page);
  }
  if (ext === "docx" || ext === "pptx") {
    // Only inflate required XML, with a bounded uncompressed size.
    let total = 0;
    const files = unzipSync(bytes, { filter: f => {
      const wanted = ext === "docx" ? f.name === "word/document.xml" : /^ppt\/slides\/slide\d+\.xml$/.test(f.name);
      if (!wanted) return false;
      total += f.originalSize;
      if (total > 12000000) fail(413, "Document content is too large.");
      return true;
    } });
    const decode = xml => xml.replace(/<\/(?:w:p|a:p)>/g, "\n").replace(/<[^>]*>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    const names = Object.keys(files).sort((a,b) => a.localeCompare(b, undefined, { numeric:true }));
    if (!names.length) fail(422, "Document text could not be read.");
    return textPage(names.map(n => decode(strFromU8(files[n]))).join("\n\n"), page);
  }
  return { unsupported: true };
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Vary", "Authorization");
  try {
    if (!["GET", "POST", "DELETE"].includes(req.method)) return send(res, 405, { error: "Method not allowed." });
    const cfg = settings();
    if (Object.prototype.hasOwnProperty.call(req.query, "publishedMedia")) {
      const name = String(req.query.publishedMedia || "");
      if (req.method !== "GET" || !/^[a-zA-Z0-9._-]{1,200}$/.test(name) || name.includes("..")) fail(400, "Invalid image.");
      const publicUrl = "/api/resource-view?publishedMedia=" + encodeURIComponent(name);
      const oldUrl = cfg.url + "/storage/v1/object/public/site-media/" + encodeURIComponent(name);
      const slots = await db(cfg, "site_images", { or: "(url.like.*" + publicUrl + ",url.eq." + oldUrl + ")", select: "slot", limit: "1" });
      const covers = await db(cfg, "communities", { or: "(image_url.like.*" + publicUrl + ",image_url.eq." + oldUrl + ")", select: "id", limit: "1" });
      if (!slots.length && !covers.length) {
        const token = /^Bearer (.+)$/i.exec(req.headers.authorization || "")?.[1];
        let claims;
        try { claims = token && await verifyToken(token, { secretKey: cfg.clerk }); } catch {}
        const roles = claims?.sub ? await db(cfg, "user_roles", { user_id: "eq." + claims.sub, select: "role", limit: "1" }) : [];
        if (!["admin", "super_admin"].includes(roles[0]?.role)) fail(403, "Image unavailable.");
      }
      const file = await fetch(cfg.url + "/storage/v1/object/authenticated/site-media/" + encodeURIComponent(name), { headers: serviceHeaders(cfg) });
      if (!file.ok) fail(404, "Image not found.");
      const output = await sharp(await readLimited(file), { limitInputPixels: 40000000 }).rotate().resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      res.statusCode = 200; res.setHeader("Content-Type", "image/webp"); return res.end(output);
    }
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization || "")?.[1];
    if (!token) fail(401, "Sign in to view resources.");
    let claims;
    try { claims = await verifyToken(token, { secretKey: cfg.clerk, ...(process.env.CLERK_AUTHORIZED_PARTIES ? { authorizedParties: process.env.CLERK_AUTHORIZED_PARTIES.split(",").map(s => s.trim()).filter(Boolean) } : {}) }); } catch { fail(401, "Your session has expired."); }
    const user = claims?.sub;
    if (!user || !(await db(cfg, "profiles", { id: "eq." + user, select: "id", limit: "1" })).length) fail(403, "A student profile is required.");
    if (Object.prototype.hasOwnProperty.call(req.query, "attachment")) {
      const path = String(req.query.attachment || "");
      if (!/^[A-Za-z0-9_-]+\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(path) || path.split("/")[0] !== user) fail(403, "Image unavailable.");
      const base = cfg.url + "/storage/v1/object/";
      if (req.method === "DELETE") {
        const del = await fetch(base + "private-images", { method: "DELETE", headers: { ...serviceHeaders(cfg), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: [path] }) });
        if (!del.ok) fail(502, "Image could not be removed.");
        return send(res, 200, { ok: true });
      }
      if (req.method !== "GET") fail(405, "Method not allowed.");
      const file = await fetch(base + "authenticated/private-images/" + pathUrl(path), { headers: serviceHeaders(cfg) });
      if (!file.ok) fail(404, "Image not found.");
      const output = await sharp(await readLimited(file), { limitInputPixels: 40000000 }).rotate().resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      res.statusCode = 200; res.setHeader("Content-Type", "image/webp"); return res.end(output);
    }
    if (Object.prototype.hasOwnProperty.call(req.query, "media")) {
      const name = String(req.query.media || "");
      const role = async () => (await db(cfg, "user_roles", { user_id: "eq." + user, select: "role", limit: "1" }))[0]?.role;
      if (!name) {
        if (req.method !== "GET" || !["admin", "super_admin"].includes(await role())) fail(403, "Admin access required.");
        const list = await fetch(cfg.url + "/storage/v1/object/list/site-media", {
          method: "POST", headers: { ...serviceHeaders(cfg), "Content-Type": "application/json" },
          body: JSON.stringify({ prefix: "", limit: 500, sortBy: { column: "created_at", order: "desc" } })
        });
        if (!list.ok) fail(502, "Image library unavailable.");
        const files = await list.json();
        return send(res, 200, files.filter(f => f.id).map(f => ({ name: f.name, size: f.metadata?.size || 0, type: f.metadata?.mimetype || "", created_at: f.created_at })));
      }
      if (!/^[a-zA-Z0-9._-]{1,200}$/.test(name) || name.includes("..")) fail(400, "Invalid image.");
      if (req.method === "DELETE") {
        if (!["admin", "super_admin"].includes(await role())) fail(403, "Admin access required.");
        const del = await fetch(cfg.url + "/storage/v1/object/site-media", {
          method: "DELETE", headers: { ...serviceHeaders(cfg), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: [name] })
        });
        if (!del.ok) fail(502, "Image could not be deleted.");
        return send(res, 200, { ok: true });
      }
      if (req.method !== "GET") fail(405, "Method not allowed.");
      const image = await fetch(cfg.url + "/storage/v1/object/authenticated/site-media/" + encodeURIComponent(name), { headers: serviceHeaders(cfg) });
      if (!image.ok) fail(404, "Image not found.");
      const bytes = await readLimited(image);
      const output = await sharp(bytes, { limitInputPixels: 40000000 }).rotate().resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/webp");
      return res.end(output);
    }
    if (req.method === "POST") {
      const path = req.body?.path;
      if (typeof path !== "string" || !path.startsWith(user + "/") || path.includes("..") || path.split("/").length !== 2) fail(403, "Invalid file.");
      const rows = await db(cfg, "resources", { file_path: "eq." + path, select: "id", limit: "1" });
      if (rows.length) fail(409, "This file belongs to a resource.");
      await storage(cfg, path, "DELETE");
      return send(res, 200, { ok: true });
    }
    const id = String(req.query.id || "");
    if (!uuid.test(id)) fail(400, "Invalid resource.");
    const rows = await db(cfg, "resources", { id: "eq." + id, select: "id,author_id,file_path,file_name,file_type", limit: "1" });
    const row = rows[0];
    if (!row) fail(404, "Resource not found.");
    // Older uploads may contain a full Supabase URL instead of a bucket path.
    // Accept only this project's resources bucket and the uploader's own folder.
    let filePath = String(row.file_path || "");
    if (/^https?:\/\//i.test(filePath)) {
      try {
        const legacy = new URL(filePath);
        const match = /^\/storage\/v1\/object\/(?:public\/|authenticated\/|sign\/)?resources\/(.+)$/.exec(legacy.pathname);
        if (legacy.origin !== cfg.url || !match) fail(400, "Invalid resource path.");
        filePath = decodeURIComponent(match[1]);
      } catch { fail(400, "Invalid resource path."); }
    } else if (filePath.startsWith("resources/")) {
      filePath = filePath.slice("resources/".length);
    }
    if (filePath.split("/").length !== 2 || filePath.split("/")[0] !== row.author_id || filePath.includes("..") || /[\\\x00-\x1f]/.test(filePath)) fail(400, "This older upload has an invalid storage path. Contact the administrator.");
    if (req.method === "DELETE") {
      if (row.author_id !== user) {
        const roles = await db(cfg, "user_roles", { user_id: "eq." + user, select: "role", limit: "1" });
        if (!["admin", "super_admin", "moderator"].includes(roles[0]?.role)) fail(403, "You cannot delete this resource.");
      }
      await db(cfg, "resources", { id: "eq." + id }, "DELETE");
      await storage(cfg, filePath, "DELETE");
      return send(res, 200, { ok: true });
    }
    const page = Number(req.query.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) fail(400, "Invalid page.");
    const bytes = await readLimited(await storage(cfg, filePath));
    const result = await render(bytes, row, page);
    if (result.unsupported) return send(res, 200, { kind: "unavailable", message: "This older file format cannot be displayed in the reader. Ask the uploader to share a PDF or text version." });
    res.statusCode = 200;
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("X-Page-Count", String(result.pages));
    const mark = '<svg xmlns="http://www.w3.org/2000/svg" width="340" height="34"><rect width="340" height="34" rx="5" fill="#14264a" fill-opacity=".65"/><text x="10" y="23" font-family="sans-serif" font-size="13" fill="white">MedLink · ' + escapeXml(user.slice(0, 35)) + '</text></svg>';
    const meta = await sharp(result.image).metadata();
    const scale = Math.min(1, meta.width / 340, meta.height / 34);
    if (scale < 0.15) return res.end(result.image);
    const stamp = await sharp(Buffer.from(mark)).resize({ width: Math.max(1, Math.floor(340 * scale)), height: Math.max(1, Math.floor(34 * scale)), fit: "fill" }).png().toBuffer();
    res.end(await sharp(result.image).composite([{ input: stamp, gravity: "southeast" }]).webp().toBuffer());
  } catch (err) {
    console.error("Resource viewer:", err.status || 500, err.status ? err.message : "Rendering failed");
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : "The resource could not be displayed." });
  }
}
