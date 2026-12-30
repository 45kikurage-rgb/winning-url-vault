import { sortingDeletePreview, deleteSortingItems } from './sorting-delete.js';
import { claimFinalization, recoverFinalizations } from './finalize-ownership.js';
import { singleWinPreview, registerSingleWin, singleWinStatus, singleWinAvailability } from './single-wins.js';
import {intakeSource,requestIntakeSource} from './intake-source.js';
import {chiritumoHistory} from './chiritumo-history.js';
import { isTikTokLongVideo } from '../public/tiktok-video.js';
import { classifyTikTokVideos, recoverTikTokVideos, tikTokVideoSummary, tikTokVideoRoute } from './tiktok-videos.js';

import { listDisplayNames, saveDisplayName } from './display-names.js';
import { balanceRecheckOverview, recheckBalances } from "./balance-recheck.js";
import { summarizeAnalysisAmounts } from "./analysis-amount.js";
import { usageOverview, recheckUsage, deleteUsed, markUsed } from './usage.js';
import {IntakeError,sendingIdentity,limitSending,listSendingTokens,issueSendingToken,revokeSendingToken} from './sending-auth.js';
import {readIntake,beginIntake,materializeIntake,dispatchIntake,recoverIntakes} from './intake.js';
import { modeInfo, changeMode, maybeReceiveProvisional, provisionalOverview, publishBucket, deleteProvisionalItem } from "./provisional.js";
import { lawsonLoginUrl, lawsonCampaignKey } from './lawson-url.js';
import { registeredDevice, deviceSessionValid, newDeviceCookie, enrollDevice, challengeDevice, verifyDevice } from './device-auth.js';
import { analyzeCouponImage } from './image-analysis.js';
import { receiveScreenshots, listScreenshotGroups, downloadScreenshotZip } from './screenshots.js';
import {
  classifyValue, codeCard, expiryOptionalConditions, extractInputValues, isGenericName, normalizeAnalysis,
  normalizeName, normalizeRedeemPlace, normalizeSpecification, stableJson, stripAnalysisImages
} from "./core.js";
import { cleanupAnalysisImages } from "./analysis-cleanup.js";
import { deleteClosedCampaignData, finalizeRevenueMonths, tombstonedCanonicals } from "./campaign-cleanup.js";
import { backfillCokeOnCodes } from "./cokeon-duplicates.js";
import {
  VaultLedgerError, assignCardToCampaign, assignmentPreview, reassignmentPreview, reassignWinningProduct, closeCampaign, closePreview,
  enrichCards, getRevenueSummary, outboxStatus, processOutbox, processRevenueOutbox, refreshCampaigns, retryOutbox,
  setUnitPrice, setPricingMode, amountBreakdown, startCorrection
} from "./ledger.js";
import {
  cancelExportBatch, completeExportBatch, completeExportItem, getExportBatch,
  getPendingExportBatch, listWinningLists, listAllProductItems, nextExportItem, setOutputMethod,
  startExportBatch, undoExportBatch, setFolderVisibility, inspectUnexportedItems, setManualFinished
} from "./extraction.js";

const VERSION = "0.15.9";
const ANALYSIS_BATCH_SIZE = 40;
const SESSION_COOKIE = "wuv_session";
const SESSION_SECONDS = 60 * 60 * 24 * 30;
const encoder = new TextEncoder();
const securityHeaders = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY"
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...securityHeaders }
});
const nowSql = () => new Date().toISOString();
const id = () => crypto.randomUUID();

function hex(bytes) {
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes) {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function safeEqual(left, right) {
  const a = encoder.encode(String(left || ""));
  const b = encoder.encode(String(right || ""));
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) difference |= (a[index] || 0) ^ (b[index] || 0);
  return difference === 0;
}

async function sha256(value) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

function cookieValue(request, name) {
  const source = request.headers.get("cookie") || "";
  for (const part of source.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

async function authenticated(request, env) {
  if (!env.SESSION_SECRET) return false;
  const token = cookieValue(request, SESSION_COOKIE);
  const device = await registeredDevice(env);
  // Activating a registered device invalidates every previous password-only
  // cookie, and blocks sessions from unregistered browsers.
  if (device) return deviceSessionValid(env, token, device);
  if (!env.ACCESS_PASSWORD_SHA256) return false;
  const [expiryText, signature] = token.split(".");
  const expiry = Number(expiryText);
  if (!expiry || expiry <= Math.floor(Date.now() / 1000) || !signature) return false;
  return safeEqual(signature, await sign(expiryText, env.SESSION_SECRET));
}

async function loginIdentifier(request, env) {
  const address = request.headers.get("cf-connecting-ip") || "local";
  return sha256(`${env.SESSION_SECRET}:${address}`);
}

async function login(request, env) {
  if (await registeredDevice(env)) {
    return json({ok:false,error:"このサイトは登録済み端末専用です"},403);
  }
  if (!env.ACCESS_PASSWORD_SHA256 || !env.SESSION_SECRET) {
    return json({ ok: false, error: "ログイン設定が未完了です" }, 503);
  }
  const identifier = await loginIdentifier(request, env);
  const row = await env.DB.prepare("SELECT attempts,blocked_until,window_started FROM auth_rate_limits WHERE identifier_hash=?")
    .bind(identifier).first();
  const now = Date.now();
  if (row?.blocked_until && Date.parse(row.blocked_until) > now) {
    return json({ ok: false, error: "ログイン試行が多すぎます。15分後に再度お試しください" }, 429);
  }
  const body = await request.json().catch(() => ({}));
  const passwordHash = await sha256(String(body.password || ""));
  if (!safeEqual(passwordHash, env.ACCESS_PASSWORD_SHA256)) {
    const windowStarted = row?.window_started && now - Date.parse(row.window_started) < 15 * 60 * 1000
      ? row.window_started : new Date(now).toISOString();
    const attempts = windowStarted === row?.window_started ? Number(row?.attempts || 0) + 1 : 1;
    const blockedUntil = attempts >= 5 ? new Date(now + 15 * 60 * 1000).toISOString() : null;
    await env.DB.prepare(`INSERT INTO auth_rate_limits (identifier_hash,attempts,window_started,blocked_until,updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(identifier_hash) DO UPDATE SET attempts=excluded.attempts,
      window_started=excluded.window_started,blocked_until=excluded.blocked_until,updated_at=excluded.updated_at`)
      .bind(identifier, attempts, windowStarted, blockedUntil, new Date(now).toISOString()).run();
    return json({ ok: false, error: attempts >= 5 ? "ログイン試行が多すぎます。15分後に再度お試しください" : "アクセスパスワードが違います" }, attempts >= 5 ? 429 : 401);
  }
  await env.DB.prepare("DELETE FROM auth_rate_limits WHERE identifier_hash=?").bind(identifier).run();
  const expiry = Math.floor(now / 1000) + SESSION_SECONDS;
  const signature = await sign(String(expiry), env.SESSION_SECRET);
  const response = json({ ok: true, authenticated: true, mode: env.OPERATION_MODE || "trial" });
  response.headers.append("set-cookie", `${SESSION_COOKIE}=${expiry}.${signature}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`);
  return response;
}

function logout(env) {
  const response = json({ ok: true, authenticated: false, mode: env.OPERATION_MODE || "trial" });
  response.headers.append("set-cookie", `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
  return response;
}

function protectedAsset(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function patternKey(value) {
  try { return new URL(value).hostname.toLowerCase(); } catch { return "unknown-input"; }
}

async function audit(env, itemId, action, detail = {}) {
  await env.DB.prepare("INSERT INTO audit_log (id,item_id,action,detail) VALUES (?,?,?,?)")
    .bind(id(), itemId || null, action, JSON.stringify(detail)).run();
}

async function markUnresolved(env, item, reason, lastError = "") {
  await env.DB.batch([
    env.DB.prepare("UPDATE items SET status='unresolved',card_id=NULL,pending_id=NULL,analyzed_at=? WHERE id=?")
      .bind(nowSql(), item.id),
    env.DB.prepare(`INSERT INTO unresolved_items (item_id,reason,pattern_key,last_error,updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET reason=excluded.reason,pattern_key=excluded.pattern_key,
      last_error=excluded.last_error,updated_at=excluded.updated_at`)
      .bind(item.id, reason, patternKey(item.value), lastError || null, nowSql())
  ]);
  await audit(env, item.id, "unresolved", { reason });
  return { id: item.id, status: "unresolved", reason };
}

async function assignCard(env, itemId, cardId, analysis = null) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE items SET status='active',card_id=?,pending_id=NULL,analysis_json=COALESCE(?,analysis_json),
      analyzed_at=?,classified_at=? WHERE id=?`).bind(cardId, analysis ? JSON.stringify(analysis) : null, nowSql(), nowSql(), itemId),
    env.DB.prepare("DELETE FROM unresolved_items WHERE item_id=?").bind(itemId)
  ]);
  await audit(env, itemId, "classified", { cardId });
  return { id: itemId, status: "active", cardId };
}

async function ensureCodeCard(env, type, source='arunomatic', write = statements => env.DB.batch(statements)) {
  const model = codeCard(type);
  if (!model) return null;
  const requiredConditions = stableJson(model.conditions);
  const matchKey = [normalizeName(model.normalizedName), normalizeSpecification(model.specification),
    normalizeRedeemPlace(model.redeemPlace), requiredConditions].join("\u001f");
  let product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  if (!product) {
    const productId = id();
    await write([env.DB.prepare(`INSERT OR IGNORE INTO product_master
      (id,source_type,raw_name,normalized_name,display_name,redeem_place,specification,required_conditions,match_key,confirmed)
      VALUES (?,?,?,?,?,?,?,?,?,1)`).bind(productId, model.sourceType, model.rawName, normalizeName(model.normalizedName),
        model.displayName, normalizeRedeemPlace(model.redeemPlace), normalizeSpecification(model.specification), requiredConditions, matchKey)]);
    product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  }
  let card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on='' AND intake_source=? ").bind(product.id,source).first();
  if (!card) {
    const cardId = id();
    await write([env.DB.prepare("INSERT OR IGNORE INTO cards (id,product_id,expires_on,locked,intake_source) VALUES (?,?,'',1,?)").bind(cardId, product.id,source)]);
    card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on='' AND intake_source=? ").bind(product.id,source).first();
  }
  return card.id;
}

async function analyzerRequest(env, values, options = {}) {
  if (!values.length) return [];
  const analysisUrls = values.map(value => lawsonLoginUrl(value) || value);
  const request = new Request("https://coupon-analyzer.internal/api/analyze-detail", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: analysisUrls.map((value, index) => ({ label: String(index + 1), url: value })),
      mode: options.mode === "fast" ? "fast" : "stable",
      renderImage: options.renderImage === true,
      includeProductImage: options.includeProductImage === true })
  });
  let response;
  if (env.COUPON_ANALYZER?.fetch) response = await env.COUPON_ANALYZER.fetch(request);
  else if (env.ANALYZER_BASE_URL) response = await fetch(new Request(new URL("/api/analyze-detail", env.ANALYZER_BASE_URL), request));
  else throw new Error("Coupon Analyzer Service Bindingが未設定です");
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Analyzer HTTP ${response.status}`);
  if (!Array.isArray(payload.results)) throw new Error("Analyzerの応答形式が不正です");
  return payload.results.map(result => {
    const index = Number(result?.label) - 1;
    if (Number.isInteger(index) && index >= 0 && index < values.length && result.url === analysisUrls[index]) {
      return { ...result, url: values[index], ...(analysisUrls[index] !== values[index] ? { openUrl: analysisUrls[index] } : {}) };
    }
    return result;
  });
}

async function processAnalysis(env, item, result) {
  const source=intakeSource(item.intake_source);
  if (result?.status === "used" && result.url === item.value) {
    await markUsed(env, item.id, stripAnalysisImages(result));
    return { id:item.id, status:"used" };
  }
  const normalized = normalizeAnalysis(result);
  // The persisted copy never carries the per-item image data. The image
  // itself is preserved through normalized.imageDataUri on the pending /
  // product record, exactly as the staged intake path already handles it.
  const persisted = stripAnalysisImages(result);
  const analysisJson = JSON.stringify(persisted);
  if (!normalized.valid) {
    await env.DB.prepare("UPDATE items SET analysis_json=?,analyzed_at=? WHERE id=?")
      .bind(analysisJson, nowSql(), item.id).run();
    return markUnresolved(env, item, normalized.reason, result?.message || "");
  }

  const existing = await env.DB.prepare(`SELECT c.id card_id FROM product_master p
    JOIN cards c ON c.product_id=p.id WHERE p.match_key=? AND p.confirmed=1 AND c.expires_on=? AND c.intake_source=? LIMIT 1`)
    .bind(normalized.matchKey, normalized.expiresOn,source).first();
  if (existing) return assignCard(env, item.id, existing.card_id, persisted);

  let pending = await env.DB.prepare("SELECT id,image_data_uri FROM pending_confirmations WHERE match_key=? AND expires_on=? AND intake_source=?")
    .bind(normalized.matchKey, normalized.expiresOn,source).first();
  let createdPending = false;
  if (!pending) {
    const pendingId = id();
    const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO pending_confirmations
      (id,match_key,expires_on,source_type,raw_name,normalized_name,display_name,redeem_place,specification,
       required_conditions,image_data_uri,analysis_json,intake_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(pendingId, normalized.matchKey, normalized.expiresOn, "url", normalized.rawName, normalized.normalizedName,
        normalized.displayName, normalized.redeemPlace, normalized.specification, normalized.requiredConditions,
        normalized.imageDataUri, analysisJson,source).run();
    createdPending = Number(inserted.meta?.changes || 0) > 0;
    pending = await env.DB.prepare("SELECT id,image_data_uri FROM pending_confirmations WHERE match_key=? AND expires_on=? AND intake_source=?")
      .bind(normalized.matchKey, normalized.expiresOn,source).first();
    if (!pending) {
      const confirmedDuringAnalysis = await env.DB.prepare(`SELECT c.id card_id FROM product_master p
        JOIN cards c ON c.product_id=p.id WHERE p.match_key=? AND p.confirmed=1 AND c.expires_on=? AND c.intake_source=? LIMIT 1`)
        .bind(normalized.matchKey, normalized.expiresOn,source).first();
      if (confirmedDuringAnalysis) return assignCard(env, item.id, confirmedDuringAnalysis.card_id, persisted);
      return markUnresolved(env, item, "確認候補グループを作成できませんでした");
    }
  } else if (!pending.image_data_uri && normalized.imageDataUri) {
    await env.DB.prepare("UPDATE pending_confirmations SET image_data_uri=?,analysis_json=? WHERE id=?")
      .bind(normalized.imageDataUri, analysisJson, pending.id).run();
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE items SET status='pending_confirmation',pending_id=?,card_id=NULL,analysis_json=?,analyzed_at=? WHERE id=?")
      .bind(pending.id, analysisJson, nowSql(), item.id),
    env.DB.prepare("DELETE FROM unresolved_items WHERE item_id=?").bind(item.id)
  ]);
  await audit(env, item.id, "pending_confirmation", { pendingId: pending.id });
  return { id: item.id, status: "pending_confirmation", pendingId: pending.id,
    needsImage: createdPending && !pending.image_data_uri };
}

async function processUrlChunk(env, items) {
  if (!items.length) return [];
  let results;
  try { results = await analyzerRequest(env, items.map(item => item.value)); }
  catch (error) {
    return Promise.all(items.map(item => markUnresolved(env, item, "Coupon Analyzerで解析できませんでした", error.message)));
  }
  const byUrl = new Map(results.filter(result => result?.url).map(result => [result.url, result]));
  const byLabel = new Map(results.filter(result => result?.label).map(result => [String(result.label), result]));
  const output = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const labelled = byLabel.get(String(index + 1));
    const result = byUrl.get(item.value) || (labelled?.url === item.value ? labelled : null);
    output.push(result
      ? await processAnalysis(env, item, result)
      : await markUnresolved(env, item, "AnalyzerがURLを対応対象として認識しませんでした"));
  }
  return output;
}

async function processUrls(env, items) {
  const output = [];
  for (let start = 0; start < items.length; start += 10) {
    output.push(...await processUrlChunk(env, items.slice(start, start + 10)));
  }
  return output;
}

async function findExistingCanonicals(env, values) {
  const existing = new Set();
  for (let start = 0; start < values.length; start += 50) {
    const chunk = values.slice(start, start + 50);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await env.DB.prepare(`SELECT canonical_value FROM items WHERE canonical_value IN (${placeholders})`)
      .bind(...chunk).all();
    for (const row of rows.results || []) existing.add(row.canonical_value);
  }
  // Items deleted by the closed-campaign cleanup leave a canonical hash
  // tombstone; a resubmitted value is still a duplicate.
  for (const value of await tombstonedCanonicals(env, values.filter(value => !existing.has(value)))) {
    existing.add(value);
  }
  return existing;
}

async function jobSummary(env, jobId) {
  const job = await env.DB.prepare("SELECT * FROM analysis_jobs WHERE id=?").bind(jobId).first();
  if (!job) return null;
  const counts = await env.DB.prepare(`SELECT
    COUNT(*) accepted,
    COALESCE(SUM(CASE WHEN ji.state='queued' THEN 1 ELSE 0 END),0) queued,
    COALESCE(SUM(CASE WHEN ji.state='processing' THEN 1 ELSE 0 END),0) processing,
    COALESCE(SUM(CASE WHEN ji.state='staged' THEN 1 ELSE 0 END),0) staged,
    COALESCE(SUM(CASE WHEN ji.state IN ('staged','done') THEN 1 ELSE 0 END),0) processed,
    COALESCE(SUM(CASE WHEN ji.state='done' AND i.status='active' THEN 1 ELSE 0 END),0) active,
    COALESCE(SUM(CASE WHEN ji.state='done' AND i.status='pending_confirmation' THEN 1 ELSE 0 END),0) pending_confirmation,
    COALESCE(SUM(CASE WHEN ji.state='done' AND i.status='used' THEN 1 ELSE 0 END),0) used,
    COALESCE(SUM(CASE WHEN ji.state='done' AND i.status='unresolved' THEN 1 ELSE 0 END),0) unresolved
    FROM analysis_job_items ji JOIN items i ON i.id=ji.item_id WHERE ji.job_id=?`).bind(jobId).first();
  const accepted = Number(counts?.accepted || 0);
  const processed = Number(counts?.processed || 0);
  const pending = Number(counts?.pending_confirmation || 0);
  let status = job.status;
  if (job.status === "receiving") status = "receiving";
  else if (job.status === "finalizing") status = "finalizing";
  else if (job.status === "completed") status = pending ? "awaiting_confirmation" : "completed";
  else if (processed >= accepted && accepted > 0) status = "finalizing";
  else if (Number(counts?.processing || 0) > 0) status = "processing";
  else if (accepted > 0) status = "queued";
  const receipt=await env.DB.prepare("SELECT client_request_id FROM intake_receipts WHERE job_id=?").bind(jobId).first();
  return {
    id: job.id, clientRequestId: receipt?.client_request_id || job.client_request_id, status,
    inputTotal: Number(job.input_total || 0), inputDuplicates: Number(job.input_duplicates || 0),
    existing: Number(job.existing_count || 0), accepted,
    queued: Number(counts?.queued || 0), processing: Number(counts?.processing || 0),
    staged: Number(counts?.staged || 0), processed,
    active: Number(counts?.active || 0), pendingConfirmation: pending,
    used: Number(counts?.used || 0), unresolved: Number(counts?.unresolved || 0), lastError: job.last_error || "",
    createdAt: job.created_at, completedAt: job.completed_at
  };
}

async function finishJobIfComplete(env, jobId) {
  const remaining = await env.DB.prepare(`SELECT COUNT(*) count FROM analysis_job_items
    WHERE job_id=? AND state!='done'`).bind(jobId).first();
  const complete = Number(remaining?.count || 0) === 0;
  await env.DB.prepare(`UPDATE analysis_jobs SET status=?,completed_at=CASE WHEN ? THEN COALESCE(completed_at,?) ELSE NULL END,
    updated_at=? WHERE id=?`).bind(complete ? "completed" : "processing", complete ? 1 : 0, nowSql(), nowSql(), jobId).run();
  return complete;
}

function sliceInto(values, size) {
  const output = [];
  for (let start = 0; start < values.length; start += size) output.push(values.slice(start, start + size));
  return output;
}

function bindList(values) {
  return values.map(() => "?").join(",");
}

async function stageJobBatch(env, jobId, batchNo, scheduleFinalize = true) {
  const start = batchNo * ANALYSIS_BATCH_SIZE;
  const end = start + ANALYSIS_BATCH_SIZE;
  const rows = await env.DB.prepare(`SELECT ji.item_id,i.value,i.canonical_value,i.value_type
    FROM analysis_job_items ji JOIN items i ON i.id=ji.item_id
    JOIN analysis_jobs j ON j.id=ji.job_id
    WHERE ji.job_id=? AND ji.ordinal>=? AND ji.ordinal<? AND ji.state IN ('queued','processing')
      AND j.status IN ('queued','processing')
    ORDER BY ji.ordinal`).bind(jobId, start, end).all();
  const items = rows.results || [];

  const claimedAt = nowSql();
  if (items.length) await env.DB.batch([
    env.DB.prepare("UPDATE analysis_jobs SET status='processing',started_at=COALESCE(started_at,?),updated_at=?,last_error=NULL WHERE id=? AND status IN ('queued','processing')")
      .bind(claimedAt, claimedAt, jobId),
    ...items.map(item => env.DB.prepare(`UPDATE analysis_job_items SET state='processing',updated_at=? WHERE job_id=? AND item_id=?
      AND state IN ('queued','processing') AND EXISTS(SELECT 1 FROM analysis_jobs WHERE id=? AND status='processing')`)
      .bind(claimedAt, jobId, item.item_id, jobId))
  ]);

  const staged = [];
  const urls = items.filter(item => item.value_type === "url" && !isTikTokLongVideo(item.value));
  let results = [];
  let analyzerError = "";
  if (urls.length) {
    try { results = await analyzerRequest(env, urls.map(item => item.value), { includeProductImage: false }); }
    catch (error) { analyzerError = error instanceof Error ? error.message : String(error); }
  }
  const byUrl = new Map(results.filter(result => result?.url).map(result => [result.url, result]));
  const byLabel = new Map(results.filter(result => result?.label).map(result => [String(result.label), result]));
  let urlIndex = 0;
  for (const item of items) {
    if (isTikTokLongVideo(item.value)) {
      staged.push({item,result:{localTikTokVideo:true},error:""});
      continue;
    }
    if (["cokeon", "paypay", "quocardpay", "amazon"].includes(item.value_type)) {
      staged.push({ item, result: { localCodeType: item.value_type }, error: "" });
      continue;
    }
    if (item.value_type !== "url") {
      staged.push({ item, result: null, error: "未対応の入力形式" });
      continue;
    }
    const labelled = byLabel.get(String(urlIndex + 1));
    const result = byUrl.get(item.value) || (labelled?.url === item.value ? labelled : null);
    urlIndex += 1;
    // The analyzer may return image data even for a background, metadata-only request.
    const evidence = result && { ...result };
    if (evidence) {
      delete evidence.productImageDataUri;
      delete evidence.imageBase64;
    }
    staged.push({ item, result: evidence, error: analyzerError || (!result ? "AnalyzerがURLを対応対象として認識しませんでした" : "") });
  }

  for (const chunk of sliceInto(staged, 30)) {
    await env.DB.batch(chunk.flatMap(entry => [
      env.DB.prepare(`INSERT INTO analysis_staging
        (item_id,job_id,batch_no,result_json,error_reason,updated_at)
        SELECT ?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM analysis_job_items ji JOIN analysis_jobs j ON j.id=ji.job_id
          WHERE ji.job_id=? AND ji.item_id=? AND ji.state IN ('queued','processing') AND j.status='processing')
        ON CONFLICT(item_id) DO UPDATE SET job_id=excluded.job_id,batch_no=excluded.batch_no,
        result_json=excluded.result_json,error_reason=excluded.error_reason,updated_at=excluded.updated_at`)
        .bind(entry.item.item_id, jobId, batchNo, entry.result ? JSON.stringify(entry.result) : null,
          entry.error || null, nowSql(), jobId, entry.item.item_id),
      env.DB.prepare(`UPDATE analysis_job_items SET state='staged',updated_at=? WHERE job_id=? AND item_id=?
        AND state IN ('queued','processing') AND EXISTS(SELECT 1 FROM analysis_jobs WHERE id=? AND status='processing')`)
        .bind(nowSql(), jobId, entry.item.item_id, jobId)
    ]));
  }

  const counts = await env.DB.prepare(`SELECT COUNT(*) total,
    COALESCE(SUM(CASE WHEN state IN ('staged','done') THEN 1 ELSE 0 END),0) ready
    FROM analysis_job_items WHERE job_id=? AND EXISTS(
      SELECT 1 FROM analysis_jobs WHERE id=? AND status IN ('queued','processing'))`).bind(jobId,jobId).first();
  const ready = Number(counts?.total || 0) > 0 && Number(counts.ready) === Number(counts.total);
  if (ready && scheduleFinalize) {
    if (env.ANALYSIS_QUEUE?.send) await env.ANALYSIS_QUEUE.send({ type: "finalize", jobId });
    else await finalizeJob(env, jobId);
  }
  return ready;
}

// Keep each item's evidence in D1. A bound JSON object containing the whole
// group can exceed D1's per-value limit, including in previously staged jobs.
const stagedEvidence = `CASE WHEN json_valid(s.result_json)
  THEN json_remove(s.result_json, '$.productImageDataUri', '$.imageBase64') ELSE '{}' END`;
const itemEvidence = `COALESCE((SELECT ${stagedEvidence} FROM analysis_staging s
  WHERE s.job_id=? AND s.item_id=items.id), '{}')`;

async function updateItemsAsGroup(env, jobId, entries, model, write) {
  if (!entries.length) return;
  for (const chunk of sliceInto(entries.filter(entry => entry.state !== 'done'), 80)) {
    const ids = chunk.map(entry => entry.item_id);
    const statements = [];
    if (model.status === "active") {
      statements.push(env.DB.prepare(`UPDATE items SET status='active',card_id=?,pending_id=NULL,
        analysis_json=${itemEvidence},analyzed_at=?,classified_at=? WHERE id IN (${bindList(ids)})`)
        .bind(model.cardId, jobId, nowSql(), nowSql(), ...ids));
    } else {
      statements.push(env.DB.prepare(`UPDATE items SET status='pending_confirmation',card_id=NULL,pending_id=?,
        analysis_json=${itemEvidence},analyzed_at=? WHERE id IN (${bindList(ids)})`)
        .bind(model.pendingId, jobId, nowSql(), ...ids));
    }
    statements.push(env.DB.prepare(`DELETE FROM unresolved_items WHERE item_id IN (${bindList(ids)})`).bind(...ids));
    statements.push(env.DB.prepare("INSERT INTO audit_log (id,item_id,action,detail) VALUES (?,NULL,?,?)")
      .bind(id(), model.status === "active" ? "classified_group" : "pending_confirmation_group",
        JSON.stringify({ cardId: model.cardId || null, pendingId: model.pendingId || null, count: ids.length })));
    await write(statements, ids);
  }
}

async function updateItemsAsUnresolved(env, jobId, entries, write) {
  const buckets = new Map();
  for (const entry of entries) {
    const key = `${entry.reason}\u001f${patternKey(entry.value)}`;
    if (!buckets.has(key)) buckets.set(key, { reason: entry.reason, pattern: patternKey(entry.value), entries: [] });
    buckets.get(key).entries.push(entry);
  }
  for (const bucket of buckets.values()) {
    for (const chunk of sliceInto(bucket.entries.filter(entry => entry.state !== 'done'), 80)) {
      const ids = chunk.map(entry => entry.item_id);
      await write([
        env.DB.prepare(`UPDATE items SET status='unresolved',card_id=NULL,pending_id=NULL,
          analysis_json=${itemEvidence},analyzed_at=? WHERE id IN (${bindList(ids)})`).bind(jobId, nowSql(), ...ids),
        env.DB.prepare(`INSERT INTO unresolved_items (item_id,reason,pattern_key,last_error,updated_at)
          SELECT id,?,?,NULL,? FROM items WHERE id IN (${bindList(ids)})
          ON CONFLICT(item_id) DO UPDATE SET reason=excluded.reason,pattern_key=excluded.pattern_key,
          last_error=excluded.last_error,updated_at=excluded.updated_at`)
          .bind(bucket.reason, bucket.pattern, nowSql(), ...ids),
        env.DB.prepare("INSERT INTO audit_log (id,item_id,action,detail) VALUES (?,NULL,?,?)")
          .bind(id(), "unresolved_group", JSON.stringify({ reason: bucket.reason, pattern: bucket.pattern, count: ids.length }))
      ], ids);
    }
  }
}

async function loadPendingImage(env, jobId, pending, normalized, entry, write) {
  if (pending.image_data_uri) return;
  try {
    const staged = await env.DB.prepare(`SELECT CASE WHEN json_valid(result_json)
      THEN json_extract(result_json, '$.productImageDataUri') END AS image FROM analysis_staging
      WHERE job_id=? AND item_id=?`).bind(jobId, entry.item_id).first();
    let imageModel = staged?.image
      ? normalizeAnalysis({ ...entry.result, productImageDataUri: staged.image }) : null;
    if (!imageModel?.imageDataUri) {
      const [result] = await analyzerRequest(env, [entry.value], { includeProductImage: true, renderImage: true });
      imageModel = result ? normalizeAnalysis(result) : null;
    }
    if (imageModel?.valid && imageModel.matchKey === normalized.matchKey
      && imageModel.expiresOn === normalized.expiresOn && imageModel.imageDataUri) {
      await write([env.DB.prepare("UPDATE pending_confirmations SET image_data_uri=? WHERE id=? AND image_data_uri IS NULL")
        .bind(imageModel.imageDataUri, pending.id)]);
    }
  } catch (error) { console.warn("pending image", error); }
}

async function finalizeJob(env, jobId) {
  const claim = await claimFinalization(env.DB, jobId);
  if (!claim) return false;
  const {write} = claim;

  try {
    const rows = await env.DB.prepare(`SELECT s.item_id,${stagedEvidence} AS result_json,s.error_reason,i.value,i.value_type,i.intake_source,ji.state
      FROM analysis_staging s JOIN items i ON i.id=s.item_id
      JOIN analysis_job_items ji ON ji.job_id=s.job_id AND ji.item_id=s.item_id
      WHERE s.job_id=? ORDER BY s.batch_no,s.item_id`).bind(jobId).all();
    const grouped = new Map();
    const unresolved = [];
    const codeGroups = new Map();
    for (const row of rows.results || []) {
      let result = null;
      try { result = row.result_json ? JSON.parse(row.result_json) : null; } catch {}
      if (isTikTokLongVideo(row.value)) {
        if (row.state !== 'done') await classifyTikTokVideos(env,[row], statements => write(statements,[row.item_id]));
        continue;
      }
      if (result?.status === "used" && result.url === row.value) {
        if (row.state !== 'done') await markUsed(env, row.item_id, result, statements => write(statements,[row.item_id]));
        continue;
      }
      if (result?.localCodeType) {
        const codeGroupKey=result.localCodeType+'|'+intakeSource(row.intake_source);
        if (!codeGroups.has(codeGroupKey)) codeGroups.set(codeGroupKey, []);
        codeGroups.get(codeGroupKey).push({ ...row, result });
        continue;
      }
      if (row.error_reason) {
        unresolved.push({ ...row, result, reason: row.error_reason });
        continue;
      }
      const normalized = normalizeAnalysis(result);
      if (!normalized.valid) {
        unresolved.push({ ...row, result, reason: normalized.reason });
        continue;
      }
      const groupKey = `${normalized.matchKey}\u001e${normalized.expiresOn}\u001e${intakeSource(row.intake_source)}`;
      if (!grouped.has(groupKey)) grouped.set(groupKey, { normalized, entries: [] });
      grouped.get(groupKey).entries.push({ ...row, result });
    }

    for (const [type, entries] of codeGroups) {
      if (entries.every(entry => entry.state === 'done')) continue;
      const cardId = await ensureCodeCard(env, type.split('|')[0],intakeSource(entries[0].intake_source),write);
      await updateItemsAsGroup(env, jobId, entries, { status: "active", cardId },write);
    }
    if (unresolved.length) await updateItemsAsUnresolved(env, jobId, unresolved,write);

    for (const group of grouped.values()) {
      const { normalized, entries } = group;
      if (entries.every(entry => entry.state === 'done')) continue;
      const source=intakeSource(entries[0].intake_source);
      let card = await env.DB.prepare(`SELECT c.id FROM product_master p JOIN cards c ON c.product_id=p.id
        WHERE p.match_key=? AND p.confirmed=1 AND c.expires_on=? AND c.intake_source=? LIMIT 1`)
        .bind(normalized.matchKey, normalized.expiresOn,source).first();
      if (card) {
        await updateItemsAsGroup(env, jobId, entries, { status: "active", cardId: card.id },write);
        continue;
      }

      let pending = await env.DB.prepare("SELECT id,image_data_uri FROM pending_confirmations WHERE match_key=? AND expires_on=? AND intake_source=?")
        .bind(normalized.matchKey, normalized.expiresOn,source).first();
      if (!pending) {
        const pendingId = id();
        await write([env.DB.prepare(`INSERT OR IGNORE INTO pending_confirmations
          (id,match_key,expires_on,source_type,raw_name,normalized_name,display_name,redeem_place,specification,
           required_conditions,image_data_uri,analysis_json,intake_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(pendingId, normalized.matchKey, normalized.expiresOn, "url", normalized.rawName,
            normalized.normalizedName, normalized.displayName, normalized.redeemPlace, normalized.specification,
            normalized.requiredConditions, normalized.imageDataUri, JSON.stringify(entries[0].result),source)]);
        pending = await env.DB.prepare("SELECT id,image_data_uri FROM pending_confirmations WHERE match_key=? AND expires_on=? AND intake_source=?")
          .bind(normalized.matchKey, normalized.expiresOn,source).first();
      }
      card = await env.DB.prepare(`SELECT c.id FROM product_master p JOIN cards c ON c.product_id=p.id
        WHERE p.match_key=? AND p.confirmed=1 AND c.expires_on=? AND c.intake_source=? LIMIT 1`)
        .bind(normalized.matchKey, normalized.expiresOn,source).first();
      if (card) {
        await updateItemsAsGroup(env, jobId, entries, { status: "active", cardId: card.id },write);
        continue;
      }
      if (!pending) {
        await updateItemsAsUnresolved(env, jobId, entries.map(entry => ({
          ...entry, reason: "確認候補グループを作成できませんでした"
        })),write);
        continue;
      }
      await loadPendingImage(env, jobId, pending, normalized, entries[0],write);
      await updateItemsAsGroup(env, jobId, entries, { status: "pending_confirmation", pendingId: pending.id },write);
    }

    await write([
      env.DB.prepare("DELETE FROM analysis_staging WHERE job_id=?").bind(jobId),
      env.DB.prepare(`UPDATE analysis_jobs SET status='completed',completed_at=COALESCE(completed_at,?),updated_at=?,
        last_error=NULL,finalize_owner=NULL,finalize_until=NULL WHERE id=?`)
        .bind(nowSql(), nowSql(), jobId)
    ]);
    return true;
  } catch (error) {
    await claim.release(error);
    throw error;
  }
}

async function processJobFully(env, jobId, acceptedCount) {
  const batchCount = Math.ceil(acceptedCount / ANALYSIS_BATCH_SIZE);
  await Promise.all(Array.from({ length: batchCount }, (_, batchNo) => stageJobBatch(env, jobId, batchNo, false)));
  await finalizeJob(env, jobId);
}

async function receive(request, env, identity = {ownerKey:'admin'}, ctx) {
  try {
    const input=await readIntake(request,Boolean(identity.deviceId));
    input.intakeSource=intakeSource(identity.intakeSource);
    if(input.intakeSource==='chiritumo'&&input.values.some(value=>!/^https?:\/\//i.test(value)))return json({ok:false,stored:false,error:'クーポンURLを入力してください'},400);
    // A replay of a normal receipt must stay normal after the administrator changes mode.
    const normalReceipt=await env.DB.prepare("SELECT job_id FROM intake_receipts WHERE owner_key=? AND client_request_id=?")
      .bind(identity.ownerKey,input.clientRequestId).first();
    if (!normalReceipt && input.intakeSource!=='chiritumo') {
      const held=await maybeReceiveProvisional(env,input,identity.ownerKey);
      if (held) return json({...held,clientRequestId:input.clientRequestId},202);
    }
    const {receipt,resumed}=await beginIntake(env,input,identity.ownerKey);
    const stored=await materializeIntake(env,receipt);
    // Saving the receipt, all items and the exact duplicate counts is the ACK
    // boundary. A slow analysis queue must not hold a sending device open.
    // dispatched stays 0 until queue registration succeeds, so the existing
    // scheduled recovery also covers a failed/expired waitUntil task.
    const dispatch = dispatchIntake(env,stored,processJobFully).catch(() => {
      console.error('Saved intake awaiting dispatch',stored.job_id);
    });
    if (env.ANALYSIS_QUEUE?.send && typeof ctx?.waitUntil === 'function') ctx.waitUntil(dispatch);
    else await dispatch; // Preserve the queue-less runtime's inline fallback.
    const summary=await jobSummary(env,stored.job_id);
    return json({ok:true,stored:true,clientRequestId:input.clientRequestId,resumed,
      received:summary.accepted,duplicate:summary.inputDuplicates+summary.existing,
      inputDuplicate:summary.inputDuplicates,existing:summary.existing,
      counts:{active:summary.active,pending_confirmation:summary.pendingConfirmation,unresolved:summary.unresolved,used:summary.used},
      job:summary},resumed?200:202);
  } catch(error) {
    if(error instanceof IntakeError) return json({ok:false,stored:false,code:error.code,error:error.message},error.status);
    console.error('Intake incomplete');
    return json({ok:false,stored:false,code:'INTAKE_INCOMPLETE',error:'受付を完了できませんでした。同じ受付IDで再送してください'},503);
  }
}

async function retryUnresolved(env,source='arunomatic',onlyCokeOn=false) {
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.canonical_value,i.value_type,i.intake_source,u.retry_count
    FROM unresolved_items u JOIN items i ON i.id=u.item_id WHERE i.intake_source=? ${onlyCokeOn ? `AND i.status='unresolved' AND i.card_id IS NULL AND i.pending_id IS NULL AND (i.value_type='cokeon' OR instr(lower(i.value),'https://c.cocacola.co.jp/spn/app/cp/linegift.html?')=1 OR instr(lower(i.value),'https://c.cocacola.co.jp/spn/app/cp/couponcode.html?')=1)` : ''} ORDER BY u.updated_at ASC LIMIT 100`).bind(source).all();
  const items = (rows.results || []).filter(item=>!onlyCokeOn || classifyValue(item.value,env.COKEON_REDEEM_BASE_URL)?.type==='cokeon');
  const urlItems = []; const output = [];
  for (const item of items) {
    await env.DB.prepare("UPDATE unresolved_items SET retry_count=retry_count+1,updated_at=? WHERE item_id=?")
      .bind(nowSql(), item.id).run();
    const classified = classifyValue(item.value, env.COKEON_REDEEM_BASE_URL);
    if (isTikTokLongVideo(item.value)) {
      await classifyTikTokVideos(env,[item]);
      output.push({id:item.id,status:"active"});
    } else if (classified && ["cokeon", "paypay", "quocardpay", "amazon"].includes(classified.type)) {
      const cardId = await ensureCodeCard(env, classified.type,intakeSource(item.intake_source));
      output.push(await assignCard(env, item.id, cardId));
    } else if (classified?.type === "url") urlItems.push(item);
    else output.push(await markUnresolved(env, item, classified?.reason || "未対応の入力形式"));
  }
  output.push(...await processUrls(env, urlItems));
  return json({ ok: true, retried: items.length, resolved: output.filter(item => item.status !== "unresolved").length, items: output });
}

// Re-judge items that were published from a provisional bucket without ever
// being analyzed. Each item goes through the same classification as a normal
// retry: code types move to their code card, URLs are analyzed and land on a
// confirmed product card, in first-time confirmation, in unresolved, or in
// used. Only unassigned items still carrying the provisional marker on this
// card are eligible, so confirmed cards and campaign assignments are never
// reinterpreted. At most 100 items are processed per call.
async function reanalyzeCardItems(env, cardId) {
  const card = await env.DB.prepare("SELECT id FROM cards WHERE id=?").bind(cardId).first();
  if (!card) return { ok: false, error: "カードが見つかりません" };
  const eligible = `FROM items i WHERE i.card_id=? AND i.status='active'
    AND json_valid(i.analysis_json) AND json_extract(i.analysis_json,'$.provisional')=1
    AND NOT EXISTS (SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)`;
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS count ${eligible}`).bind(cardId).first();
  const total = Number(totalRow?.count || 0);
  if (!total) return { ok: true, cardId, processed: 0, remaining: 0, outcomes: {} };
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.canonical_value,i.value_type,i.intake_source ${eligible}
    ORDER BY i.received_at,i.id LIMIT 100`).bind(cardId).all();
  const items = rows.results || [];
  const urlItems = []; const output = [];
  for (const item of items) {
    const classified = classifyValue(item.value, env.COKEON_REDEEM_BASE_URL);
    if (isTikTokLongVideo(item.value)) {
      await classifyTikTokVideos(env, [item]);
      output.push({ id: item.id, status: "active" });
    } else if (classified && ["cokeon", "paypay", "quocardpay", "amazon"].includes(classified.type)) {
      const targetCardId = await ensureCodeCard(env, classified.type, intakeSource(item.intake_source));
      output.push(await assignCard(env, item.id, targetCardId));
      // assignCard keeps the previous analysis for code types; drop the
      // provisional marker so the item is not offered for re-judgement again
      // on its new card.
      await env.DB.prepare(`UPDATE items SET analysis_json=json_remove(analysis_json,'$.provisional')
        WHERE id=? AND json_valid(analysis_json)`).bind(item.id).run();
    } else if (classified?.type === "url") urlItems.push(item);
    else output.push(await markUnresolved(env, item, classified?.reason || "未対応の入力形式"));
  }
  output.push(...await processUrls(env, urlItems));
  const outcomes = {};
  for (const row of output) outcomes[row.status] = (outcomes[row.status] || 0) + 1;
  await audit(env, null, "card_reanalyzed", { cardId, processed: items.length, outcomes });
  return { ok: true, cardId, processed: items.length, remaining: total - items.length, outcomes };
}

async function confirmPending(request, env, pendingId) {
  const body = await request.json().catch(() => ({}));
  const pending = await env.DB.prepare("SELECT * FROM pending_confirmations WHERE id=?").bind(pendingId).first();
  if (!pending) return json({ ok: false, error: "確認待ちデータが見つかりません" }, 404);
  const itemRows = await env.DB.prepare("SELECT id,value FROM items WHERE pending_id=? AND status='pending_confirmation'").bind(pendingId).all();
  const items = itemRows.results || [];
  if (body.action === "cancel") {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO unresolved_items (item_id,reason,pattern_key,updated_at)
        SELECT id,'初回確認でキャンセルされました','confirmation-cancelled',? FROM items
        WHERE pending_id=? AND status='pending_confirmation'
        ON CONFLICT(item_id) DO UPDATE SET reason=excluded.reason,pattern_key=excluded.pattern_key,updated_at=excluded.updated_at`)
        .bind(nowSql(), pendingId),
      env.DB.prepare("UPDATE items SET status='unresolved',pending_id=NULL WHERE pending_id=? AND status='pending_confirmation'")
        .bind(pendingId),
      env.DB.prepare("DELETE FROM pending_confirmations WHERE id=?").bind(pendingId)
    ]);
    await audit(env, null, "confirmation_group_cancelled", { pendingId, count: items.length });
    return json({ ok: true, action: "cancel", movedToUnresolved: items.length });
  }
  if (!["ok", "edit"].includes(body.action)) return json({ ok: false, error: "actionは ok / edit / cancel のいずれかです" }, 400);

  const rawName = String(body.raw_name ?? pending.raw_name).normalize("NFKC").replace(/\s+/g, " ").trim();
  const normalizedName = normalizeName(body.normalized_name ?? rawName);
  const displayName = String(body.display_name ?? pending.display_name).normalize("NFKC").trim().slice(0, 64);
  const redeemPlace = normalizeRedeemPlace(body.redeem_place ?? pending.redeem_place);
  const specification = normalizeSpecification(body.specification ?? pending.specification);
  const expiresOn = String(body.expires_on ?? pending.expires_on).trim();
  let conditions;
  try { conditions = typeof body.required_conditions === "string" ? JSON.parse(body.required_conditions) : (body.required_conditions ?? JSON.parse(pending.required_conditions)); }
  catch { return json({ ok: false, error: "必要条件のJSONが正しくありません" }, 400); }
  const requiredConditions = stableJson(conditions);
  if (isGenericName(rawName)) return json({ ok: false, error: "汎用名は確定できません。正式商品名へ修正してください" }, 400);
  let pendingConditions;
  try { pendingConditions = JSON.parse(pending.required_conditions); } catch { pendingConditions = null; }
  const expiryOptional = expiryOptionalConditions(pendingConditions) && expiryOptionalConditions(conditions);
  const validExpiry = /^20\d{2}-\d{2}-\d{2}$/.test(expiresOn) || (expiryOptional && expiresOn === "");
  if (!normalizedName || !displayName || !redeemPlace || !validExpiry) {
    return json({ ok: false, error: "商品名・表示名・利用先・使用期限を確認してください" }, 400);
  }
  const matchKey = [normalizedName, specification, redeemPlace, requiredConditions].join("\u001f");
  let product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  if (!product) {
    const productId = id();
    await env.DB.prepare(`INSERT OR IGNORE INTO product_master
      (id,source_type,raw_name,normalized_name,display_name,redeem_place,specification,required_conditions,match_key,image_data_uri,confirmed)
      VALUES (?,?,?,?,?,?,?,?,?,?,1)`).bind(productId, pending.source_type, rawName, normalizedName, displayName, redeemPlace,
        specification, requiredConditions, matchKey, pending.image_data_uri).run();
    product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  } else {
    await env.DB.prepare("UPDATE product_master SET display_name=?,updated_at=? WHERE id=?")
      .bind(displayName, nowSql(), product.id).run();
  }
  let card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on=? AND intake_source=?").bind(product.id, expiresOn,intakeSource(pending.intake_source)).first();
  if (!card) {
    const cardId = id();
    await env.DB.prepare("INSERT OR IGNORE INTO cards (id,product_id,expires_on,locked,intake_source) VALUES (?,?,?,1,?)")
      .bind(cardId, product.id, expiresOn,intakeSource(pending.intake_source)).run();
    card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on=? AND intake_source=?").bind(product.id, expiresOn,intakeSource(pending.intake_source)).first();
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM unresolved_items WHERE item_id IN
      (SELECT id FROM items WHERE pending_id=? AND status='pending_confirmation')`).bind(pendingId),
    env.DB.prepare(`UPDATE items SET status='active',card_id=?,pending_id=NULL,classified_at=?
      WHERE pending_id=? AND status='pending_confirmation'`).bind(card.id, nowSql(), pendingId),
    env.DB.prepare("DELETE FROM pending_confirmations WHERE id=?").bind(pendingId)
  ]);
  await audit(env, null, "confirmation_group_approved", { pendingId, cardId: card.id,
    edited: body.action === "edit", count: items.length });
  return json({ ok: true, action: body.action, productId: product.id, cardId: card.id, classified: items.length });
}

async function listCards(env,source='arunomatic') {
  const rows = await env.DB.prepare(`SELECT c.id,c.expires_on,p.display_name,p.raw_name,p.redeem_place,p.specification,p.required_conditions,
    c.intake_source,COUNT(i.id) count FROM cards c JOIN product_master p ON p.id=c.product_id
    LEFT JOIN items i ON i.card_id=c.id AND i.status='active'
    WHERE c.intake_source=? GROUP BY c.id HAVING COUNT(i.id)>0
    ORDER BY CASE WHEN c.expires_on='' THEN 1 ELSE 0 END,c.expires_on ASC,c.created_at DESC`).bind(source).all();
  const cards = await enrichCards(env, rows.results || []);
  if (cards.length) {
    // Items published from a provisional bucket were never analyzed; they
    // keep a provisional marker in their analysis until they are re-judged.
    // Kept out of enrichCards, whose query shape is frozen by its tests.
    // The count must be driven by provisional_entries, the small ledger of
    // provisional-received items: scanning items (even scoped to the listed
    // cards) reads every active row and overloaded D1 under the app's
    // polling on 2026-11-27. Entries survive both whole and partial
    // publishes, so no bucket bookkeeping is needed here.
    const provisionalCounts = new Map();
    const cardIds = cards.map(card => card.id);
    for (let start = 0; start < cardIds.length; start += 90) {
      const chunk = cardIds.slice(start, start + 90);
      const provisionalRows = await env.DB.prepare(`SELECT i.card_id,COUNT(*) count FROM items i
        WHERE i.id IN (SELECT item_id FROM provisional_entries)
          AND i.card_id IN (${chunk.map(() => "?").join(",")}) AND i.status='active'
          AND json_valid(i.analysis_json) AND json_extract(i.analysis_json,'$.provisional')=1
          AND NOT EXISTS(SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)
        GROUP BY i.card_id`).bind(...chunk).all();
      for (const row of provisionalRows.results || []) provisionalCounts.set(row.card_id, Number(row.count || 0));
    }
    for (const card of cards) card.provisional_count = provisionalCounts.get(card.id) || 0;
  }
  return json({ ok: true, cards });
}

async function listPending(env,source='arunomatic') {
  const rows = await env.DB.prepare(`SELECT p.*,COUNT(i.id) item_count, json_group_array(
      CASE WHEN json_valid(i.analysis_json) THEN json_object(
        'status',json_extract(i.analysis_json,'$.status'),
        'site',json_extract(i.analysis_json,'$.site'),
        'kind',json_extract(i.analysis_json,'$.kind'),
        'balance',CASE WHEN json_type(i.analysis_json,'$.balance') IN ('integer','real','text')
          THEN json_extract(i.analysis_json,'$.balance') ELSE NULL END,
        'balanceUnit',json_extract(i.analysis_json,'$.balanceUnit')) ELSE NULL END
    ) item_analyses FROM pending_confirmations p
    LEFT JOIN items i ON i.pending_id=p.id AND i.status='pending_confirmation'
    WHERE p.intake_source=? GROUP BY p.id HAVING COUNT(i.id)>0 ORDER BY p.created_at ASC LIMIT 100`).bind(source).all();
  const items = (rows.results || []).map(({ item_analyses, ...item }) => {
    let conditions;
    try { conditions = JSON.parse(item.required_conditions); } catch { conditions = {}; }
    if (conditions.site === "giftee_box" && conditions.kind === "box") {
      item.analysis_amount_summary = summarizeAnalysisAmounts(JSON.parse(item_analyses).map(value => JSON.stringify(value)));
    }
    return item;
  });
  return json({ ok: true, items });
}

async function reanalyzePending(env, pendingId) {
  const pending = await env.DB.prepare("SELECT * FROM pending_confirmations WHERE id=?").bind(pendingId).first();
  if (!pending) return json({ ok: false, error: "確認待ちデータが見つかりません" }, 404);
  const item = await env.DB.prepare(`SELECT id,value FROM items
    WHERE pending_id=? AND status='pending_confirmation' ORDER BY received_at,id LIMIT 1`).bind(pendingId).first();
  if (!item) return json({ ok: false, error: "再解析できる確認待ちURLがありません" }, 404);

  let results;
  try { results = await analyzerRequest(env, [item.value], { renderImage: true, includeProductImage: true }); }
  catch (error) { return json({ ok: false, error: `画像の再取得に失敗しました: ${error.message}` }, 502); }
  const result = results.find(candidate => candidate?.url === item.value || String(candidate?.label) === "1");
  if (!result) return json({ ok: false, error: "AnalyzerがURLを対応対象として認識しませんでした" }, 422);
  const normalized = normalizeAnalysis(result);
  if (!normalized.valid) return json({ ok: false, error: normalized.reason }, 422);
  if (!normalized.imageDataUri) return json({ ok: false, error: "商品画像を取得できませんでした" }, 422);

  const sameProduct = pending.match_key === normalized.matchKey && pending.expires_on === normalized.expiresOn;
  if (!sameProduct) return json({ ok: false, error: "再解析結果の商品条件が元の確認待ちデータと一致しません" }, 409);

  await env.DB.prepare("UPDATE pending_confirmations SET image_data_uri=? WHERE id=?")
    .bind(normalized.imageDataUri, pendingId).run();
  await audit(env, item.id, "pending_reanalyzed", { pendingId, imageUpdated: true });
  return json({ ok: true, pendingId, imageUpdated: true });
}

async function listUnresolved(env,source='arunomatic') {
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.received_at,u.reason,u.pattern_key,u.retry_count,u.last_error
    FROM unresolved_items u JOIN items i ON i.id=u.item_id WHERE i.intake_source=? ORDER BY i.received_at ASC LIMIT 500`).bind(source).all();
  return json({ ok: true, items: (rows.results || []).map(item => ({ ...item, openUrl: lawsonLoginUrl(item.value) || item.value, groupKey: lawsonCampaignKey(item.value) })) });
}

async function unresolvedItem(env, itemId) {
  return env.DB.prepare(`SELECT i.id,i.value,i.value_type,i.status,i.intake_source,u.reason
    FROM items i JOIN unresolved_items u ON u.item_id=i.id
    WHERE i.id=? AND i.status='unresolved'`).bind(itemId).first();
}

async function analyzeUnresolvedImage(request, env, itemId) {
  const item = await unresolvedItem(env, itemId);
  if (!item) return json({ ok: false, error: "未判定データが見つかりません" }, 404);
  const body = await request.json().catch(() => ({}));
  let proposal;
  try { proposal = await analyzeCouponImage(env, body.image); }
  catch (error) { return json({ ok: false, error: error instanceof Error ? error.message : "画像を読み取れませんでした" }, 422); }
  await audit(env, item.id, "unresolved_image_analyzed", {
    productNameFound: Boolean(proposal.productName),
    expiryFound: Boolean(proposal.expiresOn),
    redeemPlaceFound: Boolean(proposal.redeemPlace)
  });
  return json({ ok: true, itemId: item.id, proposal });
}

function imageConfirmationValues(body) {
  const rawName = String(body.product_name || "").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 160);
  const normalizedName = normalizeName(rawName);
  const displayName = String(body.display_name || rawName).normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 64);
  const redeemPlace = normalizeRedeemPlace(body.redeem_place);
  const specification = normalizeSpecification(body.specification);
  const expiresOn = String(body.expires_on || "").trim();
  if (isGenericName(rawName)) return { error: "正式な商品名を入力してください" };
  // Image confirmation is the user reading the ticket by eye: an expiry that
  // is not visible stays empty instead of forcing an invented date.
  if (!normalizedName || !displayName || !redeemPlace
      || (expiresOn !== "" && !/^20\d{2}-\d{2}-\d{2}$/.test(expiresOn))) {
    return { error: "商品名・表示名・利用先・使用期限（空欄可）を確認してください" };
  }
  return { values: { rawName, displayName, redeemPlace, specification, expiresOn } };
}

async function applyImageConfirmation(env, item, values) {
  const { rawName, displayName, redeemPlace, specification, expiresOn } = values;
  const requiredConditions = stableJson({});
  const matchKey = [normalizeName(rawName), specification, redeemPlace, requiredConditions].join("\u001f");
  let product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  if (!product) {
    const productId = id();
    await env.DB.prepare(`INSERT OR IGNORE INTO product_master
      (id,source_type,raw_name,normalized_name,display_name,redeem_place,specification,required_conditions,match_key,confirmed)
      VALUES (?,?,?,?,?,?,?,?,?,1)`).bind(productId, "image", rawName, normalizeName(rawName), displayName, redeemPlace,
        specification, requiredConditions, matchKey).run();
    product = await env.DB.prepare("SELECT id FROM product_master WHERE match_key=? AND confirmed=1").bind(matchKey).first();
  } else {
    await env.DB.prepare("UPDATE product_master SET display_name=?,updated_at=? WHERE id=?")
      .bind(displayName, nowSql(), product.id).run();
  }
  let card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on=? AND intake_source=?").bind(product.id, expiresOn,intakeSource(item.intake_source)).first();
  if (!card) {
    const cardId = id();
    await env.DB.prepare("INSERT OR IGNORE INTO cards (id,product_id,expires_on,locked,intake_source) VALUES (?,?,?,1,?)")
      .bind(cardId, product.id, expiresOn,intakeSource(item.intake_source)).run();
    card = await env.DB.prepare("SELECT id FROM cards WHERE product_id=? AND expires_on=? AND intake_source=?").bind(product.id, expiresOn,intakeSource(item.intake_source)).first();
  }
  const analysis = {
    status: "ok", site: "image", kind: "coupon", product: rawName, redeemPlace,
    specification, expiresOn, confirmedFromImage: true, url: item.value
  };
  await env.DB.batch([
    env.DB.prepare(`UPDATE items SET status='active',card_id=?,pending_id=NULL,analysis_json=?,analyzed_at=?,classified_at=?
      WHERE id=? AND status='unresolved'`).bind(card.id, JSON.stringify(analysis), nowSql(), nowSql(), item.id),
    env.DB.prepare("DELETE FROM unresolved_items WHERE item_id=?").bind(item.id)
  ]);
  await audit(env, item.id, "unresolved_image_confirmed", { productId: product.id, cardId: card.id });
  return { productId: product.id, cardId: card.id };
}

async function confirmUnresolvedImage(request, env, itemId) {
  const item = await unresolvedItem(env, itemId);
  if (!item) return json({ ok: false, error: "未判定データが見つかりません" }, 404);
  const body = await request.json().catch(() => ({}));
  const parsed = imageConfirmationValues(body);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const { productId, cardId } = await applyImageConfirmation(env, item, parsed.values);
  return json({ ok: true, itemId: item.id, productId, cardId, classified: 1 });
}

async function confirmUnresolvedImageBatch(request, env) {
  const body = await request.json().catch(() => ({}));
  const parsed = imageConfirmationValues(body);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(value => String(value)).filter(Boolean))].slice(0, 200);
  if (!ids.length) return json({ ok: false, error: "対象が選択されていません" }, 400);
  let applied = 0, skipped = 0, productId = null, cardId = null;
  for (const itemId of ids) {
    const item = await unresolvedItem(env, itemId);
    if (!item) { skipped++; continue; }
    const result = await applyImageConfirmation(env, item, parsed.values);
    productId = result.productId; cardId = result.cardId; applied++;
  }
  return json({ ok: true, applied, skipped, productId, cardId, classified: applied });
}

async function deleteUnresolved(env, itemId) {
  const item = await env.DB.prepare(`SELECT i.id FROM items i
    JOIN unresolved_items u ON u.item_id=i.id WHERE i.id=?`).bind(itemId).first();
  if (!item) return json({ ok: false, error: "未判定データが見つかりません" }, 404);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM unresolved_items WHERE item_id=?").bind(itemId),
    env.DB.prepare("DELETE FROM items WHERE id=?").bind(itemId)
  ]);
  await audit(env, itemId, "unresolved_deleted");
  return json({ ok: true, deleted: 1 });
}

async function latestJob(env) {
  const row = await env.DB.prepare("SELECT id FROM analysis_jobs ORDER BY created_at DESC LIMIT 1").first();
  return json({ ok: true, job: row ? await jobSummary(env, row.id) : null });
}

async function resetTrialData(request, env) {
  if ((env.OPERATION_MODE || "trial") === "production") {
    return json({ ok: false, error: "正式運用中は画面からURLデータを削除できません" }, 403);
  }
  const body = await request.json().catch(() => ({}));
  if (body.confirmation !== "完全削除") {
    return json({ ok: false, error: "確認欄に「完全削除」と入力してください" }, 400);
  }
  const assigned = await env.DB.prepare("SELECT COUNT(*) count FROM item_campaign_assignments").first();
  if (Number(assigned?.count || 0) > 0) {
    return json({ ok: false, error: "中央台帳へ仕分け済みのURLがあるため削除できません。訂正フローで処理してください" }, 409);
  }
  const row = await env.DB.prepare("SELECT COUNT(*) count FROM items").first();
  const deleted = Number(row?.count || 0);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM provisional_entries"),
    env.DB.prepare("DELETE FROM provisional_receipts"),
    env.DB.prepare("DELETE FROM provisional_buckets WHERE id NOT IN (SELECT active_bucket_id FROM provisional_slots)"),
    env.DB.prepare("DELETE FROM unresolved_items"),
    env.DB.prepare("DELETE FROM audit_log"),
    env.DB.prepare("DELETE FROM analysis_staging"),
    env.DB.prepare("DELETE FROM analysis_job_items"),
    env.DB.prepare("DELETE FROM analysis_jobs"),
    env.DB.prepare("DELETE FROM items"),
    env.DB.prepare("DELETE FROM pending_confirmations")
  ]);
  return json({ ok: true, deleted, preserved: "product_master_and_cards" });
}

async function getJob(env, jobId) {
  const job = await jobSummary(env, jobId);
  return job ? json({ ok: true, job }) : json({ ok: false, error: "解析ジョブが見つかりません" }, 404);
}

function decodeCursor(value) {
  try { const parsed = JSON.parse(atob(value)); return parsed?.t && parsed?.id ? parsed : null; } catch { return null; }
}

async function listCardItems(url, env, cardId) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
  const cursor = decodeCursor(url.searchParams.get("cursor") || "");
  const query = cursor
    ? `SELECT id,value,value_type,received_at FROM items WHERE card_id=? AND status='active'
       AND (received_at>? OR (received_at=? AND id>?)) ORDER BY received_at,id LIMIT ?`
    : `SELECT id,value,value_type,received_at FROM items WHERE card_id=? AND status='active' ORDER BY received_at,id LIMIT ?`;
  const statement = cursor
    ? env.DB.prepare(query).bind(cardId, cursor.t, cursor.t, cursor.id, limit + 1)
    : env.DB.prepare(query).bind(cardId, limit + 1);
  const rows = (await statement.all()).results || [];
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return json({ ok: true, items, nextCursor: hasMore && last ? btoa(JSON.stringify({ t: last.received_at, id: last.id })) : null });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    env={...env,DB:env.DB?.withSession?env.DB.withSession('first-primary'):env.DB};
    try {
      if(url.pathname==='/api/chiritumo/history')return await chiritumoHistory(request,env);
      if(url.pathname==='/api/chiritumo/receive'){
        if(request.method!=='POST')return json({ok:false,error:'POSTのみ対応'},405);
        await limitSending(env,'chiritumo:'+await sha256(request.headers.get('cf-connecting-ip')||'relay'));
        return await receive(request,env,{ownerKey:'site:chiritumo',intakeSource:'chiritumo'},ctx);
      }
      // An explicit bearer token can never fall back to an administrator cookie.
      if(url.pathname.startsWith('/api/') && request.headers.has('authorization')) {
        const identity=await sendingIdentity(request,env);
        if(url.pathname!=='/api/receive'||request.method!=='POST') return json({ok:false,code:'SCOPE_DENIED',error:'このトークンは送信専用です'},403);
        await limitSending(env,identity.deviceId);
        return await receive(request,env,identity,ctx);
      }
      if (url.pathname === "/api/auth/status" && request.method === "GET") {
        const device = await registeredDevice(env);
        const isAuthenticated = await authenticated(request, env);
        const response = json({
          ok: true,
          authenticated: isAuthenticated,
          configured: Boolean(env.SESSION_SECRET && (device || env.ACCESS_PASSWORD_SHA256)),
          deviceOnlyMode: Boolean(device),
          pairingAvailable: Boolean(env.DEVICE_PAIRING_SHA256),
          mode: env.OPERATION_MODE || "trial"
        });
        // Only a previously authenticated browser may renew. Never turn an
        // expired/missing/forged cookie into a session or bypass the password.
        if (isAuthenticated) {
          const parts = cookieValue(request, SESSION_COOKIE).split(".");
          const expiryText = device ? parts[2] : parts[0];
          const remainingSeconds = Number(expiryText) - Math.floor(Date.now() / 1000);
          if (remainingSeconds <= SESSION_SECONDS / 2) {
            if (device) {
              response.headers.append("set-cookie", await newDeviceCookie(env,device.credential_id));
            } else {
              const refreshedExpiry = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
              const signature = await sign(String(refreshedExpiry), env.SESSION_SECRET);
              response.headers.append("set-cookie",
                `${SESSION_COOKIE}=${refreshedExpiry}.${signature}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`);
            }
          }
        }
        return response;
      }
      if (url.pathname === "/api/auth/device/enroll" && request.method === "POST") return enrollDevice(request,env);
      if (url.pathname === "/api/auth/device/challenge" && request.method === "POST") return challengeDevice(request,env);
      if (url.pathname === "/api/auth/device/verify" && request.method === "POST") return verifyDevice(request,env);
      if (url.pathname === "/api/auth/login" && request.method === "POST") return login(request, env);
      if (url.pathname.startsWith("/api/") && !await authenticated(request, env)) {
        return json({ ok: false, code: "TOKEN_INVALID", error: "ログインまたは送信専用トークンが必要です" }, 401);
      }
      if(url.pathname==='/api/sending-tokens') {
        if(request.method==='GET') return json({ok:true,tokens:await listSendingTokens(env)});
        if(request.method==='POST') {
          if(request.headers.get('origin')!==url.origin) return json({ok:false,code:'SCOPE_DENIED',error:'管理画面から操作してください'},403);
          const body=await request.json().catch(()=>null);
          return json({ok:true,...await issueSendingToken(env,body)},201);
        }
      }
      const revokeToken=url.pathname.match(/^\/api\/sending-tokens\/([0-9a-f-]+)\/revoke$/);
      if(revokeToken&&request.method==='POST') {
        if(request.headers.get('origin')!==url.origin) return json({ok:false,code:'SCOPE_DENIED',error:'管理画面から操作してください'},403);
        await revokeSendingToken(env,revokeToken[1]);return json({ok:true});
      }
      if (url.pathname === "/api/auth/logout" && request.method === "POST") return logout(env);
      if (url.pathname === "/api/status" && request.method === "GET") {
        return json({ ok: Boolean(env.DB), version: VERSION, analyzer: Boolean(env.COUPON_ANALYZER || env.ANALYZER_BASE_URL), mode: env.OPERATION_MODE || "trial" });
      }
      if (url.pathname === "/api/receive-mode" && request.method === "GET")
        return json({ok:true,...await modeInfo(env)});
      if (url.pathname === "/api/receive-mode" && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin)
          return json({ok:false,error:"管理画面から操作してください",code:"SCOPE_DENIED"},403);
        const body=await request.json().catch(()=>({}));
        return json({ok:true,...await changeMode(env,body.mode)});
      }
      if (url.pathname === "/api/provisional" && request.method === "GET")
        return json({ok:true,...await provisionalOverview(env)});
      const provisionalDelete = url.pathname.match(/^\/api\/provisional\/([A-E])\/items\/([0-9a-f-]{36})$/i);
      if (provisionalDelete && request.method === "DELETE") {
        if (request.headers.get("origin") !== url.origin)
          return json({ok:false,error:"管理画面から操作してください",code:"SCOPE_DENIED"},403);
        const body = await request.json().catch(()=>({}));
        if (body.confirmation !== "暫定から削除") return json({ok:false,error:"削除確認が必要です"},400);
        return json(await deleteProvisionalItem(env,provisionalDelete[1],body.bucket_id,provisionalDelete[2]));
      }
      const publishSlot=url.pathname.match(/^\/api\/provisional\/([A-E])\/publish$/);
      if (publishSlot && request.method === "POST") {
        if (request.headers.get("origin") !== url.origin)
          return json({ok:false,error:"管理画面から操作してください",code:"SCOPE_DENIED"},403);
        const body=await request.json().catch(()=>({}));
        return json(await publishBucket(env,publishSlot[1],body.bucket_id,body));
      }
      if (url.pathname === "/api/receive" && request.method === "POST") return receive(request, env, undefined, ctx);
      if (url.pathname === "/api/trial/reset" && request.method === "POST") return resetTrialData(request, env);
      if (url.pathname === "/api/jobs/latest" && request.method === "GET") return latestJob(env);
      const jobStatus = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)$/i);
      if (jobStatus && request.method === "GET") return getJob(env, jobStatus[1]);
      if (url.pathname === '/api/display-names' && request.method === 'GET')
        return json({ok:true,names:await listDisplayNames(env)});
      const displayNameRoute = url.pathname.match(/^\/api\/display-names\/(sorting|winning)\/([0-9a-f-]+)$/i);
      if (displayNameRoute && request.method === 'POST') {
        if (request.headers.get('origin') !== url.origin) return json({ok:false,error:'管理画面から操作してください',code:'SCOPE_DENIED'},403);
        const body = await request.json().catch(()=>({}));
        return json({ok:true,...await saveDisplayName(env,displayNameRoute[1],displayNameRoute[2],body.display_name)});
      }
      if (url.pathname === "/api/cards" && request.method === "GET") return listCards(env,requestIntakeSource(url));
      if (url.pathname === '/api/single-wins/availability' && request.method === 'GET')
        return json(await singleWinAvailability(env));
      const singleWinReceipt = url.pathname.match(/^\/api\/single-wins\/([0-9a-f-]{36})$/i);
      if (singleWinReceipt && request.method === 'GET') return json(await singleWinStatus(env,singleWinReceipt[1]));
      const singleWin = url.pathname.match(/^\/api\/cards\/([0-9a-f-]{36})\/(single-win-preview|single-win)$/i);
      if (singleWin?.[2] === 'single-win-preview' && request.method === 'GET')
        return json(await singleWinPreview(env,singleWin[1],requestIntakeSource(url)));
      if (singleWin?.[2] === 'single-win' && request.method === 'POST') {
        if (request.headers.get('origin') !== url.origin)
          return json({ok:false,error:'管理画面から操作してください',code:'SCOPE_DENIED'},403);
        const body = await request.json().catch(() => ({}));
        return json(await registerSingleWin(env,singleWin[1],requestIntakeSource(url),body));
      }
      if (url.pathname === "/api/usage" && request.method === "GET") return json({ok:true,...await usageOverview(env,requestIntakeSource(url))});
      if (url.pathname === "/api/usage/recheck" && request.method === "POST") {
        const body=await request.json().catch(()=>({}));
        const result=await recheckUsage(env,body.ids,analyzerRequest);
        return json(result,result.ok?200:400);
      }
      if (url.pathname === "/api/usage/delete" && request.method === "POST") {
        const body=await request.json().catch(()=>({}));
        if (body.confirmation !== "使用済みを削除") return json({ok:false,error:"削除確認が必要です"},400);
        const result=await deleteUsed(env,body.ids);
        if (result.ok) await audit(env,null,"used_deleted",{count:result.deleted});
        return json(result,result.ok?200:400);
      }
      const cardReanalyze = url.pathname.match(/^\/api\/cards\/([0-9a-f-]{36})\/reanalyze$/i);
      if (cardReanalyze && request.method === "POST") {
        if (request.headers.get('origin') !== url.origin)
          return json({ok:false,error:'管理画面から操作してください',code:'SCOPE_DENIED'},403);
        const body = await request.json().catch(() => ({}));
        if (body?.confirmation !== '再判定')
          return json({ok:false,error:'再判定の確認が必要です'},400);
        const result = await reanalyzeCardItems(env, cardReanalyze[1]);
        return json(result, result.ok ? 200 : 404);
      }
      const sortingDelete = url.pathname.match(/^\/api\/cards\/([0-9a-f-]{36})\/delete-unassigned$/i);
      if (sortingDelete && ['GET','POST'].includes(request.method)) {
        const source = requestIntakeSource(url);
        if (request.method === 'GET') {
          const result = await sortingDeletePreview(env,sortingDelete[1],source);
          return json(result,result.ok?200:400);
        }
        if (request.headers.get('origin') !== url.origin)
          return json({ok:false,error:'管理画面から操作してください',code:'SCOPE_DENIED'},403);
        const body = await request.json().catch(() => ({}));
        if (body?.confirmation !== '未仕分けを削除')
          return json({ok:false,error:'削除確認が必要です'},400);
        const result = await deleteSortingItems(env,sortingDelete[1],source,body.ids);
        return json(result,result.ok?200:400);
      }
      if (url.pathname === "/api/revenue/summary" && request.method === "GET") {
        return json({ ok: true, ...await getRevenueSummary(env) });
      }
      if (url.pathname === "/api/winning-lists" && request.method === "GET") {
        const products = await listWinningLists(env);
        const videos = await tikTokVideoSummary(env);
        return json({ ok: true, products: videos ? [...products,videos] : products });
      }
      if (url.pathname.startsWith('/api/tiktok-videos/')) {
        return json({ok:true,...await tikTokVideoRoute(request,env,url.pathname)});
      }
      // Read-only full copy: includes previously exported values; no state updates.
      const allItemsRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/all-items$/i);
      if (allItemsRoute && request.method === "GET") {
        const rawCursor = url.searchParams.get("cursor");
        const cursor = rawCursor ? decodeCursor(rawCursor) : null;
        if (rawCursor && !cursor) return json({ok:false,error:"続きの位置が不正です",code:"INVALID_CURSOR"},400);
        return json({ok:true,...await listAllProductItems(env,allItemsRoute[1],url.searchParams.get("order") || "received",cursor)});
      }
      const contentsRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/unexported-items$/i);
      if (contentsRoute && request.method === 'GET') {
        const rawCursor = url.searchParams.get('cursor');
        const cursor = rawCursor ? decodeCursor(rawCursor) : null;
        if (rawCursor && !cursor) return json({ok:false,error:'続きの位置が不正です',code:'INVALID_CURSOR'},400);
        return json({ok:true,...await inspectUnexportedItems(env,contentsRoute[1],cursor)});
      }
      const listStateRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/list-state$/i);
      if (listStateRoute && request.method === 'POST') {
        if (request.headers.get('origin') !== url.origin) return json({ok:false,error:'管理画面から操作してください',code:'SCOPE_DENIED'},403);
        const body = await request.json().catch(()=>({}));
        return json({ok:true,...await setManualFinished(env,listStateRoute[1],body.finished)});
      }
      const reassignRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/reassign$/i);
      if (reassignRoute && request.method === "GET") {
        return json({ ok:true, ...await reassignmentPreview(env,reassignRoute[1],url.searchParams.get("campaign_id") || "") });
      }
      if (reassignRoute && request.method === "POST") {
        const origin=request.headers.get("origin");
        if (origin && origin !== url.origin) return json({ok:false,code:"SCOPE_DENIED",error:"管理画面から操作してください"},403);
        const body=await request.json().catch(()=>({}));
        const result=await reassignWinningProduct(env,reassignRoute[1],String(body.campaign_id || ""),String(body.preview_key || ""));
        await processOutbox(env,{limit:50});
        await processRevenueOutbox(env,{productId:result.from_product_id});
        await processRevenueOutbox(env,{productId:result.product_id});
        return json({ok:true,...result});
      }
      const balanceRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/balance-recheck$/i);
      if (balanceRoute && request.method === "GET") {
        return json({ ok: true, ...await balanceRecheckOverview(env, balanceRoute[1]) });
      }
      if (balanceRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        return json({ ok: true, ...await recheckBalances(env, balanceRoute[1], body.ids, analyzerRequest) });
      }
      if (url.pathname === "/api/export-batches/pending" && request.method === "GET") {
        return json({ ok: true, batch: await getPendingExportBatch(env) });
      }
      const folderRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/folder-visibility$/i);
      if (folderRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        return json({ ok: true, ...await setFolderVisibility(env, folderRoute[1], body.show_in_permanent) });
      }
      const outputMethodRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/output-method$/i);
      if (outputMethodRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await setOutputMethod(env, outputMethodRoute[1], String(body.output_method || ""));
        await processRevenueOutbox(env, { productId: outputMethodRoute[1] });
        return json({ ok: true, ...result });
      }
      const pricingModeRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/pricing-mode$/i);
      if (pricingModeRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await setPricingMode(env, pricingModeRoute[1], String(body.pricing_mode || ""));
        await processRevenueOutbox(env, { productId: pricingModeRoute[1] });
        return json({ ok: true, ...result });
      }
      const breakdownRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/amount-breakdown$/i);
      if (breakdownRoute && request.method === "GET") {
        return json({ ok: true, ...await amountBreakdown(env, breakdownRoute[1]) });
      }
      const unitPriceRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/unit-price$/i);
      if (unitPriceRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await setUnitPrice(env, unitPriceRoute[1], body.unit_price);
        await processRevenueOutbox(env, { productId: unitPriceRoute[1] });
        return json({ ok: true, ...result });
      }
      const startBatchRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/export-batches$/i);
      if (startBatchRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        return json({ ok: true, ...await startExportBatch(env, startBatchRoute[1], String(body.copy_order || "received"),
          String(body.paypay_kind || ""), body.limit ?? null) }, 201);
      }
      const nextExportRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/export-next$/i);
      if (nextExportRoute && request.method === "GET") {
        return json({ ok: true, ...await nextExportItem(env, nextExportRoute[1], String(url.searchParams.get("paypay_kind") || "")) });
      }
      const completeItemRoute = url.pathname.match(/^\/api\/products\/([0-9a-f-]+)\/items\/([0-9a-f-]+)\/export-complete$/i);
      if (completeItemRoute && request.method === "POST") {
        return json({ ok: true, ...await completeExportItem(env, completeItemRoute[1], completeItemRoute[2]) });
      }
      const completeBatchRoute = url.pathname.match(/^\/api\/export-batches\/([0-9a-f-]+)\/complete$/i);
      if (completeBatchRoute && request.method === "POST") {
        return json({ ok: true, ...await completeExportBatch(env, completeBatchRoute[1]) });
      }
      const undoBatchRoute = url.pathname.match(/^\/api\/export-batches\/([0-9a-f-]+)\/undo$/i);
      if (undoBatchRoute && request.method === "POST") {
        return json({ ok: true, ...await undoExportBatch(env, undoBatchRoute[1]) });
      }
      const exportBatchRoute = url.pathname.match(/^\/api\/export-batches\/([0-9a-f-]+)$/i);
      if (exportBatchRoute && request.method === "GET") {
        return json({ ok: true, batch: await getExportBatch(env, exportBatchRoute[1]) });
      }
      if (exportBatchRoute && request.method === "DELETE") {
        return json({ ok: true, ...await cancelExportBatch(env, exportBatchRoute[1]) });
      }
      if (url.pathname === "/api/campaign-management" && ["GET", "POST"].includes(request.method)) {
        const service = env.ALIGN_SINGLE_WIN;
        if (!service?.readCampaigns || !service?.changeCampaign) {
          return json({ ok: false, error: "キャンペーン管理に接続できません。" }, 503);
        }
        if (request.method === "GET") {
          const result = await service.readCampaigns();
          return json(result, result.ok ? 200 : result.status);
        }
        if (request.headers.get("origin") !== url.origin) {
          return json({ ok: false, error: "管理画面から操作してください。" }, 403);
        }
        const body = await request.json().catch(() => null);
        const result = await service.changeCampaign(body);
        return json(result, result.ok ? 200 : result.status);
      }
      if (url.pathname === "/api/ledger/campaigns" && request.method === "GET") {
        return json({ ok: true, ...await refreshCampaigns(env) });
      }
      if (url.pathname === "/api/ledger/outbox" && request.method === "GET") {
        return json({ ok: true, ...await outboxStatus(env) });
      }
      if (url.pathname === "/api/ledger/outbox/retry" && request.method === "POST") {
        return json({ ok: true, ...await retryOutbox(env) });
      }
      const assignmentPreviewRoute = url.pathname.match(/^\/api\/cards\/([0-9a-f-]+)\/assignment-preview$/i);
      if (assignmentPreviewRoute && request.method === "GET") {
        return json({ ok: true, ...await assignmentPreview(env, assignmentPreviewRoute[1], url.searchParams.get("campaign_id") || "") });
      }
      const assignmentRoute = url.pathname.match(/^\/api\/cards\/([0-9a-f-]+)\/assign$/i);
      if (assignmentRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const result = await assignCardToCampaign(env, assignmentRoute[1], String(body.campaign_id || ""), {
          product_id: body.product_id ? String(body.product_id) : "",
          create_separate: body.create_separate === true
        });
        // The source mutation is already committed. Delivery errors are captured in
        // the durable outbox and therefore must never roll back the Vault result.
        await processOutbox(env);
        await processRevenueOutbox(env, { productId: result.product_id });
        return json({ ok: true, ...result }, 201);
      }
      const closePreviewRoute = url.pathname.match(/^\/api\/ledger\/campaigns\/([A-Za-z0-9_-]+)\/close-preview$/);
      if (closePreviewRoute && request.method === "GET") {
        return json({ ok: true, ...await closePreview(env, closePreviewRoute[1]) });
      }
      const closeRoute = url.pathname.match(/^\/api\/ledger\/campaigns\/([A-Za-z0-9_-]+)\/close$/);
      if (closeRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        return json({ ok: true, ...await closeCampaign(env, closeRoute[1], body.accept_mismatch === true) });
      }
      const correctionRoute = url.pathname.match(/^\/api\/ledger\/campaigns\/([A-Za-z0-9_-]+)\/corrections$/);
      if (correctionRoute && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        return json({ ok: true, ...await startCorrection(env, correctionRoute[1], body.reason) });
      }
      if (url.pathname === "/api/pending" && request.method === "GET") return listPending(env,requestIntakeSource(url));
      if (url.pathname === "/api/unresolved" && request.method === "GET") return listUnresolved(env,requestIntakeSource(url));
      if (url.pathname === "/api/unresolved/retry" && request.method === "POST") {
        const body = await request.json().catch(()=>({}));
        if (body.target !== undefined && body.target !== "cokeon") return json({ok:false,error:"再解析対象が不正です"},400);
        return retryUnresolved(env,requestIntakeSource(url),body.target === "cokeon");
      }
      const unresolvedImageAnalyze = url.pathname.match(/^\/api\/unresolved\/([0-9a-f-]+)\/image-analyze$/i);
      if (unresolvedImageAnalyze && request.method === "POST") return analyzeUnresolvedImage(request, env, unresolvedImageAnalyze[1]);
      if (url.pathname === "/api/unresolved/image-confirm-batch" && request.method === "POST") return confirmUnresolvedImageBatch(request, env);
      const unresolvedImageConfirm = url.pathname.match(/^\/api\/unresolved\/([0-9a-f-]+)\/image-confirm$/i);
      if (unresolvedImageConfirm && request.method === "POST") return confirmUnresolvedImage(request, env, unresolvedImageConfirm[1]);
      const unresolvedItem = url.pathname.match(/^\/api\/unresolved\/([0-9a-f-]+)$/i);
      if (unresolvedItem && request.method === "DELETE") return deleteUnresolved(env, unresolvedItem[1]);
      const confirmation = url.pathname.match(/^\/api\/pending\/([0-9a-f-]+)\/confirm$/i);
      if (confirmation && request.method === "POST") return confirmPending(request, env, confirmation[1]);
      const pendingReanalysis = url.pathname.match(/^\/api\/pending\/([0-9a-f-]+)\/reanalyze$/i);
      if (pendingReanalysis && request.method === "POST") return reanalyzePending(env, pendingReanalysis[1]);
      const cardItems = url.pathname.match(/^\/api\/cards\/([0-9a-f-]+)\/items$/i);
      if (cardItems && request.method === "GET") return listCardItems(url, env, cardItems[1]);
      if (url.pathname === "/api/screenshots" && request.method === "POST") return receiveScreenshots(request, env);
      if (url.pathname === "/api/screenshots" && request.method === "GET") return listScreenshotGroups(env);
      if (url.pathname === "/api/screenshots/zip" && request.method === "GET") return downloadScreenshotZip(env, null);
      const screenshotGroupZip = url.pathname.match(/^\/api\/screenshots\/([0-9a-f-]+)\/zip$/i);
      if (screenshotGroupZip && request.method === "GET") return downloadScreenshotZip(env, screenshotGroupZip[1]);
      if (url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not found" }, 404);
      return protectedAsset(await env.ASSETS.fetch(request));
    } catch (error) {
      if (error instanceof VaultLedgerError || error instanceof IntakeError) {
        return json({ ok: false, error: error.message, code: error.code, details: error.details }, error.status);
      }
      console.error(error);
      if(request.headers.has('authorization')) return json({ok:false,code:'SERVER_ERROR',error:'処理を完了できませんでした。しばらくしてから再送してください'},500);
      return json({ ok: false, error: error instanceof Error ? error.message : "Internal error" }, 500);
    }
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      const jobId = String(message.body?.jobId || "");
      if (!/^[0-9a-f-]{16,64}$/i.test(jobId)) { message.ack(); continue; }
      try {
        if (message.body?.type === "finalize") {
          await finalizeJob(env, jobId);
        } else {
          const batchNo = Number(message.body?.batchNo);
          if (!Number.isInteger(batchNo) || batchNo < 0) { message.ack(); continue; }
          await stageJobBatch(env, jobId, batchNo);
        }
        message.ack();
      } catch (error) {
        console.error("analysis queue", jobId, error);
        message.retry();
      }
    }
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil((async () => {
      await recoverIntakes(env,processJobFully);
      await recoverFinalizations(env,finalizeJob);
      await recoverTikTokVideos(env);
      await processOutbox(env, { limit: 50 });
      await processRevenueOutbox(env, { limit: 20 });
      // Drain the pre-strip analysis backlog in small chunks. A failure
      // here must not affect the recovery work above; the next run retries.
      try { await cleanupAnalysisImages(env); } catch {}
      // Stamp legacy Coke ON rows with their ticket code, oldest first,
      // so duplicate checks resolve through the code index. Same rules:
      // a failure here retries on the next run.
      try { await backfillCokeOnCodes(env); } catch {}
      // Finalize revenue months past their following month-end, then
      // delete item data of campaigns closed 60+ days ago whose revenue
      // is finalized. Both are small indexed updates; failures retry on
      // the next run and must not affect the recovery work above.
      try { await finalizeRevenueMonths(env); } catch {}
      try { await deleteClosedCampaignData(env); } catch {}
    })());
  }
};





