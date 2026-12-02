"""SQLite repository. UTC is stored internally; user scheduling timezone is recorded."""
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from .config import settings

def utc_now(): return datetime.now(timezone.utc).replace(microsecond=0).isoformat()
def _connect():
    Path(settings.database_path).parent.mkdir(parents=True, exist_ok=True)
    c=sqlite3.connect(settings.database_path, check_same_thread=False); c.row_factory=sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA foreign_keys=ON"); return c
@contextmanager
def session():
    c=_connect()
    try: yield c; c.commit()
    finally: c.close()

def init_db():
    with session() as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS conversations(id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL CHECK(role IN ('user','assistant','tool','system')), content TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'one_time', run_at_utc TEXT, schedule_expr TEXT, timezone TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, payload TEXT NOT NULL DEFAULT '{}', last_result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS approvals(id INTEGER PRIMARY KEY AUTOINCREMENT, action_type TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL, risk TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', idempotency_key TEXT NOT NULL UNIQUE, requester TEXT NOT NULL DEFAULT 'agent', created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, decision_note TEXT, executed_at TEXT);
        CREATE TABLE IF NOT EXISTS tool_calls(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, tool_name TEXT NOT NULL, arguments TEXT NOT NULL, result TEXT, status TEXT NOT NULL, risk TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error_code TEXT);
        CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, level TEXT NOT NULL, event TEXT NOT NULL, details TEXT, task_id INTEGER, actor TEXT NOT NULL DEFAULT 'system', created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS finance_transactions(id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at TEXT NOT NULL, amount_cents INTEGER NOT NULL, category TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS market_snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, provider TEXT NOT NULL, payload TEXT NOT NULL, captured_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS quant_scan_runs(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            model_name TEXT NOT NULL DEFAULT '拾贝模型',
            criteria TEXT NOT NULL,
            result TEXT NOT NULL,
            match_count INTEGER NOT NULL DEFAULT 0,
            generated_at TEXT,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quant_recommendation_snapshots(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scan_id INTEGER,
            recommendation_slot TEXT NOT NULL DEFAULT '未标注',
            period TEXT NOT NULL,
            valid_until TEXT NOT NULL,
            generated_at TEXT NOT NULL,
            data_source TEXT NOT NULL,
            symbols TEXT NOT NULL,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT '待复盘',
            reviewed_at TEXT,
            review TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_recommendation_created ON quant_recommendation_snapshots(created_at DESC);
        CREATE TABLE IF NOT EXISTS quant_holdings(
            symbol TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            quantity INTEGER NOT NULL DEFAULT 0,
            available_quantity INTEGER NOT NULL DEFAULT 0,
            cost REAL NOT NULL DEFAULT 0,
            sector TEXT NOT NULL DEFAULT '待绑定',
            source TEXT NOT NULL DEFAULT 'manual',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS market_sentiment_snapshots(
            trade_date TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            captured_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quant_sector_observer_snapshots(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            trade_date TEXT NOT NULL,
            phase TEXT NOT NULL,
            payload TEXT NOT NULL,
            captured_at TEXT NOT NULL,
            UNIQUE(trade_date, phase)
        );
        CREATE INDEX IF NOT EXISTS idx_sector_observer_date ON quant_sector_observer_snapshots(trade_date DESC, id DESC);
        CREATE TABLE IF NOT EXISTS quant_layouts(
            name TEXT PRIMARY KEY,
            layout TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quant_watchlist(
            symbol TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            sector TEXT NOT NULL DEFAULT '待绑定',
            note TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quant_research_pool(
            symbol TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            theme TEXT NOT NULL DEFAULT '',
            sub_theme TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT '观察',
            logic TEXT NOT NULL DEFAULT '',
            evidence_source TEXT NOT NULL DEFAULT '',
            focus_level TEXT NOT NULL DEFAULT '普通',
            added_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_research_pool_theme ON quant_research_pool(theme, sub_theme);
        CREATE TABLE IF NOT EXISTS quant_news_items(
            url TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            source TEXT NOT NULL,
            published_at TEXT NOT NULL,
            fetched_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_news_published ON quant_news_items(published_at DESC);
        CREATE TABLE IF NOT EXISTS quant_news_reviews(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            url TEXT NOT NULL,
            symbol TEXT NOT NULL DEFAULT '',
            result TEXT NOT NULL CHECK(result IN ('positive','negative','neutral','unknown')),
            observed_return_pct REAL,
            note TEXT NOT NULL DEFAULT '',
            observed_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_news_reviews_url ON quant_news_reviews(url, observed_at DESC);
        CREATE TABLE IF NOT EXISTS quant_trade_events(
            fingerprint TEXT PRIMARY KEY,
            trade_date TEXT NOT NULL,
            trade_time TEXT NOT NULL,
            symbol TEXT NOT NULL,
            side TEXT NOT NULL CHECK(side IN ('buy','sell')),
            quantity INTEGER NOT NULL CHECK(quantity > 0),
            price TEXT NOT NULL,
            commission TEXT NOT NULL,
            source TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 0,
            external_id TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_trades_day ON quant_trade_events(trade_date,symbol,trade_time);
        CREATE TABLE IF NOT EXISTS quant_account_history(
            snapshot_date TEXT PRIMARY KEY,
            total_assets TEXT,
            position_value TEXT,
            cash_available TEXT,
            total_pnl TEXT,
            day_pnl TEXT,
            source TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS quant_holding_history(
            snapshot_date TEXT NOT NULL,
            symbol TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            source TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            PRIMARY KEY(snapshot_date,symbol)
        );
        CREATE TABLE IF NOT EXISTS quant_prediction_snapshots(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_kind TEXT NOT NULL,
            target_key TEXT NOT NULL,
            target_name TEXT NOT NULL DEFAULT '',
            cutoff_at TEXT NOT NULL,
            horizon TEXT NOT NULL,
            generated_at TEXT NOT NULL,
            model_name TEXT NOT NULL DEFAULT '',
            model_version TEXT NOT NULL DEFAULT '',
            source_manifest TEXT NOT NULL DEFAULT '{}',
            input_snapshot TEXT NOT NULL DEFAULT '{}',
            prediction TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL DEFAULT '待复盘',
            actual_result TEXT,
            reviewed_at TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_prediction_target ON quant_prediction_snapshots(target_kind,target_key,cutoff_at);
        CREATE INDEX IF NOT EXISTS idx_quant_prediction_created ON quant_prediction_snapshots(created_at DESC);
        CREATE TABLE IF NOT EXISTS quant_execution_records(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            line_type TEXT NOT NULL CHECK(line_type IN ('ordinary_simulation','shadow','real')),
            prediction_id INTEGER,
            symbol TEXT NOT NULL,
            side TEXT NOT NULL CHECK(side IN ('buy','sell','hold','t_buy','t_sell')),
            quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
            decision_at TEXT NOT NULL,
            execution_at TEXT,
            price TEXT,
            fee TEXT,
            slippage_bps TEXT,
            source TEXT NOT NULL DEFAULT 'manual',
            verified INTEGER NOT NULL DEFAULT 0,
            note TEXT NOT NULL DEFAULT '',
            outcome TEXT,
            reviewed_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(prediction_id) REFERENCES quant_prediction_snapshots(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_quant_execution_line ON quant_execution_records(line_type,decision_at DESC);
        CREATE INDEX IF NOT EXISTS idx_quant_execution_symbol ON quant_execution_records(symbol,decision_at DESC);
        """)
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(1,?)", (utc_now(),))
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(2,?)", (utc_now(),))
        # Existing installations predate the recommendation time-slot field.
        # Add it in place and preserve every historical snapshot unchanged.
        columns = {row[1] for row in c.execute("PRAGMA table_info(quant_recommendation_snapshots)").fetchall()}
        if "recommendation_slot" not in columns:
            c.execute("ALTER TABLE quant_recommendation_snapshots ADD COLUMN recommendation_slot TEXT NOT NULL DEFAULT '未标注'")
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(3,?)", (utc_now(),))
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(4,?)", (utc_now(),))
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(5,?)", (utc_now(),))
        execution_columns = {row[1] for row in c.execute("PRAGMA table_info(quant_execution_records)").fetchall()}
        if "outcome" not in execution_columns:
            c.execute("ALTER TABLE quant_execution_records ADD COLUMN outcome TEXT")
        if "reviewed_at" not in execution_columns:
            c.execute("ALTER TABLE quant_execution_records ADD COLUMN reviewed_at TEXT")
        c.execute("INSERT OR IGNORE INTO schema_migrations VALUES(6,?)", (utc_now(),))

def log_event(level,event,details="",task_id=None,actor="system"):
    with session() as c: c.execute("INSERT INTO audit_logs(level,event,details,task_id,actor,created_at) VALUES(?,?,?,?,?,?)",(level,event,str(details)[:4000],task_id,actor,utc_now()))

def save_quant_news_review(*, url: str, symbol: str = "", result: str, observed_return_pct: float | None = None, note: str = "", observed_at: str | None = None) -> int:
    if result not in {"positive", "negative", "neutral", "unknown"}:
        raise ValueError("新闻复盘结果不合法")
    with session() as c:
        cur = c.execute(
            "INSERT INTO quant_news_reviews(url,symbol,result,observed_return_pct,note,observed_at,created_at) VALUES(?,?,?,?,?,?,?)",
            (str(url)[:2000], str(symbol)[:32], result, observed_return_pct, str(note)[:2000], observed_at or utc_now(), utc_now()),
        )
        return int(cur.lastrowid)

def list_quant_news_reviews(url: str | None = None, limit: int = 200) -> list[dict]:
    with session() as c:
        if url:
            rows = c.execute("SELECT * FROM quant_news_reviews WHERE url=? ORDER BY observed_at DESC,id DESC LIMIT ?", (str(url), max(1, min(int(limit), 1000)))).fetchall()
        else:
            rows = c.execute("SELECT * FROM quant_news_reviews ORDER BY observed_at DESC,id DESC LIMIT ?", (max(1, min(int(limit), 1000)),)).fetchall()
        return [dict(row) for row in rows]
def save_memory(content,source="user"):
    now=utc_now()
    with session() as c:
        cur=c.execute("INSERT INTO memories(content,source,created_at,updated_at) VALUES(?,?,?,?)",(content[:4000],source,now,now)); return cur.lastrowid
def search_memories(query="",limit=10):
    with session() as c:
        if query.strip(): rows=c.execute("SELECT * FROM memories WHERE content LIKE ? ORDER BY updated_at DESC LIMIT ?",(f"%{query[:100]}%",limit)).fetchall()
        else: rows=c.execute("SELECT * FROM memories ORDER BY updated_at DESC LIMIT ?",(limit,)).fetchall()
        return [dict(r) for r in rows]
def save_conversation(role,content):
    with session() as c:
        c.execute("INSERT INTO conversations(role,content,created_at) VALUES(?,?,?)",(role,content[:12000],utc_now()))
        c.execute("DELETE FROM conversations WHERE id NOT IN (SELECT id FROM conversations ORDER BY id DESC LIMIT 500)")
def recent_conversation(limit=12):
    with session() as c:
        rows=c.execute("SELECT role,content FROM conversations ORDER BY id DESC LIMIT ?",(limit,)).fetchall(); return [dict(r) for r in reversed(rows)]
def create_task(title,run_at_utc,timezone_name,payload=None,kind="one_time",schedule_expr=None):
    now=utc_now()
    with session() as c:
        cur=c.execute("INSERT INTO tasks(title,kind,run_at_utc,schedule_expr,timezone,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",(title[:200],kind,run_at_utc,schedule_expr,timezone_name,json.dumps(payload or {},ensure_ascii=False),now,now)); return cur.lastrowid
def list_tasks():
    with session() as c: return [dict(r) for r in c.execute("SELECT * FROM tasks ORDER BY id DESC LIMIT 100").fetchall()]
def due_tasks(now):
    with session() as c: return [dict(r) for r in c.execute("SELECT * FROM tasks WHERE status='pending' AND run_at_utc IS NOT NULL AND run_at_utc<=?",(now,)).fetchall()]
def finish_task(task_id,result,status="done"):
    with session() as c: c.execute("UPDATE tasks SET status=?,last_result=?,attempts=attempts+1,updated_at=? WHERE id=?",(status,str(result)[:4000],utc_now(),task_id))
def restore_incomplete_tasks():
    with session() as c: c.execute("UPDATE tasks SET status='pending',updated_at=? WHERE status='running'",(utc_now(),))
def create_approval(action_type,target,payload,risk,idempotency_key,requester="agent"):
    with session() as c:
        cur=c.execute("INSERT INTO approvals(action_type,target,payload,risk,idempotency_key,requester,created_at) VALUES(?,?,?,?,?,?,?)",(action_type[:100],target[:500],json.dumps(payload,ensure_ascii=False),risk,idempotency_key,requester,utc_now())); return cur.lastrowid
def list_approvals():
    with session() as c:
        return [{**dict(r),"payload":json.loads(r["payload"])} for r in c.execute("SELECT * FROM approvals ORDER BY id DESC LIMIT 100").fetchall()]
def get_pending_approval(approval_id):
    with session() as c:
        row=c.execute("SELECT * FROM approvals WHERE id=? AND status='pending'",(approval_id,)).fetchone()
        return ({**dict(row),"payload":json.loads(row["payload"])} if row else None)
def decide_approval(approval_id,status,note,actor):
    with session() as c:
        cur=c.execute("UPDATE approvals SET status=?,decided_at=?,decided_by=?,decision_note=? WHERE id=? AND status='pending'",(status,utc_now(),actor[:100],note[:1000],approval_id)); return cur.rowcount==1
def mark_approval_executed(approval_id):
    with session() as c:
        c.execute("UPDATE approvals SET executed_at=? WHERE id=? AND status='approved'",(utc_now(),approval_id))
def record_tool_start(task_id,name,arguments,risk):
    with session() as c:
        cur=c.execute("INSERT INTO tool_calls(task_id,tool_name,arguments,status,risk,started_at) VALUES(?,?,?,?,?,?)",(task_id,name,json.dumps(arguments,ensure_ascii=False),"running",risk,utc_now())); return cur.lastrowid
def record_tool_finish(call_id,result,status="success",error_code=None):
    with session() as c: c.execute("UPDATE tool_calls SET result=?,status=?,finished_at=?,error_code=? WHERE id=?",(json.dumps(result,ensure_ascii=False,default=str)[:8000],status,utc_now(),error_code,call_id))
def get_logs(limit=100):
    with session() as c: return [dict(r) for r in c.execute("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?",(limit,)).fetchall()]

def save_quant_scan(criteria, result, model_name="拾贝模型"):
    now=utc_now()
    with session() as c:
        cur=c.execute(
            "INSERT INTO quant_scan_runs(model_name,criteria,result,match_count,generated_at,created_at) VALUES(?,?,?,?,?,?)",
            (model_name[:100],json.dumps(criteria,ensure_ascii=False,default=str),json.dumps(result,ensure_ascii=False,default=str),int(result.get("count",0)),result.get("generated_at"),now),
        )
        return cur.lastrowid

def list_quant_scans(limit=100):
    with session() as c:
        rows=c.execute("SELECT id,model_name,criteria,match_count,generated_at,created_at FROM quant_scan_runs ORDER BY id DESC LIMIT ?",(max(1,min(int(limit),500)),)).fetchall()
        return [{**dict(r),"criteria":json.loads(r["criteria"])} for r in rows]

def get_quant_scan(scan_id):
    with session() as c:
        row=c.execute("SELECT * FROM quant_scan_runs WHERE id=?",(scan_id,)).fetchone()
        return ({**dict(row),"criteria":json.loads(row["criteria"]),"result":json.loads(row["result"])} if row else None)

def save_quant_recommendation_snapshot(*, scan_id, recommendation_slot="未标注", period, valid_until, generated_at, data_source, symbols, payload):
    now = utc_now()
    with session() as c:
        cur = c.execute(
            """INSERT INTO quant_recommendation_snapshots
            (scan_id,recommendation_slot,period,valid_until,generated_at,data_source,symbols,payload,created_at)
            VALUES(?,?,?,?,?,?,?,?,?)""",
            (scan_id, str(recommendation_slot)[:20], str(period)[:40], str(valid_until)[:80], str(generated_at)[:80],
             str(data_source)[:200], json.dumps(symbols, ensure_ascii=False),
             json.dumps(payload, ensure_ascii=False, default=str), now),
        )
        return cur.lastrowid

def list_quant_recommendation_snapshots(limit=2000):
    with session() as c:
        rows = c.execute(
            "SELECT * FROM quant_recommendation_snapshots ORDER BY id DESC LIMIT ?",
            # 推荐复盘需要覆盖长期样本；限制仍保留，避免误把无限历史一次性读入内存。
            (max(1, min(int(limit), 2000)),),
        ).fetchall()
        return [{**dict(row), "symbols": json.loads(row["symbols"]),
                 "payload": json.loads(row["payload"]),
                 "review": json.loads(row["review"]) if row["review"] else None} for row in rows]

def get_quant_recommendation_snapshot(snapshot_id):
    with session() as c:
        row = c.execute("SELECT * FROM quant_recommendation_snapshots WHERE id=?", (int(snapshot_id),)).fetchone()
        if not row:
            return None
        return {**dict(row), "symbols": json.loads(row["symbols"]),
                "payload": json.loads(row["payload"]),
                "review": json.loads(row["review"]) if row["review"] else None}

def resolve_quant_recommendation_snapshot(snapshot_id, review):
    now = utc_now()
    with session() as c:
        cur = c.execute(
            "UPDATE quant_recommendation_snapshots SET status='已复盘', reviewed_at=?, review=? WHERE id=? AND status='待复盘'",
            (now, json.dumps(review, ensure_ascii=False, default=str), int(snapshot_id)),
        )
        return cur.rowcount == 1

def upsert_quant_holding(symbol,name,quantity,cost,sector,available_quantity=None,source="manual"):
    now=utc_now(); available=quantity if available_quantity is None else available_quantity
    with session() as c:
        c.execute("""INSERT INTO quant_holdings(symbol,name,quantity,available_quantity,cost,sector,source,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(symbol) DO UPDATE SET name=excluded.name,quantity=excluded.quantity,
        available_quantity=excluded.available_quantity,cost=excluded.cost,sector=excluded.sector,source=excluded.source,updated_at=excluded.updated_at""",
        (symbol,name,int(quantity),int(available),float(cost),sector,source,now))

def list_quant_holdings():
    with session() as c: return [dict(r) for r in c.execute("SELECT * FROM quant_holdings ORDER BY updated_at DESC").fetchall()]

def delete_quant_holding(symbol):
    with session() as c: return c.execute("DELETE FROM quant_holdings WHERE symbol=?",(symbol,)).rowcount==1

def save_sector_observer_snapshot(trade_date, phase, payload):
    now = utc_now()
    with session() as c:
        c.execute(
            """INSERT INTO quant_sector_observer_snapshots(trade_date,phase,payload,captured_at)
               VALUES(?,?,?,?) ON CONFLICT(trade_date,phase) DO UPDATE SET payload=excluded.payload,captured_at=excluded.captured_at""",
            (str(trade_date), str(phase), json.dumps(payload, ensure_ascii=False, default=str), now),
        )

def list_sector_observer_snapshots(limit=120):
    with session() as c:
        rows = c.execute("SELECT * FROM quant_sector_observer_snapshots ORDER BY trade_date DESC, id DESC LIMIT ?", (max(1, min(int(limit), 500)),)).fetchall()
    out = []
    for row in rows:
        item = dict(row)
        try: item["payload"] = json.loads(item["payload"])
        except (TypeError, ValueError): item["payload"] = {}
        out.append(item)
    return out

def save_quant_prediction(*, target_kind, target_key, target_name, cutoff_at, horizon, generated_at,
                          model_name, model_version, source_manifest, input_snapshot, prediction):
    now = utc_now()
    with session() as c:
        cur = c.execute(
            """INSERT INTO quant_prediction_snapshots
            (target_kind,target_key,target_name,cutoff_at,horizon,generated_at,model_name,model_version,
             source_manifest,input_snapshot,prediction,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
            (str(target_kind)[:30], str(target_key)[:120], str(target_name)[:120], str(cutoff_at)[:80],
             str(horizon)[:80], str(generated_at)[:80], str(model_name)[:120], str(model_version)[:80],
             json.dumps(source_manifest or {}, ensure_ascii=False, default=str),
             json.dumps(input_snapshot or {}, ensure_ascii=False, default=str),
             json.dumps(prediction or {}, ensure_ascii=False, default=str), now),
        )
        return cur.lastrowid

def _prediction_row(row):
    if not row:
        return None
    value = dict(row)
    for key in ("source_manifest", "input_snapshot", "prediction", "actual_result"):
        if value.get(key):
            try: value[key] = json.loads(value[key])
            except (TypeError, ValueError): pass
    return value

def list_quant_predictions(limit=2000, target_kind=None, target_key=None):
    where, params = [], []
    if target_kind:
        where.append("target_kind=?"); params.append(str(target_kind)[:30])
    if target_key:
        where.append("target_key=?"); params.append(str(target_key)[:120])
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    with session() as c:
        rows = c.execute("SELECT * FROM quant_prediction_snapshots" + clause + " ORDER BY id DESC LIMIT ?", (*params, max(1, min(int(limit), 5000)))).fetchall()
        return [_prediction_row(row) for row in rows]

def quant_prediction_summary():
    with session() as c:
        rows = c.execute("SELECT target_kind,actual_result FROM quant_prediction_snapshots WHERE actual_result IS NOT NULL").fetchall()
    items = {}
    for row in rows:
        try: result = json.loads(row["actual_result"] or "{}").get("result", "unknown")
        except (TypeError, ValueError): result = "unknown"
        group = items.setdefault(row["target_kind"], {"target_kind": row["target_kind"], "reviewed": 0, "hits": 0, "misses": 0, "flat": 0})
        group["reviewed"] += 1
        result = str(result).lower()
        if result in {"win", "hit", "success", "命中", "成功"}: group["hits"] += 1
        elif result in {"loss", "miss", "failure", "未命中", "失败"}: group["misses"] += 1
        elif result in {"flat", "tie", "持平"}: group["flat"] += 1
    for group in items.values():
        group["hit_rate"] = round(group["hits"] / group["reviewed"] * 100, 2) if group["reviewed"] else None
    reviewed = sum(item["reviewed"] for item in items.values())
    hits = sum(item["hits"] for item in items.values())
    return {"items": list(items.values()), "reviewed": reviewed, "hits": hits,
            "hit_rate": round(hits / reviewed * 100, 2) if reviewed else None}

def get_quant_prediction(prediction_id):
    with session() as c:
        return _prediction_row(c.execute("SELECT * FROM quant_prediction_snapshots WHERE id=?", (int(prediction_id),)).fetchone())

def review_quant_prediction(prediction_id, actual_result):
    with session() as c:
        cur = c.execute(
            "UPDATE quant_prediction_snapshots SET status='已复盘',actual_result=?,reviewed_at=? WHERE id=? AND status='待复盘'",
            (json.dumps(actual_result or {}, ensure_ascii=False, default=str), utc_now(), int(prediction_id)),
        )
        return cur.rowcount == 1

def save_quant_execution(*, line_type, prediction_id, symbol, side, quantity, decision_at, execution_at,
                         price, fee, slippage_bps, source, verified, note):
    with session() as c:
        cur = c.execute(
            """INSERT INTO quant_execution_records
            (line_type,prediction_id,symbol,side,quantity,decision_at,execution_at,price,fee,slippage_bps,source,verified,note,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (str(line_type), prediction_id, str(symbol), str(side), int(quantity), str(decision_at), execution_at,
             None if price is None else str(price), None if fee is None else str(fee),
             None if slippage_bps is None else str(slippage_bps), str(source)[:80], int(bool(verified)), str(note or '')[:1000], utc_now()),
        )
        return cur.lastrowid

def list_quant_executions(limit=2000, line_type=None, symbol=None):
    where, params = [], []
    if line_type:
        where.append("line_type=?"); params.append(str(line_type))
    if symbol:
        where.append("symbol=?"); params.append(str(symbol))
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    with session() as c:
        rows = c.execute("SELECT * FROM quant_execution_records" + clause + " ORDER BY id DESC LIMIT ?", (*params, max(1, min(int(limit), 5000)))).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            if item.get("outcome"):
                try: item["outcome"] = json.loads(item["outcome"])
                except (TypeError, ValueError): pass
            result.append(item)
        return result

def find_quant_execution(*, line_type, symbol, side, decision_at, source):
    with session() as c:
        row = c.execute(
            "SELECT * FROM quant_execution_records WHERE line_type=? AND symbol=? AND side=? AND decision_at=? AND source=? ORDER BY id DESC LIMIT 1",
            (str(line_type), str(symbol), str(side), str(decision_at), str(source)[:80]),
        ).fetchone()
        return dict(row) if row else None

def review_quant_execution(execution_id, outcome):
    with session() as c:
        cur = c.execute(
            "UPDATE quant_execution_records SET outcome=?, reviewed_at=? WHERE id=? AND reviewed_at IS NULL",
            (json.dumps(outcome or {}, ensure_ascii=False, default=str), utc_now(), int(execution_id)),
        )
        return cur.rowcount == 1

def quant_execution_summary():
    with session() as c:
        rows = c.execute("SELECT line_type,outcome FROM quant_execution_records WHERE outcome IS NOT NULL").fetchall()
    groups = {}
    for row in rows:
        try: outcome = json.loads(row["outcome"] or "{}")
        except (TypeError, ValueError): outcome = {}
        group = groups.setdefault(row["line_type"], {"line_type": row["line_type"], "reviewed": 0, "wins": 0, "losses": 0, "pnl": 0.0})
        group["reviewed"] += 1
        result = str(outcome.get("result") or "").lower()
        if result in {"win", "hit", "成功", "命中", "盈利"}: group["wins"] += 1
        if result in {"loss", "miss", "失败", "未命中", "亏损"}: group["losses"] += 1
        try: group["pnl"] += float(outcome.get("pnl") or 0)
        except (TypeError, ValueError): pass
    for group in groups.values():
        group["hit_rate"] = round(group["wins"] / group["reviewed"] * 100, 2) if group["reviewed"] else None
        group["pnl"] = round(group["pnl"], 2)
    return {"items": list(groups.values()), "reviewed": sum(item["reviewed"] for item in groups.values()),
            "wins": sum(item["wins"] for item in groups.values()),
            "pnl": round(sum(item["pnl"] for item in groups.values()), 2)}

def upsert_quant_research_pool(symbol, name, theme="", sub_theme="", role="观察", logic="", evidence_source="", focus_level="普通"):
    now = utc_now()
    with session() as c:
        c.execute("""INSERT INTO quant_research_pool(symbol,name,theme,sub_theme,role,logic,evidence_source,focus_level,added_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(symbol) DO UPDATE SET name=excluded.name,theme=excluded.theme,
        sub_theme=excluded.sub_theme,role=excluded.role,logic=excluded.logic,evidence_source=excluded.evidence_source,
        focus_level=excluded.focus_level,updated_at=excluded.updated_at""",
        (symbol, name, theme, sub_theme, role, logic, evidence_source, focus_level, now, now))

def list_quant_research_pool(query=""):
    q = str(query or "").strip()[:80]
    with session() as c:
        if q:
            rows = c.execute("""SELECT * FROM quant_research_pool
                WHERE symbol LIKE ? OR name LIKE ? OR theme LIKE ? OR sub_theme LIKE ?
                ORDER BY focus_level DESC, updated_at DESC""", (f"%{q}%", f"%{q}%", f"%{q}%", f"%{q}%")).fetchall()
        else:
            rows = c.execute("SELECT * FROM quant_research_pool ORDER BY focus_level DESC, updated_at DESC").fetchall()
        return [dict(row) for row in rows]

def delete_quant_research_pool(symbol):
    with session() as c:
        return c.execute("DELETE FROM quant_research_pool WHERE symbol=?", (symbol,)).rowcount == 1

def save_sentiment_snapshot(payload):
    trade_date=str(payload.get("trade_date") or "")[:10]
    if not trade_date: return
    with session() as c:
        c.execute("""INSERT INTO market_sentiment_snapshots(trade_date,payload,captured_at) VALUES(?,?,?)
        ON CONFLICT(trade_date) DO UPDATE SET payload=excluded.payload,captured_at=excluded.captured_at""",
        (trade_date,json.dumps(payload,ensure_ascii=False,default=str),utc_now()))

def list_sentiment_snapshots(limit=120):
    with session() as c:
        rows=c.execute("SELECT payload FROM market_sentiment_snapshots ORDER BY trade_date DESC LIMIT ?",(max(1,min(int(limit),500)),)).fetchall()
        return [json.loads(r["payload"]) for r in reversed(rows)]

def save_quant_layout(name, layout):
    with session() as c:
        c.execute("""INSERT INTO quant_layouts(name,layout,updated_at) VALUES(?,?,?)
        ON CONFLICT(name) DO UPDATE SET layout=excluded.layout,updated_at=excluded.updated_at""",
        (str(name)[:80], str(layout)[:500000], utc_now()))

def get_quant_layout(name):
    with session() as c:
        row=c.execute("SELECT name,layout,updated_at FROM quant_layouts WHERE name=?",(str(name)[:80],)).fetchone()
        return dict(row) if row else None

def upsert_quant_watch(symbol, name, sector='待绑定', note=''):
    with session() as c:
        c.execute("""INSERT INTO quant_watchlist(symbol,name,sector,note,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(symbol) DO UPDATE SET name=excluded.name,sector=excluded.sector,note=excluded.note,updated_at=excluded.updated_at""",
        (str(symbol), str(name)[:80], str(sector or '待绑定')[:80], str(note or '')[:500], utc_now()))

def list_quant_watch():
    with session() as c: return [dict(r) for r in c.execute("SELECT * FROM quant_watchlist ORDER BY updated_at DESC").fetchall()]

def delete_quant_watch(symbol):
    with session() as c: return c.execute("DELETE FROM quant_watchlist WHERE symbol=?",(str(symbol),)).rowcount==1
