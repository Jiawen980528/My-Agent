import secrets
import os
import json
import threading
import time
import uuid
import re
import base64
import csv
import io
import zipfile
import xml.etree.ElementTree as ET
import urllib.request
import urllib.error
import httpx
from pathlib import Path
from datetime import datetime
from fastapi import FastAPI, Header, HTTPException, Depends, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse, RedirectResponse
from pydantic import BaseModel, Field
from .config import settings
from . import db
from .agent import run_agent
from .scheduler import start_scheduler, stop_scheduler
from .tools import registry
from . import provider_store
from . import email_store
from .modules import qq_mail, market, quant_news, portfolio_monitor, terminal_ledger
from .quant_reference import SECTOR_REFERENCE, sector_for_name, sector_payload
from . import attachment_store

app = FastAPI(
    title="MyAgent",
    version="0.2.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
quant_jobs: dict[str, dict] = {}
quant_jobs_lock = threading.Lock()

ICP_NUMBER = "鄂ICP备2026032696号"


def _prediction_datetime(value: object, fallback_tz=None) -> datetime | None:
    """Parse timestamps before historical-cutoff comparisons."""
    raw = str(value or "").strip()
    if not raw:
        return None
    raw = raw.replace("Z", "+00:00")
    if "T" not in raw and " " in raw:
        raw = raw.replace(" ", "T", 1)
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=fallback_tz or datetime.now().astimezone().tzinfo)
    return parsed


def _with_icp_footer(html: str, *, dark: bool = False) -> str:
    color = "#8fa2bd" if dark else "#667085"
    background = "rgba(10, 16, 24, .94)" if dark else "rgba(255, 255, 255, .94)"
    layout = (
        ".shell{height:calc(100vh - 35px)!important;min-height:0!important}"
        if dark
        else ".app{height:calc(100vh - 35px)!important;min-height:0!important}"
             ".app>.side{min-height:0;overflow-y:auto}.app>main{min-width:0;min-height:0;overflow-y:auto}"
    )
    footer = f"""
<style>
html,body{{height:100%;overflow:hidden!important}}body{{padding:0!important}}{layout}
.site-icp{{position:fixed;left:0;right:0;bottom:0;z-index:4;height:35px;padding:9px 12px;text-align:center;
font:12px/1.4 system-ui,-apple-system,\"Segoe UI\",sans-serif;color:{color};background:{background};
border-top:1px solid rgba(127,145,170,.18);backdrop-filter:blur(10px)}}
.site-icp a{{color:inherit;text-decoration:none}}.site-icp a:hover{{text-decoration:underline}}
</style>
<footer class="site-icp"><a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">{ICP_NUMBER}</a></footer>
"""
    return html.replace("</body>", footer + "</body>")

class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=8000)
    attachment_ids: list[str] = Field(default_factory=list, max_length=5)
class UploadRequest(BaseModel):
    filename: str = Field(min_length=1, max_length=180)
    content_base64: str = Field(min_length=1, max_length=4_200_000)
class MemoryRequest(BaseModel):
    content: str = Field(min_length=1, max_length=4000)
class ApprovalDecision(BaseModel):
    decision: str = Field(pattern="^(approve|reject)$")
    note: str = Field(default="", max_length=1000)
class ProviderUpdate(BaseModel):
    api_key: str | None = Field(default=None, max_length=512)
    model: str | None = Field(default=None, min_length=1, max_length=200)
    clear_key: bool = False
class ProviderOrderUpdate(BaseModel):
    order: list[str] = Field(min_length=1, max_length=6)
class CustomProviderUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=40, pattern=r"^[a-zA-Z0-9_-]+$")
    label: str = Field(min_length=1, max_length=80)
    base_url: str = Field(min_length=8, max_length=300)
    model: str = Field(min_length=1, max_length=200)
    api_key: str | None = Field(default=None, max_length=1024)
    usage_url: str = Field(default="", max_length=300)
    quota_url: str = Field(default="", max_length=300)
    enabled: bool = True
class QQMailConnectRequest(BaseModel):
    email: str = Field(min_length=6, max_length=254)
    authorization_code: str = Field(min_length=8, max_length=64)
class MailMarkReadRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=20)
class QuantScanRequest(BaseModel):
    max_market_cap_yi: float = Field(default=100, gt=0, le=10000)
    max_avg_turnover: float = Field(default=1.5, gt=0, le=100)
    recent_days: int = Field(default=5, ge=1, le=10)
    volume_multiple: float = Field(default=2.0, ge=1, le=20)
    baseline_days: int = Field(default=60, ge=20, le=120)
    min_decline_pct: float = Field(default=8.0, ge=0, le=80)
    max_volume_cv: float = Field(default=0.65, ge=0.05, le=3)
    ma_tolerance_pct: float = Field(default=3.0, ge=0.5, le=15)
    exclude_st: bool = True
    force: bool = False
class QuantRecommendationSnapshotRequest(BaseModel):
    scan_id: int | None = Field(default=None, ge=1)
    recommendation_slot: str = Field(default="未标注", pattern=r"^(集合竞价|盘中|轮动|未标注)$")
    period: str = Field(min_length=1, max_length=40)
    valid_until: str = Field(min_length=1, max_length=80)
    generated_at: str = Field(min_length=1, max_length=80)
    data_source: str = Field(min_length=1, max_length=200)
    # “最终推荐”必须是 3–5 只。少于 3 只仍可在页面作为研究候选展示，
    # 但不能落成成功率统计快照，避免把候选不足误当作完整推荐日。
    symbols: list[str] = Field(min_length=3, max_length=5)
    payload: list[dict] = Field(min_length=3, max_length=5)
class QuantRecommendationReviewRequest(BaseModel):
    observations: list[dict] = Field(min_length=1, max_length=5)
    note: str = Field(default="", max_length=1000)
class QuantAIRequest(BaseModel):
    symbol: str = Field(pattern=r"^\d{6}$")
    name: str = Field(default="", max_length=40)
    question: str = Field(min_length=1, max_length=1000)
    context: dict = Field(default_factory=dict)
    attachment_ids: list[str] = Field(default_factory=list, max_length=5)
class QuantNewsReviewRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    symbol: str = Field(default="", max_length=32)
    result: str = Field(pattern=r"^(positive|negative|neutral|unknown)$")
    observed_return_pct: float | None = Field(default=None, ge=-1000, le=1000)
    note: str = Field(default="", max_length=2000)
    observed_at: str | None = Field(default=None, max_length=80)
class QuantLayoutRequest(BaseModel):
    layout: str = Field(min_length=1, max_length=500000)
class QuantWatchRequest(BaseModel):
    symbol: str = Field(pattern=r"^\d{6}$")
    name: str = Field(min_length=1, max_length=80)
    sector: str = Field(default="待绑定", max_length=80)
    note: str = Field(default="", max_length=500)
    context: dict = Field(default_factory=dict)
    attachment_ids: list[str] = Field(default_factory=list, max_length=5)
class QuantHoldingUpdate(BaseModel):
    symbol: str = Field(pattern=r"^\d{6}$")
    name: str = Field(min_length=1, max_length=40)
    quantity: int = Field(default=0, ge=0, le=1_000_000_000)
    available_quantity: int | None = Field(default=None, ge=0, le=1_000_000_000)
    cost: float = Field(default=0, ge=0, le=1_000_000)
    sector: str = Field(default="", max_length=60)
    source: str = Field(default="manual", pattern=r"^(manual|screenshot|qmt)$")

class QuantResearchPoolItem(BaseModel):
    symbol: str = Field(pattern=r"^\d{6}$")
    name: str = Field(min_length=1, max_length=80)
    theme: str = Field(default="", max_length=120)
    sub_theme: str = Field(default="", max_length=120)
    role: str = Field(default="观察", pattern=r"^(龙头|跟随|观察)$")
    logic: str = Field(default="", max_length=1000)
    evidence_source: str = Field(default="", max_length=500)
    focus_level: str = Field(default="普通", pattern=r"^(重点|普通|暂缓)$")

class QuantResearchPoolImportRequest(BaseModel):
    filename: str = Field(min_length=1, max_length=240)
    content_base64: str = Field(min_length=1, max_length=15_000_000)

class QuantTradeUpdate(BaseModel):
    trade_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    trade_time: str = Field(pattern=r"^\d{2}:\d{2}$")
    symbol: str = Field(pattern=r"^\d{6}\.(SH|SS|SZ|BJ)$")
    side: str = Field(pattern=r"^(buy|sell)$")
    quantity: int = Field(gt=0, le=1_000_000_000)
    price: str = Field(min_length=1, max_length=30)
    external_id: str | None = Field(default=None, max_length=80)

class QuantPredictionSnapshotRequest(BaseModel):
    target_kind: str = Field(pattern=r"^(stock|etf|index|industry|concept|region|market)$")
    target_key: str = Field(min_length=1, max_length=120)
    target_name: str = Field(default="", max_length=120)
    cutoff_at: str = Field(min_length=1, max_length=80)
    horizon: str = Field(min_length=1, max_length=80)
    generated_at: str = Field(min_length=1, max_length=80)
    model_name: str = Field(default="", max_length=120)
    model_version: str = Field(default="", max_length=80)
    source_manifest: dict = Field(default_factory=dict)
    input_snapshot: dict = Field(default_factory=dict)
    prediction: dict = Field(default_factory=dict)

class QuantPredictionReviewRequest(BaseModel):
    actual_result: dict = Field(default_factory=dict)
class QuantPredictionContextRequest(BaseModel):
    target_kind: str = Field(min_length=1, max_length=30)
    target_key: str = Field(min_length=1, max_length=120)
    cutoff_at: str = Field(min_length=1, max_length=80)

class QuantExecutionRecordRequest(BaseModel):
    line_type: str = Field(pattern=r"^(ordinary_simulation|shadow|real)$")
    prediction_id: int | None = Field(default=None, ge=1)
    symbol: str = Field(min_length=1, max_length=40)
    side: str = Field(pattern=r"^(buy|sell|hold|t_buy|t_sell)$")
    quantity: int = Field(default=0, ge=0, le=1_000_000_000)
    decision_at: str = Field(min_length=1, max_length=80)
    execution_at: str | None = Field(default=None, max_length=80)
    price: str | None = Field(default=None, max_length=30)
    fee: str | None = Field(default=None, max_length=30)
    slippage_bps: str | None = Field(default=None, max_length=30)
    source: str = Field(default="manual", max_length=80)
    verified: bool = False
    note: str = Field(default="", max_length=1000)

class QuantExecutionReviewRequest(BaseModel):
    result: str = Field(pattern=r"^(win|loss|flat|unknown|成功|失败|持平|未知)$")
    pnl: str | None = Field(default=None, max_length=30)
    note: str = Field(default="", max_length=1000)

class QuantShadowSyncRequest(BaseModel):
    symbol: str = Field(min_length=1, max_length=40)
    side: str = Field(pattern=r"^(buy|sell|hold|t_buy|t_sell)$")
    quantity: int = Field(default=0, ge=0, le=1_000_000_000)
    decision_at: str = Field(min_length=1, max_length=80)
    price: str | None = Field(default=None, max_length=30)
    prediction_id: int | None = Field(default=None, ge=1)
    note: str = Field(default="", max_length=1000)

SESSION_COOKIE = "myagent_session"
SESSION_DAYS = 180
SESSION_MAX_AGE = SESSION_DAYS * 24 * 60 * 60

def require_auth(request: Request, x_admin_token: str | None = Header(default=None)):
    if not settings.admin_token:
        raise HTTPException(status_code=503, detail="请先在 .env 配置 ADMIN_TOKEN")
    bridge_token = os.getenv("QUANT_BRIDGE_TOKEN", "")
    if bridge_token and request.headers.get("X-Quant-Bridge-Token") and secrets.compare_digest(request.headers["X-Quant-Bridge-Token"], bridge_token):
        return True
    token = x_admin_token or request.cookies.get(SESSION_COOKIE)
    if not token or not secrets.compare_digest(token, settings.admin_token):
        raise HTTPException(status_code=401, detail="Unauthorized")
    return True

@app.on_event("startup")
def startup():
    db.init_db()
    start_scheduler()

@app.on_event("shutdown")
def shutdown():
    stop_scheduler()

@app.get("/", response_class=HTMLResponse)
def home():
    html = (Path(__file__).parent / "static.html").read_text(encoding="utf-8")
    html = html.replace(
        '<button data-p="content">◫ 内容与资讯</button>',
        '<button data-p="content">◫ 内容与资讯</button><button onclick="location.href=\'/quant\'">⌁ 统一量化终端</button><button onclick="location.href=\'/portfolio-monitor\'">▦ 持仓监控</button>',
    )
    # 手机端隐藏侧栏时，仍需在顶部保留量化入口；桌面端保持原有侧栏布局。
    html = html.replace(
        '</style><body>',
        '.mobile-quant{display:none;text-decoration:none;background:#2563eb;color:#fff;padding:8px 11px;border-radius:8px;font-weight:650;white-space:nowrap}@media(max-width:800px){.top .mobile-quant{display:inline-flex}}</style><body>',
    )
    html = html.replace(
        '<main><header class="top"><h1 id="title">概览</h1><span id="status">正在检查连接…</span></header>',
        '<main><header class="top"><h1 id="title">概览</h1><span id="status">正在检查连接…</span><a class="mobile-quant" href="/quant/">量化终端</a></header>',
    )
    # Migrate an already-authenticated agent.xdailab.com browser session to
    # the shared parent-domain cookie without asking for the token again.
    html = html.replace("</body>", "<script>fetch('/api/session',{method:'POST',credentials:'same-origin'}).catch(()=>{});</script></body>")
    return HTMLResponse(_with_icp_footer(html), headers={"Cache-Control": "no-store"})

@app.get("/quant", response_class=HTMLResponse)
def quant_page():
    html = (Path(__file__).parent / "quant.html").read_text(encoding="utf-8")
    return HTMLResponse(_with_icp_footer(html, dark=True), headers={"Cache-Control": "no-store"})

@app.get("/portfolio-monitor", response_class=HTMLResponse)
def portfolio_monitor_page():
    html = (Path(__file__).parent / "portfolio_monitor.html").read_text(encoding="utf-8")
    return HTMLResponse(_with_icp_footer(html, dark=True), headers={"Cache-Control": "no-store"})

@app.get("/tick-panel", response_class=HTMLResponse)
def tick_panel_page():
    # Compatibility route: the old standalone shell is intentionally no longer
    # rendered.  There is one canonical quant page so data, AI and layout state
    # cannot drift between two UIs.
    return RedirectResponse(url="/quant", status_code=307)

@app.get("/assets/lightweight-charts.js", include_in_schema=False)
def lightweight_charts_asset():
    return FileResponse(
        Path(__file__).parent / "vendor" / "lightweight-charts.standalone.production.js",
        media_type="application/javascript",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )

@app.get("/api/health")
def health():
    return {"ok":True,"service":"MyAgent","version":"0.2.0","model_configured":bool(settings.configured_provider_names())}

@app.get("/api/config", dependencies=[Depends(require_auth)])
def config():
    profiles=settings.providers()
    order=settings.provider_order()
    names=[*order,*[name for name in profiles if name not in order]]
    configured_names=settings.configured_provider_names()
    active_name=configured_names[0] if configured_names else settings.model_provider
    active_profile=profiles.get(active_name, profiles["openai"])
    return {"model":active_profile.model,"provider":active_name,"api_key_configured":bool(configured_names),"providers":[{"name":name,"label":profiles[name].label,"model":profiles[name].model,"configured":bool(profiles[name].api_key),"priority":order.index(name) + 1 if name in order else None} for name in names],"tools":[{"name":n,"risk":registry.get(n).risk,"permission":registry.get(n).permission} for n in registry.names()],"timezone":settings.timezone,"limits":{"max_model_calls":settings.max_model_calls,"max_task_seconds":settings.max_task_seconds,"max_task_cost_usd":settings.max_task_cost_usd}}

@app.put("/api/providers/config/{provider_name}", dependencies=[Depends(require_auth)])
def update_provider(provider_name: str, req: ProviderUpdate):
    try:
        provider_store.update_provider(provider_name, req.api_key, req.model, req.clear_key)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.log_event("WARNING", "provider_config_updated", f"provider={provider_name}, key_changed={req.api_key is not None or req.clear_key}", actor="admin")
    return {"ok": True, "message": "模型平台配置已保存；API Key 不会回显。"}

@app.put("/api/providers/order", dependencies=[Depends(require_auth)])
def update_provider_order(req: ProviderOrderUpdate):
    try:
        provider_store.update_order(req.order)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.log_event("WARNING", "provider_order_updated", ",".join(req.order), actor="admin")
    return {"ok": True, "message": "模型主备顺序已保存。"}

@app.get("/api/providers/custom", dependencies=[Depends(require_auth)])
def list_custom_providers():
    return {"items": provider_store.list_custom_providers()}

@app.put("/api/providers/custom/{provider_name}", dependencies=[Depends(require_auth)])
def update_custom_provider(provider_name: str, req: CustomProviderUpdate):
    if provider_name != req.name:
        raise HTTPException(status_code=400, detail="接口名称与路径不一致")
    provider_store.update_custom_provider(req.model_dump())
    return {"ok": True, "message": "自定义接口已保存；密钥不会回显。"}

@app.delete("/api/providers/custom/{provider_name}", dependencies=[Depends(require_auth)])
def delete_custom_provider(provider_name: str):
    if not provider_store.delete_custom_provider(provider_name):
        raise HTTPException(status_code=404, detail="自定义接口不存在")
    return {"ok": True}

@app.get("/api/providers/usage", dependencies=[Depends(require_auth)])
def provider_usage():
    """Return non-secret usage data. Providers without a quota API report unknown."""
    profiles = settings.providers()
    items = []
    for name in settings.provider_order():
        profile = profiles.get(name)
        if profile:
            items.append({"name": name, "label": profile.label, "configured": bool(profile.api_key),
                          "used": None, "remaining": None, "unit": "额度", "source": "供应商未提供额度接口"})
    for item in provider_store.list_custom_providers():
        raw = provider_store.custom_provider_secret(item["name"])
        used, remaining, source = None, None, "需配置 usage/quota API"
        for url_key, field in (("usage_url", "used"), ("quota_url", "remaining")):
            url = str(raw.get(url_key) or "").strip()
            if not url or not url.startswith(("https://", "http://")):
                continue
            try:
                request = urllib.request.Request(url, headers={"Authorization": f"Bearer {raw.get('api_key', '')}", "Accept": "application/json"})
                with urllib.request.urlopen(request, timeout=4) as response:
                    payload = json.loads(response.read(512_000).decode("utf-8", "replace"))
                value = payload.get(field) if isinstance(payload, dict) else None
                if value is None and isinstance(payload, dict):
                    for key in ("total", "amount", "value", "balance", "remaining", "used"):
                        if key in payload:
                            value = payload[key]
                            break
                if field == "used":
                    used = value
                else:
                    remaining = value
                source = "自定义额度接口"
            except (OSError, ValueError, TypeError, urllib.error.URLError):
                source = "自定义额度接口读取失败"
        items.append({"name": item["name"], "label": item["label"], "configured": item["configured"],
                      "used": used, "remaining": remaining, "unit": "额度", "source": source})
    return {"items": items, "note": "未提供官方用量接口的模型，无法可靠推算余额；不会用猜测值冒充余量。"}

@app.get("/api/integrations/qq-mail", dependencies=[Depends(require_auth)])
def qq_mail_status():
    return email_store.qq_status()

@app.post("/api/integrations/qq-mail/connect", dependencies=[Depends(require_auth)])
def connect_qq_mail(req: QQMailConnectRequest):
    if not req.email.lower().endswith("@qq.com"):
        raise HTTPException(status_code=400, detail="当前连接器只支持 QQ 邮箱地址")
    try:
        result = qq_mail.test_connection(req.email.strip(), req.authorization_code.strip())
    except Exception as exc:
        db.log_event("WARNING", "qq_mail_connection_failed", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=400, detail="QQ 邮箱连接失败：请确认已开启 IMAP/SMTP，并填写最新授权码") from exc
    email_store.save_qq(req.email.strip(), req.authorization_code.strip())
    db.log_event("INFO", "qq_mail_connected", "QQ Mail IMAP authorized", actor="admin")
    return {"ok": True, "message": "QQ 邮箱已连接", "message_count": result["message_count"]}

@app.post("/api/integrations/qq-mail/unread", dependencies=[Depends(require_auth)])
def qq_mail_unread():
    credentials = email_store.qq_credentials()
    if not credentials: raise HTTPException(status_code=400, detail="请先连接 QQ 邮箱")
    try:
        items = qq_mail.unread_headers(*credentials)
    except Exception as exc:
        db.log_event("WARNING", "qq_mail_sync_failed", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=502, detail="读取 QQ 邮箱失败，请检查授权码是否已失效") from exc
    db.log_event("INFO", "qq_mail_unread_synced", f"count={len(items)}", actor="admin")
    return {"items": items}

@app.post("/api/integrations/qq-mail/messages", dependencies=[Depends(require_auth)])
def qq_mail_messages():
    credentials = email_store.qq_credentials()
    if not credentials: raise HTTPException(status_code=400, detail="请先连接 QQ 邮箱")
    try:
        items = qq_mail.inbox_headers(*credentials)
    except Exception as exc:
        db.log_event("WARNING", "qq_mail_inbox_failed", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=502, detail="读取 QQ 邮箱失败，请检查授权码是否已失效") from exc
    return {"items": items}

@app.get("/api/integrations/qq-mail/messages/{message_id}", dependencies=[Depends(require_auth)])
def qq_mail_message_detail(message_id: str):
    credentials = email_store.qq_credentials()
    if not credentials: raise HTTPException(status_code=400, detail="请先连接 QQ 邮箱")
    try:
        return qq_mail.message_detail(*credentials, message_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        db.log_event("WARNING", "qq_mail_message_failed", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=502, detail="读取邮件正文失败") from exc

@app.post("/api/integrations/qq-mail/mark-read", dependencies=[Depends(require_auth)])
def qq_mail_mark_read(req: MailMarkReadRequest):
    credentials = email_store.qq_credentials()
    if not credentials: raise HTTPException(status_code=400, detail="请先连接 QQ 邮箱")
    try:
        count = qq_mail.mark_read(*credentials, req.ids)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        db.log_event("WARNING", "qq_mail_mark_read_failed", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=502, detail="标记已读失败，请稍后重试") from exc
    db.log_event("INFO", "qq_mail_mark_read", f"count={count}", actor="admin")
    return {"ok": True, "message": f"已标记 {count} 封邮件为已读"}

@app.post("/api/session", dependencies=[Depends(require_auth)])
def create_session(request: Request, response: Response):
    """Remember this trusted browser without exposing the admin token to JavaScript."""
    response.set_cookie(
        key=SESSION_COOKIE,
        value=settings.admin_token,
        max_age=SESSION_MAX_AGE,
        httponly=True,
        # Local development uses http://127.0.0.1; production HTTPS keeps Secure.
        secure=request.url.scheme == "https",
        samesite="strict",
        # Keep the trusted-browser session shared by agent.xdailab.com and
        # quant.xdailab.com, while leaving localhost cookies host-only.
        domain=".xdailab.com" if request.url.hostname and request.url.hostname.endswith(".xdailab.com") else None,
        path="/",
    )
    return {"ok": True, "expires_in_days": SESSION_DAYS}

@app.delete("/api/session")
def delete_session(request: Request, response: Response):
    # Match the Secure attribute used when creating the cookie. Otherwise an
    # HTTP localhost cookie cannot be removed by a Secure deletion cookie.
    response.delete_cookie(
        key=SESSION_COOKIE,
        path="/",
        secure=request.url.scheme == "https",
        httponly=True,
        samesite="strict",
        domain=".xdailab.com" if request.url.hostname and request.url.hostname.endswith(".xdailab.com") else None,
    )
    return {"ok": True}

@app.post("/api/chat", dependencies=[Depends(require_auth)])
def chat(req: ChatRequest):
    try:
        attachment_context, attachments = attachment_store.context(req.attachment_ids)
        image_data_urls = attachment_store.image_data_urls(req.attachment_ids)
        reply = run_agent(req.message, attachment_context=attachment_context, image_data_urls=image_data_urls)
        return {"reply": reply, "attachments": attachments}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        db.log_event("ERROR","chat_error",type(exc).__name__)
        raise HTTPException(status_code=503,detail=str(exc)[:500])

@app.post("/api/uploads", dependencies=[Depends(require_auth)])
def upload(req: UploadRequest):
    try:
        item = attachment_store.save(req.filename, req.content_base64)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.log_event("INFO", "attachment_uploaded", f"kind={item['kind']}, bytes={item['bytes']}", actor="admin")
    return item

@app.get("/api/memories", dependencies=[Depends(require_auth)])
def memories(q: str = ""):
    return {"items":db.search_memories(q)}

@app.post("/api/memories", dependencies=[Depends(require_auth)])
def add_memory(req: MemoryRequest):
    mid=db.save_memory(req.content)
    db.log_event("INFO","memory_saved_ui",f"id={mid}")
    return {"ok":True,"id":mid}

@app.get("/api/tasks", dependencies=[Depends(require_auth)])
def tasks(): return {"items":db.list_tasks()}

@app.get("/api/approvals", dependencies=[Depends(require_auth)])
def approvals(): return {"items":db.list_approvals()}

@app.post("/api/approvals/{approval_id}/decision", dependencies=[Depends(require_auth)])
def approval_decision(approval_id: int, req: ApprovalDecision):
    approval = db.get_pending_approval(approval_id)
    if not approval: raise HTTPException(status_code=409,detail="审批不存在或已处理")
    if req.decision == "approve" and approval["action_type"] == "send_qq_mail":
        credentials = email_store.qq_credentials()
        if not credentials: raise HTTPException(status_code=400, detail="QQ 邮箱尚未连接，不能发送")
        payload = approval["payload"]
        try:
            qq_mail.send_message(*credentials, payload["recipient"], payload["subject"], payload["body"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            db.log_event("ERROR", "qq_mail_send_failed", type(exc).__name__, actor="admin")
            raise HTTPException(status_code=502, detail="邮件发送失败；审批仍保留，可检查 QQ 授权码后重试") from exc
        ok=db.decide_approval(approval_id,"approved",req.note,"admin")
        if not ok: raise HTTPException(status_code=409,detail="审批已被处理")
        db.mark_approval_executed(approval_id)
        db.log_event("WARNING","qq_mail_sent",f"approval={approval_id}, recipient={payload['recipient']}",actor="admin")
        return {"ok":True,"message":"邮件已发送"}
    ok=db.decide_approval(approval_id,"approved" if req.decision=="approve" else "rejected",req.note,"admin")
    if not ok: raise HTTPException(status_code=409,detail="审批不存在或已处理")
    db.log_event("WARNING","approval_decided",f"id={approval_id}, decision={req.decision}",actor="admin")
    return {"ok":True,"message":"审批决定已记录。"}

@app.get("/api/logs", dependencies=[Depends(require_auth)])
def logs(): return {"items":db.get_logs()}

@app.post("/api/quant/scan", dependencies=[Depends(require_auth)])
def quant_scan(req: QuantScanRequest):
    try:
        result = market.scan_low_turnover_volume_breakout(**req.model_dump())
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    result = dict(result)
    result["history_id"] = db.save_quant_scan(req.model_dump(), result)
    db.log_event("INFO", "quant_scan", f"matches={result['count']}, universe={result['universe_count']}", actor="admin")
    return result

def _run_quant_job(job_id: str, params: dict):
    with quant_jobs_lock:
        quant_jobs[job_id].update(status="running", started_at=time.time())
    try:
        result = market.scan_low_turnover_volume_breakout(**params)
        result = dict(result)
        result["history_id"] = db.save_quant_scan(params, result)
        with quant_jobs_lock:
            quant_jobs[job_id].update(status="complete", result=result, finished_at=time.time())
        db.log_event("INFO", "quant_scan", f"matches={result['count']}, universe={result['universe_count']}", actor="admin")
    except Exception as exc:
        with quant_jobs_lock:
            quant_jobs[job_id].update(status="failed", error=str(exc)[:500], finished_at=time.time())
        db.log_event("ERROR", "quant_scan_failed", type(exc).__name__, actor="admin")

@app.post("/api/quant/scan/start", dependencies=[Depends(require_auth)])
def quant_scan_start(req: QuantScanRequest):
    params = req.model_dump()
    signature = tuple(sorted((key, value) for key, value in params.items() if key != "force"))
    with quant_jobs_lock:
        for existing_id, job in quant_jobs.items():
            if job.get("signature") == signature and job.get("status") in {"pending", "running"}:
                return {"job_id": existing_id, "status": job["status"], "reused": True}
        job_id = uuid.uuid4().hex
        quant_jobs[job_id] = {"status":"pending", "created_at":time.time(), "signature":signature, "result":None, "error":None}
        completed = sorted((item for item in quant_jobs.items() if item[1]["status"] in {"complete", "failed"}), key=lambda item:item[1].get("finished_at", 0), reverse=True)
        for old_id, _ in completed[20:]:
            quant_jobs.pop(old_id, None)
    threading.Thread(target=_run_quant_job, args=(job_id, params), daemon=True, name=f"quant-{job_id[:8]}").start()
    return {"job_id":job_id, "status":"pending", "reused":False}

@app.get("/api/quant/scan/job/{job_id}", dependencies=[Depends(require_auth)])
def quant_scan_job(job_id: str):
    with quant_jobs_lock:
        job = quant_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="扫描任务不存在或服务已重启")
        now = time.time()
        started = job.get("started_at", job["created_at"])
        return {"job_id":job_id, "status":job["status"], "elapsed_seconds":round(now-started, 1), "result":job.get("result"), "error":job.get("error")}

@app.get("/api/quant/kline/{symbol}", dependencies=[Depends(require_auth)])
def quant_kline(symbol: str, limit: int = 120):
    try:
        return market.get_daily_kline(symbol, limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/intraday/{symbol}", dependencies=[Depends(require_auth)])
def quant_intraday(symbol: str, period: int = 1, limit: int = 240):
    try:
        return market.get_intraday_kline(symbol, period, limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/heatmap", dependencies=[Depends(require_auth)])
def quant_heatmap():
    try:
        return market.market_heatmap()
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/live", dependencies=[Depends(require_auth)])
def quant_live(symbols: str = ""):
    codes = [code.strip() for code in symbols.split(",") if code.strip()] if symbols else None
    if codes and (len(codes) > 300 or any(not code.isdigit() or len(code) != 6 for code in codes)):
        raise HTTPException(status_code=400, detail="股票代码列表不正确")
    try:
        return market.live_snapshot(codes)
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/indexes", dependencies=[Depends(require_auth)])
def quant_indexes():
    try:
        return market.index_snapshot()
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/depth/{symbol}", dependencies=[Depends(require_auth)])
def quant_depth(symbol: str):
    try:
        return market.depth_quote(symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/live-stream", dependencies=[Depends(require_auth)])
def quant_live_stream(symbols: str = "", interval: int = 15):
    codes = [code.strip() for code in symbols.split(",") if code.strip()]
    if not codes or len(codes) > 100 or any(not code.isdigit() or len(code) != 6 for code in codes):
        raise HTTPException(status_code=400, detail="实时推送必须提供 1～100 个六位股票代码")
    interval = max(5, min(int(interval), 60))
    def events():
        while True:
            try:
                payload = market.live_snapshot(codes)
                yield "event: quotes\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
            except Exception as exc:
                yield "event: error\ndata: " + json.dumps({"detail": str(exc)}, ensure_ascii=False) + "\n\n"
            time.sleep(interval)
    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

@app.get("/api/quant/layout/{name}", dependencies=[Depends(require_auth)])
def quant_layout_get(name: str):
    layout = db.get_quant_layout(name)
    return layout or {"name": name, "layout": "", "updated_at": None}

@app.put("/api/quant/layout/{name}", dependencies=[Depends(require_auth)])
def quant_layout_put(name: str, req: QuantLayoutRequest):
    db.save_quant_layout(name, req.layout)
    return {"ok": True, "name": name}

@app.get("/api/quant/watchlist", dependencies=[Depends(require_auth)])
def quant_watchlist():
    items = db.list_quant_watch()
    try:
        quotes = market.quote_symbols([item["symbol"] for item in items])
    except market.MarketDataError:
        quotes = {}
    return {"items": [{**item, **quotes.get(item["symbol"], {})} for item in items],
            "source": "腾讯公开行情（非QMT）"}

@app.put("/api/quant/watchlist/{symbol}", dependencies=[Depends(require_auth)])
def quant_watchlist_put(symbol: str, req: QuantWatchRequest):
    if symbol != req.symbol:
        raise HTTPException(status_code=400, detail="路径股票代码与内容不一致")
    db.upsert_quant_watch(req.symbol, req.name, req.sector, req.note)
    return {"ok": True, "symbol": req.symbol}

@app.delete("/api/quant/watchlist/{symbol}", dependencies=[Depends(require_auth)])
def quant_watchlist_delete(symbol: str):
    if not db.delete_quant_watch(symbol):
        raise HTTPException(status_code=404, detail="自选股不存在")
    return {"ok": True}

@app.get("/api/quant/fund-flow", dependencies=[Depends(require_auth)])
def quant_fund_flow():
    try:
        return market.fund_flow_snapshot()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/sentiment", dependencies=[Depends(require_auth)])
def quant_sentiment(refresh: bool = False, scope: str = "all"):
    try:
        current = market.market_sentiment(force=refresh, scope=scope)
        db.save_sentiment_snapshot(current)
        return {"current": current, "history": db.list_sentiment_snapshots()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/holdings", dependencies=[Depends(require_auth)])
def quant_holdings():
    holdings = db.list_quant_holdings()
    try:
        quotes = market.quote_symbols([item["symbol"] for item in holdings])
    except market.MarketDataError:
        quotes = {}
    items = []
    for item in holdings:
        quote = quotes.get(item["symbol"], {})
        price = float(quote.get("price") or 0)
        quantity = int(item["quantity"])
        cost = float(item["cost"])
        profit = (price - cost) * quantity if price and cost else 0
        items.append({**item, **quote, "market_value": round(price * quantity, 2),
                      "profit": round(profit, 2), "profit_pct": round((price / cost - 1) * 100, 2) if price and cost else 0})
    return {"items": items, "qmt_connected": False, "notice": "当前持仓由截图或手工记录；接入QMT后可自动同步。"}

@app.get("/api/quant/shadow/preview", dependencies=[Depends(require_auth)])
def quant_shadow_preview():
    """Return a read-only shadow baseline from confirmed holdings and live quotes.

    This endpoint deliberately does not write holdings/executions and never calls a
    broker.  Missing quotes remain unavailable instead of becoming a fabricated
    buy/sell signal; the prediction page can use the snapshot as an auditable input.
    """
    holdings = db.list_quant_holdings()
    if not holdings:
        return {"items": [], "source": "暂无已确认持仓", "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                "notice": "请先录入或确认持仓；影子基线不会读取暗黑模拟盘。"}
    codes = [str(row["symbol"]).split(".", 1)[0] for row in holdings]
    quotes: dict = {}
    source = "行情不可用"
    try:
        tickflow = market.get_tickflow_portfolio("portfolio-quotes", {"symbols": ",".join(_qualified_symbol(row["symbol"]) for row in holdings)})
        quotes = {str(item.get("symbol", "")).upper(): item for item in (tickflow.get("items") or [])}
        source = str(tickflow.get("source") or "TickFlow")
    except Exception:
        try:
            quotes = market.quote_symbols(codes)
            source = "公开实时行情（TickFlow不可用时的降级源）"
        except market.MarketDataError:
            quotes = {}
    items = []
    for holding, code in zip(holdings, codes):
        qualified = _qualified_symbol(holding["symbol"])
        quote = quotes.get(qualified) or quotes.get(qualified.replace(".SH", ".SS")) or quotes.get(code) or {}
        price = quote.get("price")
        try:
            price = float(price) if price is not None else None
        except (TypeError, ValueError):
            price = None
        quantity = int(holding["quantity"])
        cost = float(holding["cost"])
        items.append({
            "symbol": qualified, "name": holding["name"], "quantity": quantity,
            "cost": cost, "price": price, "market_value": round(quantity * price, 2) if price is not None else None,
            "unrealized_pnl": round((price - cost) * quantity, 2) if price is not None and cost else None,
            "unrealized_pnl_pct": round((price / cost - 1) * 100, 2) if price is not None and cost else None,
            "action": "观察（未生成交易信号）" if price is not None else "不可评估",
            "data_ok": price is not None,
            "reason": "仅作为持仓影子模拟的实时基线；操作建议必须经过多周期、板块和风险规则。" if price is not None else "缺少可核验实时价格，禁止生成影子动作。",
        })
    return {"items": items, "source": source, "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "notice": "只读影子基线：不连接券商、不修改真实持仓、不执行交易。"}


_INITIAL_MONITOR = (
    ("159558.SZ", "半导体设备ETF易方达"),
    ("588080.SH", "科创50ETF易方达"),
    ("159246.SZ", "创业板人工智能ETF富国"),
    ("510210.SH", "上证指数ETF富国"),
    ("000938.SZ", "紫光股份"),
    ("515880.SH", "通信ETF国泰"),
    ("600939.SH", "重庆建工"),
)


def _qualified_symbol(value: str) -> str:
    value = value.strip().upper().replace(".SS", ".SH")
    if re.fullmatch(r"\d{6}", value):
        # 159xxx ETFs and the common 0xxxxxx Shanghai indices are the two
        # important exceptions to the old first-digit heuristic.
        sh_indices = {"000001", "000016", "000300", "000688", "000905", "000852"}
        if value.startswith("159"):
            value += ".SZ"
        elif value in sh_indices or value.startswith(("5", "6")):
            value += ".SH"
        else:
            value += ".SZ"
    if not re.fullmatch(r"\d{6}\.(SH|SZ|BJ)", value):
        raise HTTPException(status_code=400, detail="证券代码格式错误")
    return value


@app.get("/api/quant/portfolio/snapshot", dependencies=[Depends(require_auth)])
def quant_portfolio_snapshot():
    recorded = {_qualified_symbol(row["symbol"]): row for row in db.list_quant_holdings()}
    monitored = dict(_INITIAL_MONITOR)
    for symbol, row in recorded.items():
        monitored.setdefault(symbol, row["name"])
    try:
        market_data = market.get_tickflow_portfolio("portfolio-quotes", {"symbols": ",".join(monitored)})
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    quotes = {row["symbol"]: row for row in market_data.get("items", [])}
    items = []
    for symbol, expected_name in monitored.items():
        quote = quotes.get(symbol, {})
        holding = recorded.get(symbol)
        quantity = int(holding["quantity"]) if holding else None
        cost = float(holding["cost"]) if holding else None
        price = quote.get("price")
        prev = quote.get("prev_close")
        items.append({
            "symbol": symbol, "name": quote.get("name") or expected_name,
            "name_verified": bool(quote.get("name")), "holding_source": holding["source"] if holding else None,
            "is_recorded_holding": holding is not None,
            "quantity": quantity, "available_quantity": holding["available_quantity"] if holding else None,
            "cost": cost, "price": price, "prev_close": prev,
            "change_pct": round((price / prev - 1) * 100, 2) if price and prev else None,
            "high": quote.get("high"), "low": quote.get("low"),
            "volume": quote.get("volume"), "amount": quote.get("amount"),
            "market_value": round(quantity * price, 2) if quantity is not None and price else None,
            "today_pnl_estimate": round(quantity * (price-prev), 2) if quantity is not None and price and prev else None,
            "unrealized_pnl_estimate": round(quantity * (price-cost), 2) if quantity is not None and price and cost else None,
            "market_timestamp": quote.get("timestamp"),
            "board": portfolio_monitor.board_meta(symbol),
        })
    valued = [row for row in items if row["market_value"] is not None]
    return {"source": market_data.get("source"), "items": items,
            "account": {"source": "未连接券商账户", "total_assets": None, "cash_available": None,
                        "position_ratio": None, "market_value_recorded": round(sum(row["market_value"] for row in valued), 2) if valued else None,
                        "today_pnl_estimate": round(sum(row["today_pnl_estimate"] or 0 for row in valued), 2) if valued else None,
                        "total_pnl_estimate": round(sum(row["unrealized_pnl_estimate"] or 0 for row in valued), 2) if valued else None},
            "notice": "七只是初始监控标的，并非已验证持仓；持仓库按录入/导入动态显示。未接入国金账户时不显示实时账户资产。"}


def _observer_sector_name(row: dict) -> str:
    value = str(row.get("sector") or "").strip()
    name = str(row.get("name") or "")
    if value and value not in {"待绑定", "其他"}:
        return value
    if any(token in name for token in ("半导体", "芯片", "紫光")):
        return "半导体芯片"
    if "通信" in name:
        return "AI算力硬件"
    if any(token in name for token in ("人工智能", "AI")):
        return "AI算力硬件"
    return sector_for_name(name)


def _observer_phase() -> str:
    from zoneinfo import ZoneInfo
    now = datetime.now(ZoneInfo("Asia/Shanghai"))
    minute = now.hour * 60 + now.minute
    if minute < 9 * 60 + 30:
        return "盘前"
    if minute < 11 * 60 + 30:
        return "早盘"
    if minute < 13 * 60:
        return "午间"
    if minute < 14 * 60 + 30:
        return "午后"
    if minute <= 15 * 60 + 10:
        return "尾盘"
    return "收盘"


@app.get("/api/quant/sector-observer", dependencies=[Depends(require_auth)])
def quant_sector_observer(limit: int = 120):
    """Real-time sector rotation monitor tied to recorded holdings.

    The endpoint records at most one snapshot per trading day and phase.  It
    only stores the returned live quotes; it never infers sector performance
    from a stock chart and never places orders.
    """
    holdings = db.list_quant_holdings()
    holding_sectors = sorted({_observer_sector_name(row) for row in holdings})
    # These are the user's stated hard-tech focus anchors, plus any sector
    # inferred from an explicitly recorded holding.  Other sectors remain
    # available through the existing sector page and are not silently mixed in.
    focus = ["半导体芯片", "AI算力硬件", "服务器液冷", "消费电子", "通信设备", "创新药"]
    sectors = list(dict.fromkeys([*holding_sectors, *focus]))
    live = []
    errors = []
    for sector in sectors[:12]:
        try:
            data = market.sector_stocks(sector)
            items = data.get("items") or []
            changes = [float(item.get("pct")) for item in items if item.get("pct") is not None]
            if not changes:
                continue
            live.append({
                "sector": sector,
                "avg_pct": round(sum(changes) / len(changes), 2),
                "up": sum(1 for value in changes if value > 0),
                "down": sum(1 for value in changes if value < 0),
                "count": len(changes),
                "holding_related": sector in holding_sectors,
                "members": sorted(items, key=lambda item: float(item.get("pct") or -999), reverse=True)[:6],
                "source": data.get("source") or "未标注",
                "generated_at": data.get("generated_at"),
            })
        except (ValueError, market.MarketDataError, TypeError) as exc:
            errors.append(f"{sector}: {type(exc).__name__}")
    live.sort(key=lambda item: item["avg_pct"], reverse=True)
    current_market = market.market_sentiment(scope="all")
    phase = _observer_phase()
    trade_date = str(current_market.get("trade_date") or datetime.now().date().isoformat())
    top = live[0] if live else None
    holding_live = [item for item in live if item["holding_related"]]
    holding_top = max(holding_live, key=lambda item: item["avg_pct"], default=None)
    advice = "等待真实板块快照"
    tone = "warning"
    if holding_top and top and holding_top["sector"] == top["sector"] and holding_top["avg_pct"] >= 0:
        advice, tone = "持仓主线占优：以持有为主，回落到支撑再评估反T", "bull"
    elif holding_top and holding_top["avg_pct"] < 0:
        advice, tone = "持仓板块弱于观察池：优先防守，反弹到压力位再考虑高抛低吸", "bear"
    elif live:
        advice, tone = "强势板块尚未与持仓同步：观察扩散，不追单一龙头", "warning"
    payload = {
        "trade_date": trade_date, "phase": phase, "market": current_market,
        "sectors": live, "holding_sectors": holding_sectors,
        "top_sector": top, "holding_top": holding_top,
        "advice": advice, "tone": tone,
        "source": "；".join(sorted({str(item.get("source")) for item in live if item.get("source")})) or "不可用",
        "errors": errors,
        "notice": "板块成员当前来自已配置板块行情接口；样本不足或接口不可用时不补造数据。",
    }
    db.save_sector_observer_snapshot(trade_date, phase, payload)
    history = db.list_sector_observer_snapshots(limit=limit)
    close_rows = [row for row in history if row.get("phase") in {"尾盘", "收盘"}]
    holding_positive = sum(1 for row in close_rows if float((row.get("payload") or {}).get("holding_top", {}).get("avg_pct") or 0) > 0)
    return {"current": payload, "history": history, "stats": {
        "close_samples": len(close_rows),
        "holding_sector_positive_closes": holding_positive,
        "holding_sector_positive_rate": round(holding_positive / len(close_rows) * 100, 1) if close_rows else None,
    }}


@app.get("/api/quant/terminal/history", dependencies=[Depends(require_auth)])
def quant_terminal_history(trade_date: str):
    try:
        return terminal_ledger.history(trade_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="交易日期格式不正确") from exc


@app.get("/api/quant/terminal/replay", dependencies=[Depends(require_auth)])
def quant_terminal_replay(trade_date: str, hindsight_quantity: int | None = None):
    if hindsight_quantity is not None and not 1 <= hindsight_quantity <= 100_000_000:
        raise HTTPException(status_code=400, detail="理论模拟数量必须在 1 到 100000000 之间")
    try:
        ledger = terminal_ledger.history(trade_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="交易日期格式不正确") from exc
    minute_data = {}
    for symbol in sorted({row["symbol"] for row in ledger["trades"]}):
        try:
            minute_data[symbol] = market.get_tickflow_portfolio(
                "portfolio-minute", {"symbol": symbol, "trade_date": trade_date})
        except market.MarketDataError as exc:
            minute_data[symbol] = {"source": "数据源未取得", "rows": [], "error": str(exc)}
    return terminal_ledger.replay_analysis(ledger, minute_data, hindsight_quantity=hindsight_quantity)


@app.post("/api/quant/terminal/trades", dependencies=[Depends(require_auth)])
def quant_terminal_add_trade(req: QuantTradeUpdate):
    try:
        trade, inserted = terminal_ledger.add_trade(
            trade_date=req.trade_date, trade_time=req.trade_time, symbol=req.symbol,
            side=req.side, quantity=req.quantity, price=req.price,
            source="manual_unverified", external_id=req.external_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    db.log_event("info", "quant_trade_manual_recorded", f"{trade['trade_date']} {trade['symbol']} {trade['fingerprint'][:12]}")
    return {"trade": trade, "inserted": inserted, "notice": "手工记录，未与券商成交核对"}

@app.post("/api/quant/predictions", dependencies=[Depends(require_auth)])
def quant_prediction_create(req: QuantPredictionSnapshotRequest):
    cutoff_dt = _prediction_datetime(req.cutoff_at)
    if cutoff_dt is None:
        raise HTTPException(status_code=400, detail="预测截点格式无效")
    if cutoff_dt > datetime.now().astimezone().replace(microsecond=0):
        raise HTTPException(status_code=400, detail="预测截点不能晚于服务端当前时间；未来时间只能作为预测周期")
    prediction_id = db.save_quant_prediction(**req.model_dump())
    return {"ok": True, "id": prediction_id, "status": "待复盘", "notice": "预测快照已保存；只使用截止时间前的数据进行复盘。"}

@app.get("/api/quant/predictions", dependencies=[Depends(require_auth)])
def quant_prediction_list(limit: int = 2000, target_kind: str | None = None, target_key: str | None = None):
    return {"items": db.list_quant_predictions(limit, target_kind, target_key)}

@app.get("/api/quant/predictions/summary", dependencies=[Depends(require_auth)])
def quant_prediction_summary():
    return db.quant_prediction_summary()

@app.post("/api/quant/prediction-context", dependencies=[Depends(require_auth)])
def quant_prediction_context(req: QuantPredictionContextRequest):
    """Freeze only information that was available at the requested cutoff.

    This endpoint deliberately returns unavailable for free-form board names
    unless a matching historical snapshot exists; it never substitutes today's
    quote for a historical value.
    """
    cutoff_dt = _prediction_datetime(req.cutoff_at)
    if cutoff_dt is None:
        raise HTTPException(status_code=400, detail="预测截点格式无效")
    # 历史截点研究不能把尚未发生的时间当成已经可取得的数据边界。
    # 允许极小的时钟误差，但拒绝明显晚于服务端当前时间的截点，避免
    # 误把当前行情、新闻和复盘样本包装成“历史上下文”。
    now_dt = datetime.now().astimezone()
    if cutoff_dt > now_dt.replace(microsecond=0):
        raise HTTPException(status_code=400, detail="预测截点不能晚于服务端当前时间；未来时间只能作为预测周期，不能作为历史输入截点")
    cutoff_date = cutoff_dt.date().isoformat()
    code_match = re.search(r"(?<!\d)(\d{6})(?:\.(?:SH|SZ|BJ|SS))?", req.target_key.upper())
    bars: list[dict] = []
    source = "unavailable"
    warnings: list[str] = []
    if code_match and req.target_kind in {"stock", "etf", "index"}:
        code = code_match.group(1)
        try:
            history = market.get_daily_kline(code, 260)
            bars = [bar for bar in history.get("bars", []) if str(bar.get("date", ""))[:10] <= cutoff_date][-60:]
            source = "公开历史日K（截点过滤）" if bars else "unavailable"
        except (market.MarketDataError, ValueError, TypeError, KeyError):
            warnings.append("历史日K接口不可用")
        if cutoff_date == datetime.now().astimezone().date().isoformat() and req.target_kind in {"stock", "etf"}:
            try:
                intraday = market.get_intraday_kline(code, 1, 1000, cutoff_date)
                cutoff_naive = cutoff_dt.replace(tzinfo=None).isoformat()
                intraday_bars = [row for row in intraday.get("bars", [])
                                 if str(row.get("date", "")).replace(" ", "T", 1) <= cutoff_naive]
                if intraday_bars:
                    bars = intraday_bars[-120:]
                    source = "公开历史分时（截点过滤）"
            except (market.MarketDataError, ValueError, TypeError, KeyError):
                warnings.append("截点分时不可用，已保留日K")
    else:
        warnings.append("自由板块名称没有可验证的历史成分数据，未用当前数据替代")
    sentiment = [row for row in db.list_sentiment_snapshots(500) if str(row.get("trade_date", "")) <= cutoff_date]
    learning_history = []
    for row in db.list_quant_predictions(5000):
        if row.get("status") != "已复盘" or not row.get("actual_result"):
            continue
        row_cutoff = str(row.get("cutoff_at") or "").replace("Z", "+00:00")
        try:
            row_cutoff_dt = datetime.fromisoformat(row_cutoff)
        except ValueError:
            continue
        if row_cutoff_dt <= cutoff_dt:
            learning_history.append({
                "target_kind": row.get("target_kind"), "target_key": row.get("target_key"),
                "cutoff_at": row.get("cutoff_at"), "horizon": row.get("horizon"),
                "prediction": row.get("prediction"), "actual_result": row.get("actual_result"),
            })
    learning_history = learning_history[:100]
    news: list[dict] = []
    with db.session() as connection:
        rows = connection.execute(
            "SELECT title,source,published_at FROM quant_news_items "
            "ORDER BY published_at DESC LIMIT 500"
        ).fetchall()
    # SQL string ordering is unsafe when rows mix a space separator, ``T`` and
    # timezone offsets. Parse first, then apply the actual historical cutoff.
    news_rows = []
    for row in rows:
        published_at = _prediction_datetime(row["published_at"], cutoff_dt.tzinfo)
        if published_at is not None and published_at <= cutoff_dt:
            news_rows.append((published_at, dict(row)))
    news = [item for _, item in sorted(news_rows, key=lambda item: item[0], reverse=True)[:100]]
    return {
        "target_kind": req.target_kind, "target_key": req.target_key, "cutoff_at": req.cutoff_at,
        "cutoff_at_normalized": cutoff_dt.isoformat(), "server_time": now_dt.isoformat(),
        "source": source, "bars": bars, "sentiment": sentiment[-30:], "news": news,
        "learning_history": learning_history,
        "warnings": warnings, "future_data_excluded": True,
        "notice": "仅返回不晚于预测截点的已存数据；缺失项保持不可用，不回填当前行情。已复盘样本仅用于同一截点之前的研究参考。",
    }

@app.get("/api/quant/predictions/{prediction_id}", dependencies=[Depends(require_auth)])
def quant_prediction_detail(prediction_id: int):
    item = db.get_quant_prediction(prediction_id)
    if not item:
        raise HTTPException(status_code=404, detail="预测快照不存在")
    return item

@app.post("/api/quant/predictions/{prediction_id}/review", dependencies=[Depends(require_auth)])
def quant_prediction_review(prediction_id: int, req: QuantPredictionReviewRequest):
    if not db.review_quant_prediction(prediction_id, req.actual_result):
        raise HTTPException(status_code=404, detail="预测不存在或已经复盘")
    return {"ok": True, "id": prediction_id, "status": "已复盘"}

@app.post("/api/quant/executions", dependencies=[Depends(require_auth)])
def quant_execution_create(req: QuantExecutionRecordRequest):
    if req.line_type == "real" and not req.verified:
        # 真实操作允许先录入, 但必须保留未核验状态, 不当作已成交事实。
        pass
    record_id = db.save_quant_execution(**req.model_dump())
    return {"ok": True, "id": record_id, "line_type": req.line_type, "verified": req.verified}

@app.post("/api/quant/shadow/sync", dependencies=[Depends(require_auth)])
def quant_shadow_sync(req: QuantShadowSyncRequest):
    """Idempotently record one decision-page observation in the shadow line.

    This is research-only.  The server fixes the line type/source and never
    forwards the payload to QMT, PTrade, a broker, or an order endpoint.
    """
    existing = db.find_quant_execution(
        line_type="shadow", symbol=req.symbol, side=req.side,
        decision_at=req.decision_at, source="decision-guide-auto-shadow",
    )
    if existing:
        return {"ok": True, "created": False, "id": existing["id"], "line_type": "shadow"}
    record_id = db.save_quant_execution(
        line_type="shadow", prediction_id=req.prediction_id, symbol=req.symbol,
        side=req.side, quantity=req.quantity, decision_at=req.decision_at,
        execution_at=None, price=req.price, fee=None, slippage_bps=None,
        source="decision-guide-auto-shadow", verified=False,
        note=req.note or "决策页自动影子观察；仅模拟，不自动下单",
    )
    return {"ok": True, "created": True, "id": record_id, "line_type": "shadow"}

@app.get("/api/quant/executions", dependencies=[Depends(require_auth)])
def quant_execution_list(limit: int = 2000, line_type: str | None = None, symbol: str | None = None):
    return {"items": db.list_quant_executions(limit, line_type, symbol)}

@app.get("/api/quant/executions/summary", dependencies=[Depends(require_auth)])
def quant_execution_summary():
    return db.quant_execution_summary()

@app.post("/api/quant/executions/{execution_id}/review", dependencies=[Depends(require_auth)])
def quant_execution_review(execution_id: int, req: QuantExecutionReviewRequest):
    outcome = req.model_dump()
    if not db.review_quant_execution(execution_id, outcome):
        raise HTTPException(status_code=404, detail="执行记录不存在或已经复盘")
    return {"ok": True, "id": execution_id, "status": "已复盘"}


@app.get("/api/quant/portfolio/minute/{symbol}", dependencies=[Depends(require_auth)])
def quant_portfolio_minute(symbol: str, trade_date: str | None = None):
    qualified = _qualified_symbol(symbol)
    params = {"symbol": qualified}
    if trade_date:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", trade_date):
            raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD")
        params["trade_date"] = trade_date
    try:
        return market.get_tickflow_portfolio("portfolio-minute", params)
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/quant/portfolio/minute-batch", dependencies=[Depends(require_auth)])
def quant_portfolio_minute_batch(trade_date: str | None = None):
    if trade_date and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", trade_date):
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD")
    monitored = list(dict(_INITIAL_MONITOR))
    for row in db.list_quant_holdings():
        symbol = _qualified_symbol(row["symbol"])
        if symbol not in monitored:
            monitored.append(symbol)
    if len(monitored) > 100:
        raise HTTPException(status_code=400, detail="单次最多 100 个标的")
    params = {"symbols": ",".join(monitored)}
    if trade_date:
        params["trade_date"] = trade_date
    try:
        return market.get_tickflow_portfolio("portfolio-minute-batch", params)
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/quant/portfolio/board/{symbol}", dependencies=[Depends(require_auth)])
def quant_portfolio_board(symbol: str, trade_date: str | None = None):
    if trade_date and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", trade_date):
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD")
    try:
        return portfolio_monitor.get_board(_qualified_symbol(symbol), trade_date)
    except (market.MarketDataError, httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail="板块行情暂不可用") from exc

@app.get("/api/quant/news", dependencies=[Depends(require_auth)])
def quant_market_news(interval: int = 5, symbol: str = "", name: str = ""):
    if len(symbol) > 32 or len(name) > 80:
        raise HTTPException(status_code=400, detail="个股代码或名称过长")
    return quant_news.headlines(db.list_quant_holdings(), interval, symbol, name)

@app.get("/api/quant/news/reviews", dependencies=[Depends(require_auth)])
def quant_news_reviews(url: str | None = None, limit: int = 200):
    return {"items": db.list_quant_news_reviews(url=url, limit=limit)}

@app.post("/api/quant/news/reviews", dependencies=[Depends(require_auth)])
def quant_news_review_create(req: QuantNewsReviewRequest):
    try:
        review_id = db.save_quant_news_review(**req.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"ok": True, "id": review_id}

@app.get("/api/quant/quotes", dependencies=[Depends(require_auth)])
def quant_quotes(symbols: str):
    codes = list(dict.fromkeys(code.strip() for code in symbols.split(",") if code.strip()))
    if not codes or len(codes) > 300 or any(not code.isdigit() or len(code) != 6 for code in codes):
        raise HTTPException(status_code=400, detail="股票代码列表不正确")
    try:
        quotes = market.quote_symbols(codes)
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"items": list(quotes.values()), "source": "腾讯公开行情（非QMT）"}

@app.put("/api/quant/holdings/{symbol}", dependencies=[Depends(require_auth)])
def quant_holding_upsert(symbol: str, req: QuantHoldingUpdate):
    if symbol != req.symbol:
        raise HTTPException(status_code=400, detail="路径股票代码与内容不一致")
    sector = req.sector or sector_for_name(req.name)
    db.upsert_quant_holding(req.symbol, req.name, req.quantity, req.cost, sector, req.available_quantity, req.source)
    return {"ok": True, "symbol": req.symbol, "sector": sector}

@app.delete("/api/quant/holdings/{symbol}", dependencies=[Depends(require_auth)])
def quant_holding_delete(symbol: str):
    if not db.delete_quant_holding(symbol):
        raise HTTPException(status_code=404, detail="持仓不存在")
    return {"ok": True}

@app.get("/api/quant/sector/{sector_name}", dependencies=[Depends(require_auth)])
def quant_sector_stocks(sector_name: str):
    try:
        return market.sector_stocks(sector_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except market.MarketDataError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

@app.get("/api/quant/history", dependencies=[Depends(require_auth)])
def quant_history(limit: int = 100):
    return {"items": db.list_quant_scans(limit)}

@app.get("/api/quant/history/{scan_id}", dependencies=[Depends(require_auth)])
def quant_history_detail(scan_id: int):
    item = db.get_quant_scan(scan_id)
    if not item:
        raise HTTPException(status_code=404, detail="历史筛选不存在")
    return item

@app.post("/api/quant/recommendation-snapshots", dependencies=[Depends(require_auth)])
def quant_recommendation_snapshot(req: QuantRecommendationSnapshotRequest):
    """Persist a research-only recommendation snapshot; it never creates an order."""
    if len(req.symbols) != len(req.payload):
        raise HTTPException(status_code=400, detail="候选代码与候选内容数量不一致")
    normalized_symbols = [re.sub(r"\D", "", str(symbol)) for symbol in req.symbols]
    if len(set(normalized_symbols)) != len(normalized_symbols):
        raise HTTPException(status_code=400, detail="最终推荐不能包含重复标的")
    if any(not re.fullmatch(r"\d{6}", str(symbol)) for symbol in req.symbols):
        raise HTTPException(status_code=400, detail="候选代码格式不正确")
    payload_symbols = [re.sub(r"\D", "", str(item.get("symbol", ""))) for item in req.payload]
    if payload_symbols != normalized_symbols:
        raise HTTPException(status_code=400, detail="候选代码与候选内容顺序或标的范围不一致")
    snapshot_id = db.save_quant_recommendation_snapshot(
        scan_id=req.scan_id, recommendation_slot=req.recommendation_slot, period=req.period, valid_until=req.valid_until,
        generated_at=req.generated_at, data_source=req.data_source,
        symbols=req.symbols, payload=req.payload,
    )
    db.log_event("INFO", "quant_recommendation_snapshot", f"id={snapshot_id}, count={len(req.symbols)}", actor="admin")
    return {"ok": True, "id": snapshot_id, "status": "待复盘"}

@app.get("/api/quant/research-pool", dependencies=[Depends(require_auth)])
def quant_research_pool(query: str = ""):
    return {"items": db.list_quant_research_pool(query)}

@app.put("/api/quant/research-pool", dependencies=[Depends(require_auth)])
def quant_research_pool_upsert(req: QuantResearchPoolItem):
    db.upsert_quant_research_pool(**req.model_dump())
    return {"ok": True, "item": next((x for x in db.list_quant_research_pool(req.symbol) if x["symbol"] == req.symbol), None)}

def _research_header(value: str) -> str:
    return re.sub(r"[\s_\-（）()：:]+", "", str(value or "").strip().lower())

def _research_rows_from_xlsx(raw: bytes) -> list[list[str]]:
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main", "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
            shared = ["".join(node.itertext()) for node in root.findall("m:si", ns)]
        sheet_names = [name for name in archive.namelist() if name.startswith("xl/worksheets/sheet") and name.endswith(".xml")]
        if not sheet_names:
            raise ValueError("XLSX 中没有可读取的工作表")
        root = ET.fromstring(archive.read(sorted(sheet_names)[0]))
        rows: list[list[str]] = []
        for row in root.findall(".//m:sheetData/m:row", ns):
            values: list[str] = []
            for cell in row.findall("m:c", ns):
                cell_type = cell.attrib.get("t", "")
                value_node = cell.find("m:v", ns)
                inline_node = cell.find("m:is", ns)
                value = ""
                if inline_node is not None:
                    value = "".join(inline_node.itertext())
                elif value_node is not None:
                    value = value_node.text or ""
                    if cell_type == "s" and value.isdigit() and int(value) < len(shared):
                        value = shared[int(value)]
                values.append(value.strip())
            rows.append(values)
        return rows

def _research_import_rows(filename: str, raw: bytes) -> list[list[str]]:
    suffix = Path(filename).suffix.lower()
    if suffix == ".xlsx":
        return _research_rows_from_xlsx(raw)
    if suffix not in {".csv", ".tsv"}:
        raise ValueError("仅支持 .xlsx、.csv、.tsv 文件")
    text = raw.decode("utf-8-sig", errors="replace")
    dialect = "excel-tab" if suffix == ".tsv" else "excel"
    return [list(row) for row in csv.reader(io.StringIO(text), dialect=dialect)]

@app.post("/api/quant/research-pool/import", dependencies=[Depends(require_auth)])
def quant_research_pool_import(req: QuantResearchPoolImportRequest):
    try:
        raw = base64.b64decode(req.content_base64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="文件内容不是有效的 Base64") from exc
    if len(raw) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="导入文件不能超过 10MB")
    try:
        rows = _research_import_rows(req.filename, raw)
    except (ValueError, zipfile.BadZipFile, ET.ParseError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not rows:
        raise HTTPException(status_code=400, detail="文件没有数据")
    aliases = {
        "symbol": {"symbol", "code", "证券代码", "股票代码", "代码"},
        "name": {"name", "stockname", "名称", "证券名称", "股票名称"},
        "theme": {"theme", "sector", "题材", "概念", "板块"},
        "sub_theme": {"subtheme", "细分方向", "细分题材", "细分"},
        "role": {"role", "角色"},
        "logic": {"logic", "逻辑", "备注", "理由"},
        "evidence_source": {"evidencesource", "证据来源", "来源"},
        "focus_level": {"focuslevel", "关注级别", "关注"},
    }
    headers = [_research_header(x) for x in rows[0]]
    fields = {field: next((i for i, header in enumerate(headers) if header in {_research_header(a) for a in values}), None) for field, values in aliases.items()}
    if fields["symbol"] is None or fields["name"] is None:
        raise HTTPException(status_code=400, detail="首行必须包含代码和名称列（支持：代码/证券代码、名称/证券名称）")
    imported = updated = 0
    errors: list[dict] = []
    for row_number, row in enumerate(rows[1:], start=2):
        def cell(field: str) -> str:
            index = fields[field]
            return str(row[index]).strip() if index is not None and index < len(row) else ""
        symbol = re.sub(r"\.(SH|SZ|BJ|SS)$", "", cell("symbol").upper())
        name = cell("name")
        if not re.fullmatch(r"\d{6}", symbol) or not name:
            if any(str(x).strip() for x in row):
                errors.append({"row": row_number, "message": "代码必须是六位数字且名称不能为空"})
            continue
        role = cell("role") or "观察"
        focus = cell("focus_level") or "普通"
        if role not in {"龙头", "跟随", "观察"}: role = "观察"
        if focus not in {"重点", "普通", "暂缓"}: focus = "普通"
        existed = any(item["symbol"] == symbol for item in db.list_quant_research_pool(symbol))
        db.upsert_quant_research_pool(symbol=symbol, name=name, theme=cell("theme"), sub_theme=cell("sub_theme"), role=role, logic=cell("logic"), evidence_source=cell("evidence_source"), focus_level=focus)
        updated += int(existed)
        imported += int(not existed)
    return {"ok": True, "filename": req.filename, "imported": imported, "updated": updated, "errors": errors[:100]}

@app.delete("/api/quant/research-pool/{symbol}", dependencies=[Depends(require_auth)])
def quant_research_pool_delete(symbol: str):
    if not re.fullmatch(r"\d{6}", symbol):
        raise HTTPException(status_code=400, detail="股票代码格式不正确")
    if not db.delete_quant_research_pool(symbol):
        raise HTTPException(status_code=404, detail="股票池中不存在该标的")
    return {"ok": True, "symbol": symbol}

@app.get("/api/quant/recommendation-snapshots", dependencies=[Depends(require_auth)])
def quant_recommendation_snapshots(limit: int = 2000):
    return {"items": db.list_quant_recommendation_snapshots(limit)}

@app.get("/api/quant/recommendation-snapshots/{snapshot_id}", dependencies=[Depends(require_auth)])
def quant_recommendation_snapshot_detail(snapshot_id: int):
    item = db.get_quant_recommendation_snapshot(snapshot_id)
    if not item:
        raise HTTPException(status_code=404, detail="推荐快照不存在")
    return item

@app.post("/api/quant/recommendation-snapshots/{snapshot_id}/review", dependencies=[Depends(require_auth)])
def quant_recommendation_snapshot_review(snapshot_id: int, req: QuantRecommendationReviewRequest):
    item = db.get_quant_recommendation_snapshot(snapshot_id)
    if not item:
        raise HTTPException(status_code=404, detail="推荐快照不存在")
    if item["status"] == "已复盘":
        raise HTTPException(status_code=409, detail="该推荐快照已经复盘，不能覆盖原始结果")
    for observation in req.observations:
        if not isinstance(observation, dict) or not re.fullmatch(r"\d{6}", str(observation.get("symbol", ""))):
            raise HTTPException(status_code=400, detail="复盘观察必须包含正确的六位股票代码")
    review = {"observations": req.observations, "note": req.note[:1000], "source": "用户/真实行情复盘"}
    if not db.resolve_quant_recommendation_snapshot(snapshot_id, review):
        raise HTTPException(status_code=409, detail="推荐快照已被其他复盘请求处理")
    db.log_event("INFO", "quant_recommendation_review", f"id={snapshot_id}", actor="admin")
    return {"ok": True, "id": snapshot_id, "status": "已复盘", "review": review}

@app.get("/api/quant/qmt/status", dependencies=[Depends(require_auth)])
def quant_qmt_status():
    return {"connected": False, "mode": "未连接", "message": "安装并运行本地QMT桥接器后，可启用全推快照、1/5/15分钟涨幅和五档盘口。"}

@app.get("/api/quant/tickflow/status", dependencies=[Depends(require_auth)])
def quant_tickflow_status():
    context = market.get_tickflow_context([])
    return {
        "connected": bool(context),
        "source": context.get("source", "TickFlow共享桥接") if context else "未连接",
        "as_of": context.get("as_of") or context.get("generated_at") if context else None,
        "market": context.get("market") if context else None,
        "message": "TickFlow数据已进入统一量化页" if context else "TickFlow桥接暂不可用，页面保留公开行情",
    }

@app.post("/api/quant/ai", dependencies=[Depends(require_auth)])
def quant_ai(req: QuantAIRequest):
    compact_context = str(req.context)[:6000]
    tickflow_context = market.get_tickflow_context([req.symbol])
    compact_tickflow = str(tickflow_context)[:10000]
    prompt = f"""你是A股盘中研究助手。用户正在查看 {req.name}（{req.symbol}）。
当前页面量化上下文：{compact_context}
TickFlow共享实时上下文（如有）：{compact_tickflow}
用户问题：{req.question}

必须遵守：
1. 先说明数据源和时点；公开行情不是交易所直连实时数据。
2. 区分拾贝初筛与进场确认。初筛通过不等于可以买入。
3. 用“观察、等待确认、条件满足/不满足”表达，不承诺收益，不代替用户下单。
4. 若问题涉及做T卖点但上下文没有实时五档盘口、最大卖单或QMT数据，必须明确说无法精准确认，只给条件式判断。
5. 输出简洁：结论、依据、触发条件、失效条件、还缺什么数据。"""
    try:
        attachment_context, attachments = attachment_store.context(req.attachment_ids)
        image_data_urls = attachment_store.image_data_urls(req.attachment_ids)
        return {"reply": run_agent(prompt, attachment_context=attachment_context, image_data_urls=image_data_urls), "attachments": attachments}
    except Exception as exc:
        db.log_event("ERROR", "quant_ai_error", type(exc).__name__, actor="admin")
        raise HTTPException(status_code=503, detail=str(exc)[:500]) from exc

@app.get("/api/quant/sectors", dependencies=[Depends(require_auth)])
def quant_sectors():
    return sector_payload()
