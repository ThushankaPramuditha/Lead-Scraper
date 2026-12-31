#!/usr/bin/env python3

from __future__ import annotations

import json
import random
import secrets
import threading
import uuid
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any
from urllib import error, request
from urllib.parse import quote, urlparse

from heyreach_cli import (
    ENV_FILE,
    TOKEN_FILE,
    HeyreachError,
    create_scrape,
    ensure_access_token,
    extract_list_id,
    fetch_all_accounts,
    fetch_all_leads,
    filter_valid_sales_nav_accounts,
    load_env,
    poll_list_until_finalized,
)


HOST = "127.0.0.1"
PORT = 8000
STATIC_DIR = Path(__file__).parent / "ui"
JOBS: dict[str, dict[str, Any]] = {}
JOBS_LOCK = threading.Lock()
SESSIONS: dict[str, dict[str, Any]] = {}
SESSIONS_LOCK = threading.Lock()
SUPABASE_PRODUCTS_TABLE = "PeerAnalyst Links"
SUPABASE_LEADS_TABLE = "Leads_autoscrape"
SESSION_COOKIE_NAME = "rocket_supabase_session"
SESSION_MAX_AGE_SECONDS = 60 * 60 * 12
PUBLIC_STATIC_PATHS = {"/styles.css", "/login.js"}
MAX_HEYREACH_ATTEMPTS = 3
HEYREACH_STAGE_FAILED_MESSAGE = "Failed in Heyreach Stage"


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def json_response(
    handler: BaseHTTPRequestHandler,
    status: int,
    payload: dict[str, Any],
    extra_headers: dict[str, str] | None = None,
) -> None:
    body = json.dumps(payload, ensure_ascii=True).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    if extra_headers:
        for key, value in extra_headers.items():
            handler.send_header(key, value)
    handler.end_headers()
    handler.wfile.write(body)


def redirect_response(handler: BaseHTTPRequestHandler, location: str) -> None:
    handler.send_response(HTTPStatus.FOUND)
    handler.send_header("Location", location)
    handler.end_headers()


def read_json_body(handler: BaseHTTPRequestHandler) -> dict[str, Any]:
    length = int(handler.headers.get("Content-Length", "0"))
    raw = handler.rfile.read(length) if length else b"{}"
    try:
        data = json.loads(raw.decode("utf-8"))
    except json.JSONDecodeError as exc:
        raise HeyreachError("Request body was not valid JSON") from exc
    if not isinstance(data, dict):
        raise HeyreachError("Request body must be a JSON object")
    return data


def mime_type_for(path: Path) -> str:
    if path.suffix == ".html":
        return "text/html; charset=utf-8"
    if path.suffix == ".css":
        return "text/css; charset=utf-8"
    if path.suffix == ".js":
        return "application/javascript; charset=utf-8"
    if path.suffix == ".json":
        return "application/json; charset=utf-8"
    if path.suffix == ".svg":
        return "image/svg+xml"
    return "application/octet-stream"


def authenticate_supabase_user(email: str, password: str) -> dict[str, Any]:
    env = load_env(ENV_FILE)
    base = env["SUPABASE_URL"].rstrip("/")
    anon_key = env["SUPABASE_ANON_KEY"]
    url = f"{base}/auth/v1/token?grant_type=password"
    req = request.Request(
        url,
        data=json.dumps({"email": email, "password": password}).encode("utf-8"),
        headers={
            "apikey": anon_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with request.urlopen(req, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))
    except error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        if exc.code in {HTTPStatus.BAD_REQUEST, HTTPStatus.UNAUTHORIZED}:
            try:
                payload = json.loads(details)
            except json.JSONDecodeError:
                payload = {}
            if payload.get("error_code") == "invalid_credentials":
                raise HeyreachError("Invalid email or password") from exc
        raise HeyreachError(
            f"Supabase login failed with HTTP {exc.code}: {details}"
        ) from exc


def create_session(user: dict[str, Any]) -> str:
    session_id = secrets.token_urlsafe(32)
    expires_at = datetime.now(UTC) + timedelta(seconds=SESSION_MAX_AGE_SECONDS)
    with SESSIONS_LOCK:
        SESSIONS[session_id] = {
            "user": user,
            "expiresAt": expires_at.isoformat(),
        }
    return session_id


def get_session_id_from_request(handler: BaseHTTPRequestHandler) -> str | None:
    raw_cookie = handler.headers.get("Cookie", "")
    if not raw_cookie:
        return None
    cookie = SimpleCookie()
    cookie.load(raw_cookie)
    morsel = cookie.get(SESSION_COOKIE_NAME)
    return morsel.value if morsel else None


def get_current_session(handler: BaseHTTPRequestHandler) -> dict[str, Any] | None:
    session_id = get_session_id_from_request(handler)
    if not session_id:
        return None

    with SESSIONS_LOCK:
        session = SESSIONS.get(session_id)
        if not session:
            return None
        expires_at = datetime.fromisoformat(session["expiresAt"])
        if expires_at <= datetime.now(UTC):
            del SESSIONS[session_id]
            return None
        return session


def build_session_cookie(session_id: str) -> str:
    return (
        f"{SESSION_COOKIE_NAME}={session_id}; "
        f"Max-Age={SESSION_MAX_AGE_SECONDS}; Path=/; HttpOnly; SameSite=Lax"
    )


def clear_session_cookie() -> str:
    return (
        f"{SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"
    )


def supabase_headers(service_key: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
    }
    if extra:
        headers.update(extra)
    return headers


def supabase_get(env: dict[str, str], table: str, query: str) -> Any:
    base = env["SUPABASE_URL"].rstrip("/")
    key = env["SUPABASE_SERVICE_ROLE_SECRET"]
    url = f"{base}/rest/v1/{quote(table, safe='')}?{query}"
    req = request.Request(
        url,
        headers=supabase_headers(
            key,
            {
                "Accept": "application/json",
            },
        ),
    )
    try:
        with request.urlopen(req, timeout=30) as response:
            raw = response.read().decode("utf-8")
    except error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        raise HeyreachError(
            f"Supabase GET {table} failed with HTTP {exc.code}: {details}"
        ) from exc

    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HeyreachError(f"Supabase GET {table} returned invalid JSON") from exc


def supabase_insert_rows(
    env: dict[str, str],
    table: str,
    rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not rows:
        return []

    base = env["SUPABASE_URL"].rstrip("/")
    key = env["SUPABASE_SERVICE_ROLE_SECRET"]
    url = f"{base}/rest/v1/{quote(table, safe='')}"
    req = request.Request(
        url,
        data=json.dumps(rows).encode("utf-8"),
        headers=supabase_headers(
            key,
            {
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Prefer": "return=representation",
            },
        ),
        method="POST",
    )
    try:
        with request.urlopen(req, timeout=60) as response:
            return json.loads(response.read().decode("utf-8"))
    except error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        raise HeyreachError(
            f"Supabase insert into {table} failed with HTTP {exc.code}: {details}"
        ) from exc


def sanitize_account(account: dict[str, Any]) -> dict[str, Any]:
    first = (account.get("firstName") or "").strip()
    last = (account.get("lastName") or "").strip()
    full_name = " ".join(part for part in [first, last] if part).strip() or "Unnamed Sender"
    return {
        "id": account.get("id"),
        "emailAddress": account.get("emailAddress"),
        "firstName": account.get("firstName"),
        "lastName": account.get("lastName"),
        "fullName": full_name,
        "isActive": account.get("isActive"),
        "activeCampaigns": account.get("activeCampaigns"),
        "authIsValid": account.get("authIsValid"),
        "isValidNavigator": account.get("isValidNavigator"),
        "isValidRecruiter": account.get("isValidRecruiter"),
        "label": f"{full_name} · {account.get('emailAddress') or 'No email'}",
    }


def load_valid_accounts() -> dict[str, Any]:
    env = load_env(ENV_FILE)
    all_accounts = fetch_all_accounts(env)
    valid_accounts = filter_valid_sales_nav_accounts(all_accounts)
    sanitized = [sanitize_account(account) for account in valid_accounts]
    sanitized.sort(key=lambda item: (item["fullName"].lower(), str(item["id"])))
    return {
        "fetchedAt": utc_now_iso(),
        "totalCount": len(all_accounts),
        "validCount": len(sanitized),
        "items": sanitized,
    }


def load_products(env: dict[str, str]) -> list[dict[str, Any]]:
    products = []
    offset = 0
    page_size = 1000

    while True:
        rows = supabase_get(
            env,
            SUPABASE_PRODUCTS_TABLE,
            f"select=*&order=Product%20Name.asc&limit={page_size}&offset={offset}",
        )
        if not isinstance(rows, list):
            raise HeyreachError("Supabase products response was not a list")

        for row in rows:
            products.append(
                {
                    "productId": row.get("Product ID"),
                    "productName": row.get("Product Name"),
                    "peeranalystLink": row.get("PeerAnalyst link"),
                    "logoImageUrl": row.get("logo_image_url"),
                    "category": row.get("category"),
                }
            )

        if len(rows) < page_size:
            break
        offset += page_size

    return products


def load_available_products() -> dict[str, Any]:
    env = load_env(ENV_FILE)
    items = load_products(env)
    return {
        "fetchedAt": utc_now_iso(),
        "count": len(items),
        "items": items,
    }


def get_product_by_id(env: dict[str, str], product_id: str) -> dict[str, Any]:
    products = load_products(env)
    for product in products:
        if str(product.get("productId")) == str(product_id):
            return product
    raise HeyreachError("Selected product was not found in Supabase")


def get_next_lead_autoscrape_id(env: dict[str, str]) -> int:
    rows = supabase_get(
        env,
        SUPABASE_LEADS_TABLE,
        "select=id&order=id.desc&limit=1",
    )
    if isinstance(rows, list) and rows:
        return int(rows[0]["id"]) + 1
    return int(datetime.now(UTC).timestamp())


def infer_country(location: str | None) -> str | None:
    if not location:
        return None
    parts = [part.strip() for part in location.split(",") if part.strip()]
    return parts[-1] if parts else None


def map_leads_for_supabase(
    leads: list[dict[str, Any]],
    product: dict[str, Any],
    search_url: str,
    start_id: int,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    next_id = start_id
    for lead in leads:
        first_name = (lead.get("firstName") or "").strip() or None
        last_name = (lead.get("lastName") or "").strip() or None
        full_name = " ".join(part for part in [first_name, last_name] if part).strip() or None
        location = lead.get("location")
        rows.append(
            {
                "id": next_id,
                "product_id": str(product["productId"]),
                "product_name": product.get("productName"),
                "peeranalyst_link": product.get("peeranalystLink"),
                "first_name": first_name,
                "last_name": last_name,
                "full_name": full_name,
                "linkedin_url": lead.get("profileUrl"),
                "sales_navigator_url": search_url,
                "job_title": lead.get("position"),
                "open_profile": False,
                "location": location,
                "company_name": lead.get("companyName"),
                "country": infer_country(location),
                "connections": str(lead.get("connections")) if lead.get("connections") is not None else None,
                "premium_account": None,
                "lead_score": 0,
            }
        )
        next_id += 1
    return rows


def save_leads_to_supabase(
    env: dict[str, str],
    product: dict[str, Any],
    leads: list[dict[str, Any]],
    search_url: str,
) -> dict[str, Any]:
    start_id = get_next_lead_autoscrape_id(env)
    rows = map_leads_for_supabase(
        leads=leads,
        product=product,
        search_url=search_url,
        start_id=start_id,
    )
    inserted = supabase_insert_rows(env, SUPABASE_LEADS_TABLE, rows)
    return {
        "insertedCount": len(inserted),
        "firstInsertedId": start_id if inserted else None,
    }


def create_job(payload: dict[str, Any], owner: dict[str, Any]) -> dict[str, Any]:
    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "status": "queued",
        "phase": "queued",
        "progressPercent": 2,
        "createdAt": utc_now_iso(),
        "updatedAt": utc_now_iso(),
        "request": payload,
        "owner": owner,
        "selectedAccount": None,
        "observations": [],
        "stats": {
            "currentLeadCount": 0,
            "heyreachListStatus": "waiting",
            "heyreachCurrentResults": None,
            "heyreachTotalResults": None,
            "heyreachRemainingResults": None,
            "pollCount": 0,
            "elapsedSeconds": 0,
            "heyreachAttempt": 1,
        },
        "scrape": None,
        "result": None,
        "error": None,
    }
    with JOBS_LOCK:
        JOBS[job_id] = job
    return job


def update_job(job_id: str, **changes: Any) -> None:
    with JOBS_LOCK:
        job = JOBS[job_id]
        job.update(changes)
        job["updatedAt"] = utc_now_iso()


def patch_job(job_id: str, updater) -> None:
    with JOBS_LOCK:
        job = JOBS[job_id]
        updater(job)
        job["updatedAt"] = utc_now_iso()


def get_job(job_id: str) -> dict[str, Any] | None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        return json.loads(json.dumps(job)) if job else None


def can_access_job(job: dict[str, Any], session_id: str | None, session: dict[str, Any] | None) -> bool:
    if not session_id or session is None:
        return False

    owner = job.get("owner") or {}
    if owner.get("sessionId") == session_id:
        return True

    session_user = session.get("user") or {}
    owner_user_id = owner.get("userId")
    session_user_id = session_user.get("id")
    return bool(owner_user_id and session_user_id and owner_user_id == session_user_id)


def choose_account(accounts: list[dict[str, Any]], sender_choice: str) -> dict[str, Any]:
    if not accounts:
        raise HeyreachError("No valid Sales Navigator senders are available")

    if sender_choice == "random":
        return random.choice(accounts)

    for account in accounts:
        if str(account.get("id")) == str(sender_choice):
            return account

    raise HeyreachError("Selected LinkedIn sender was not found or is not valid")


def choose_retry_account(
    accounts: list[dict[str, Any]],
    sender_choice: str,
    previous_account_id: str | None = None,
) -> dict[str, Any]:
    if previous_account_id is None:
        return choose_account(accounts, sender_choice)

    available_accounts = [
        account for account in accounts if str(account.get("id")) != str(previous_account_id)
    ]

    if not available_accounts:
        return choose_account(accounts, sender_choice)

    if sender_choice != "random":
        for account in available_accounts:
            if str(account.get("id")) == str(sender_choice):
                return account

    return random.choice(available_accounts)


def run_scrape_job(job_id: str) -> None:
    try:
        payload = get_job(job_id)["request"]
        search_url = str(payload.get("searchUrl", "")).strip()
        product_id = str(payload.get("productId", "")).strip()
        sender_choice = str(payload.get("senderChoice", "")).strip() or "random"

        if not search_url:
            raise HeyreachError("Search URL is required")
        if not product_id:
            raise HeyreachError("Product selection is required")

        env = load_env(ENV_FILE)
        update_job(job_id, status="running", phase="loading-accounts", progressPercent=8)
        product = get_product_by_id(env, product_id)
        product_name = str(product.get("productName") or "").strip()
        if not product_name:
            raise HeyreachError("Selected product is missing a product name")

        all_accounts = fetch_all_accounts(env)
        valid_accounts = filter_valid_sales_nav_accounts(all_accounts)
        update_job(
            job_id,
            request={
                **payload,
                "productId": str(product.get("productId")),
                "productName": product_name,
                "peeranalystLink": product.get("peeranalystLink"),
            },
            phase="authenticating",
            progressPercent=16,
        )

        token, refreshed = ensure_access_token(env, TOKEN_FILE)
        update_job(
            job_id,
            phase="creating-list",
            progressPercent=28,
            scrape={
                "tokenRefreshed": refreshed,
                "listName": f"Automated Scraping - {product_name}",
            },
        )

        final_status: dict[str, Any] | None = None
        leads: dict[str, Any] | None = None
        previous_account_id: str | None = None

        for attempt in range(1, MAX_HEYREACH_ATTEMPTS + 1):
            selected_account = choose_retry_account(
                valid_accounts,
                sender_choice,
                previous_account_id,
            )
            previous_account_id = str(selected_account.get("id"))
            update_job(
                job_id,
                selectedAccount=sanitize_account(selected_account),
                phase="creating-list",
                progressPercent=28,
            )

            def set_attempt_state(job: dict[str, Any]) -> None:
                job["scrape"] = {
                    **(job.get("scrape") or {}),
                    "attempt": attempt,
                    "maxAttempts": MAX_HEYREACH_ATTEMPTS,
                }
                job["observations"] = []
                job["stats"] = {
                    "currentLeadCount": 0,
                    "heyreachListStatus": "waiting",
                    "heyreachCurrentResults": None,
                    "heyreachTotalResults": None,
                    "heyreachRemainingResults": None,
                    "pollCount": 0,
                    "elapsedSeconds": 0,
                    "heyreachAttempt": attempt,
                }

            patch_job(job_id, set_attempt_state)

            scrape_response = create_scrape(
                token=token,
                linkedin_account_id=int(selected_account["id"]),
                search_url=search_url,
                product_name=product_name,
                org_unit_id=str(payload.get("orgUnitId") or "89701"),
            )
            list_id = extract_list_id(scrape_response)

            patch_job(
                job_id,
                lambda job: job["scrape"].update(
                    {
                        "attempt": attempt,
                        "maxAttempts": MAX_HEYREACH_ATTEMPTS,
                        "listId": list_id,
                        "scrapeResponse": scrape_response,
                    }
                ),
            )
            update_job(job_id, phase="waiting-for-leads", progressPercent=34)

            def on_update(snapshot: dict[str, Any]) -> None:
                observation = snapshot["observation"]
                expected = int(observation.get("expectedResults") or 0)
                current = int(observation.get("count") or 0)
                ratio = min(current / expected, 1.0) if expected > 0 else 0.0
                progress_percent = 34 + round(ratio * 46)

                def mutate(job: dict[str, Any]) -> None:
                    job["phase"] = "waiting-for-leads"
                    job["progressPercent"] = progress_percent
                    job["observations"] = snapshot["observations"][-12:]
                    job["stats"] = {
                        "currentLeadCount": observation.get("count", 0),
                        "heyreachListStatus": observation.get("status"),
                        "heyreachCurrentResults": observation.get("currentResults"),
                        "heyreachTotalResults": observation.get("totalResults"),
                        "heyreachRemainingResults": observation.get("remainingResults"),
                        "pollCount": observation.get("pollCount", len(snapshot["observations"])),
                        "elapsedSeconds": observation.get("elapsedSeconds"),
                        "heyreachAttempt": attempt,
                    }

                patch_job(job_id, mutate)

            final_status = poll_list_until_finalized(
                env=env,
                list_id=list_id,
                poll_interval=10,
                on_update=on_update,
                token=token,
                org_unit_id=str(payload.get("orgUnitId") or "89701"),
            )

            update_job(job_id, phase="fetching-leads", progressPercent=86)
            leads = fetch_all_leads(env, list_id)

            if int(leads.get("totalCount", 0)) > 0:
                break

            if attempt == MAX_HEYREACH_ATTEMPTS:
                raise HeyreachError(HEYREACH_STAGE_FAILED_MESSAGE)

        if final_status is None or leads is None:
            raise HeyreachError(HEYREACH_STAGE_FAILED_MESSAGE)

        update_job(job_id, phase="saving-to-supabase", progressPercent=93)
        save_result = save_leads_to_supabase(
            env=env,
            product=product,
            leads=leads["items"],
            search_url=search_url,
        )

        update_job(
            job_id,
            status="completed",
            phase="completed",
            progressPercent=100,
            result={
                "finalizedBecause": final_status["finalizedBecause"],
                "finalStatus": final_status,
                "leadCount": leads["totalCount"],
                "pagesFetched": leads["pagesFetched"],
                "savedToSupabase": save_result,
                "items": leads["items"],
            },
        )
    except Exception as exc:  # noqa: BLE001
        update_job(
            job_id,
            status="failed",
            phase="failed",
            progressPercent=100,
            error={"message": str(exc)},
        )


class AppHandler(BaseHTTPRequestHandler):
    server_version = "HeyreachUI/1.0"

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        session = get_current_session(self)
        session_id = get_session_id_from_request(self)
        if parsed.path == "/api/health":
            json_response(self, HTTPStatus.OK, {"ok": True, "time": utc_now_iso()})
            return

        if parsed.path == "/login":
            if session is not None:
                redirect_response(self, "/")
                return
            self.serve_static("/login.html")
            return

        if parsed.path in PUBLIC_STATIC_PATHS:
            self.serve_static(parsed.path)
            return

        if parsed.path == "/api/accounts":
            if session is None:
                json_response(self, HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            try:
                json_response(self, HTTPStatus.OK, load_valid_accounts())
            except HeyreachError as exc:
                status = (
                    HTTPStatus.UNAUTHORIZED
                    if str(exc) == "Invalid email or password"
                    else HTTPStatus.BAD_REQUEST
                )
                json_response(self, status, {"error": str(exc)})
            return

        if parsed.path == "/api/products":
            if session is None:
                json_response(self, HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            try:
                json_response(self, HTTPStatus.OK, load_available_products())
            except HeyreachError as exc:
                status = (
                    HTTPStatus.UNAUTHORIZED
                    if str(exc) == "Invalid email or password"
                    else HTTPStatus.BAD_REQUEST
                )
                json_response(self, status, {"error": str(exc)})
            return

        if parsed.path.startswith("/api/jobs/"):
            if session is None:
                json_response(self, HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            job_id = parsed.path.removeprefix("/api/jobs/").strip()
            job = get_job(job_id)
            if job is None:
                json_response(self, HTTPStatus.NOT_FOUND, {"error": "Job not found"})
                return
            if not can_access_job(job, session_id, session):
                json_response(self, HTTPStatus.FORBIDDEN, {"error": "Forbidden"})
                return
            json_response(self, HTTPStatus.OK, job)
            return

        if session is None:
            redirect_response(self, "/login")
            return

        self.serve_static(parsed.path)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        session = get_current_session(self)
        session_id = get_session_id_from_request(self)
        if parsed.path == "/api/login":
            try:
                payload = read_json_body(self)
                email = str(payload.get("email", "")).strip()
                password = str(payload.get("password", "")).strip()
                if not email or not password:
                    raise HeyreachError("Email and password are required")
                auth_payload = authenticate_supabase_user(email, password)
                user = auth_payload.get("user") or {}
                session_id = create_session(
                    {
                        "id": user.get("id"),
                        "email": user.get("email"),
                    }
                )
                json_response(
                    self,
                    HTTPStatus.OK,
                    {"ok": True, "user": {"email": user.get("email")}},
                    extra_headers={"Set-Cookie": build_session_cookie(session_id)},
                )
            except HeyreachError as exc:
                status = (
                    HTTPStatus.UNAUTHORIZED
                    if str(exc) == "Invalid email or password"
                    else HTTPStatus.BAD_REQUEST
                )
                json_response(self, status, {"error": str(exc)})
            return

        if parsed.path == "/api/logout":
            session_id = get_session_id_from_request(self)
            if session_id:
                with SESSIONS_LOCK:
                    SESSIONS.pop(session_id, None)
            json_response(
                self,
                HTTPStatus.OK,
                {"ok": True},
                extra_headers={"Set-Cookie": clear_session_cookie()},
            )
            return

        if parsed.path == "/api/scrape":
            if session is None:
                json_response(self, HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            try:
                payload = read_json_body(self)
                sender_choice = str(payload.get("senderChoice", "")).strip() or "random"
                request_payload = {
                    "searchUrl": str(payload.get("searchUrl", "")).strip(),
                    "productId": str(payload.get("productId", "")).strip(),
                    "senderChoice": sender_choice,
                    "orgUnitId": str(payload.get("orgUnitId", "89701")).strip() or "89701",
                }
                session_user = session.get("user") or {}
                job = create_job(
                    request_payload,
                    owner={
                        "sessionId": session_id,
                        "userId": session_user.get("id"),
                        "email": session_user.get("email"),
                    },
                )
                thread = threading.Thread(
                    target=run_scrape_job,
                    args=(job["id"],),
                    daemon=True,
                )
                thread.start()
                json_response(self, HTTPStatus.ACCEPTED, {"jobId": job["id"]})
            except HeyreachError as exc:
                json_response(self, HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        json_response(self, HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        return

    def serve_static(self, path: str) -> None:
        target = "index.html" if path in {"/", ""} else path.lstrip("/")
        file_path = (STATIC_DIR / target).resolve()

        if STATIC_DIR.resolve() not in file_path.parents and file_path != STATIC_DIR.resolve():
            self.send_error(HTTPStatus.FORBIDDEN)
            return

        if not file_path.exists() or not file_path.is_file():
            file_path = STATIC_DIR / "index.html"

        content = file_path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime_type_for(file_path))
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), AppHandler)
    print(f"Serving Heyreach UI at http://{HOST}:{PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()
