#!/usr/bin/env python3

from __future__ import annotations

import argparse
import base64
import json
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib import error, request
from urllib.parse import urlencode


AUTH_URL = "https://api.heyreach.io/api/TokenAuth/Authenticate"
SCRAPE_URL = (
    "https://api.heyreach.io/api/LinkedInSearch/"
    "CreateLinkedInSalesNavigatorLeadsSearch"
)
PUBLIC_LIST_URL = "https://api.heyreach.io/api/public/list/GetLeadsFromList"
LISTS_URL = "https://api.heyreach.io/api/LinkedInUserList/GetPaginatedLists"
DEFAULT_ORG_UNIT_ID = "89701"
DEFAULT_LIST_STATUS_MAX_PAGES = 5
LIST_STATUS_COMPLETION_TOLERANCE = 1
TOKEN_FILE = Path("access_token.txt")
ENV_FILE = Path(".env")


class HeyreachError(RuntimeError):
    """Raised when a Heyreach request or response is invalid."""


def load_env(env_path: Path) -> dict[str, str]:
    if not env_path.exists():
        raise HeyreachError(f"Missing env file: {env_path}")

    env: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        if value[:1] == value[-1:] and value[:1] in {"'", '"'}:
            value = value[1:-1]
        env[key.strip()] = value
    return env


def require_env(env: dict[str, str], key: str) -> str:
    value = env.get(key, "").strip()
    if not value:
        raise HeyreachError(f"Missing required env var: {key}")
    return value


def read_token(token_path: Path) -> str:
    if not token_path.exists():
        return ""
    return token_path.read_text(encoding="utf-8").strip()


def save_token(token_path: Path, token: str) -> None:
    token_path.write_text(token.strip() + "\n", encoding="utf-8")


def decode_jwt_payload(token: str) -> dict[str, Any]:
    parts = token.split(".")
    if len(parts) != 3:
        raise HeyreachError("Access token is not a valid JWT")

    payload = parts[1]
    payload += "=" * (-len(payload) % 4)

    try:
        decoded = base64.urlsafe_b64decode(payload.encode("ascii"))
        return json.loads(decoded.decode("utf-8"))
    except (ValueError, json.JSONDecodeError) as exc:
        raise HeyreachError("Failed to decode JWT payload") from exc


def get_token_expiry(token: str) -> datetime | None:
    if not token:
        return None

    payload = decode_jwt_payload(token)
    exp = payload.get("exp")
    if not isinstance(exp, int):
        return None
    return datetime.fromtimestamp(exp, tz=UTC)


def is_token_valid(token: str, skew_seconds: int = 60) -> bool:
    if not token:
        return False

    expires_at = get_token_expiry(token)
    if expires_at is None:
        return False

    return expires_at.timestamp() > time.time() + skew_seconds


def post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    req = request.Request(url, data=body, headers=headers, method="POST")

    try:
        with request.urlopen(req, timeout=60) as response:
            raw = response.read().decode("utf-8")
    except error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        raise HeyreachError(
            f"Request to {url} failed with HTTP {exc.code}: {details}"
        ) from exc
    except error.URLError as exc:
        raise HeyreachError(f"Request to {url} failed: {exc.reason}") from exc

    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HeyreachError(f"Response from {url} was not valid JSON") from exc


def get_json(url: str, headers: dict[str, str]) -> dict[str, Any]:
    req = request.Request(url, headers=headers, method="GET")

    try:
        with request.urlopen(req, timeout=60) as response:
            raw = response.read().decode("utf-8")
    except error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="replace")
        raise HeyreachError(
            f"Request to {url} failed with HTTP {exc.code}: {details}"
        ) from exc
    except error.URLError as exc:
        raise HeyreachError(f"Request to {url} failed: {exc.reason}") from exc

    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HeyreachError(f"Response from {url} was not valid JSON") from exc


def raise_for_api_error(response: dict[str, Any], context: str) -> None:
    if response.get("success", True):
        return

    error_payload = response.get("error")
    if isinstance(error_payload, dict):
        message = error_payload.get("message") or error_payload.get("details")
    else:
        message = error_payload

    raise HeyreachError(f"{context} failed: {message or 'unknown error'}")


def to_int(value: Any, fallback: int | None = None) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def normalize_list_status(
    list_id: str,
    item: dict[str, Any] | None = None,
    page_number: int | None = None,
    total_count: int | None = None,
) -> dict[str, Any]:
    search = item.get("search", {}) if isinstance(item, dict) else {}
    visible_lead_count = to_int(item.get("count") if item else None, 0) or 0
    current_results = to_int(search.get("currentResults"))
    total_results = to_int(search.get("totalResults"))
    list_status = item.get("status") if item else None
    search_status = search.get("searchStatus")
    failed_message = search.get("failedMessage")
    progress_count = max(visible_lead_count, current_results or 0)
    expected_results = (
        progress_count
        if total_results is None
        else max(total_results, progress_count)
    )
    remaining_results = max(0, expected_results - progress_count)
    found = item is not None
    has_progress_signal = (
        progress_count > 0
        or current_results is not None
        or total_results is not None
    )
    heyreach_reports_complete = search_status == 2 and not failed_message
    is_running = (
        not found
        or not has_progress_signal
        or (
            not heyreach_reports_complete
            and
            expected_results > 0
            and remaining_results > LIST_STATUS_COMPLETION_TOLERANCE
        )
    )

    return {
        "listId": str(list_id),
        "found": found,
        "pageNumber": page_number,
        "totalCount": total_count,
        "name": item.get("name") if item else None,
        "count": visible_lead_count,
        "currentResults": current_results,
        "totalResults": total_results,
        "expectedResults": expected_results,
        "remainingResults": remaining_results,
        "hasProgressSignal": has_progress_signal,
        "listStatus": list_status,
        "searchStatus": search_status,
        "failedMessage": failed_message,
        "heyreachReportsComplete": heyreach_reports_complete,
        "isRunning": is_running,
        "status": "not_visible_yet"
        if not found
        else "running"
        if is_running
        else "completed",
        "finalizedBecause": "heyreach_search_status_completed"
        if found and not is_running
        else None,
        "creationTime": item.get("creationTime") if item else None,
    }


def authenticate(env: dict[str, str], token_path: Path) -> dict[str, Any]:
    payload = {
        "userNameOrEmailAddress": require_env(env, "HEYREACH_EMAIL"),
        "password": require_env(env, "HEYREACH_PASSWORD"),
        "rememberClient": False,
        "gaid": "GA1.1.720463839.1777924551",
    }
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json-patch+json",
        "Referer": "https://app.heyreach.io/",
        "User-Agent": "Mozilla/5.0",
        "X-Requested-With": "XMLHttpRequest",
    }
    response = post_json(AUTH_URL, payload, headers)
    raise_for_api_error(response, "Authentication")

    access_token = response.get("result", {}).get("accessToken")
    if not isinstance(access_token, str) or not access_token.strip():
        raise HeyreachError("Authentication succeeded but accessToken was missing")

    save_token(token_path, access_token)
    return response


def ensure_access_token(env: dict[str, str], token_path: Path) -> tuple[str, bool]:
    token = read_token(token_path)
    if is_token_valid(token):
        return token, False

    response = authenticate(env, token_path)
    token = response["result"]["accessToken"]
    return token, True


def get_nested(data: dict[str, Any], *path: str) -> Any:
    current: Any = data
    for key in path:
        if not isinstance(current, dict) or key not in current:
            return None
        current = current[key]
    return current


def create_scrape(
    token: str,
    linkedin_account_id: int,
    search_url: str,
    product_name: str,
    org_unit_id: str,
) -> dict[str, Any]:
    payload = {
        "linkedInAccountIds": [linkedin_account_id],
        "searchUrl": search_url,
        "listName": f"Automated Scraping - {product_name}",
        "checkOpenProfile": False,
    }
    headers = {
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json-patch+json",
        "Referer": "https://app.heyreach.io/",
        "User-Agent": "Mozilla/5.0",
        "X-Organization-Units": org_unit_id,
        "X-Requested-With": "XMLHttpRequest",
    }
    response = post_json(SCRAPE_URL, payload, headers)
    raise_for_api_error(response, "Scrape creation")
    return response


def fetch_accounts_page(
    env: dict[str, str],
    offset: int = 0,
    keyword: str = "",
    limit: int = 100,
) -> dict[str, Any]:
    payload = {
        "offset": offset,
        "keyword": keyword,
        "limit": min(limit, 100),
    }
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
        "X-API-KEY": require_env(env, "HEYREACH_API_KEY"),
    }
    return post_json(
        "https://api.heyreach.io/api/public/li_account/GetAll",
        payload,
        headers,
    )


def fetch_all_accounts(env: dict[str, str], keyword: str = "") -> list[dict[str, Any]]:
    accounts: list[dict[str, Any]] = []
    offset = 0
    limit = 100

    while True:
        page = fetch_accounts_page(env, offset=offset, keyword=keyword, limit=limit)
        items = page.get("items", [])
        if not isinstance(items, list):
            raise HeyreachError("Accounts response did not include a valid items array")

        accounts.extend(items)
        total_count = int(page.get("totalCount", len(accounts)))
        offset += len(items)

        if not items or offset >= total_count:
            break

    return accounts


def filter_valid_sales_nav_accounts(
    accounts: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    return [
        account
        for account in accounts
        if account.get("isValidNavigator") is True
        and account.get("authIsValid") is True
    ]


def extract_list_id(response: dict[str, Any]) -> str:
    candidates = (
        ("result", "linkedInUserList", "id"),
        ("linkedInUserList", "id"),
        ("result", "id"),
        ("id",),
    )
    for path in candidates:
        value = get_nested(response, *path)
        if value is not None:
            return str(value)
    raise HeyreachError("Could not find linkedInUserList.id in scrape response")


def fetch_list(
    env: dict[str, str],
    list_id: str,
    offset: int = 0,
    keyword: str = "",
    lead_profile_url: str = "",
    lead_linkedin_id: str = "",
    limit: int = 1000,
    created_from: str = "",
    created_to: str = "",
) -> dict[str, Any]:
    payload = {
        "listId": str(list_id),
        "offset": offset,
        "limit": min(limit, 1000),
    }
    if keyword:
        payload["keyword"] = keyword
    if lead_profile_url:
        payload["leadProfileUrl"] = lead_profile_url
    if lead_linkedin_id:
        payload["leadLinkedInId"] = lead_linkedin_id
    if created_from:
        payload["createdFrom"] = created_from
    if created_to:
        payload["createdTo"] = created_to

    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
        "X-API-KEY": require_env(env, "HEYREACH_API_KEY"),
    }
    return post_json(PUBLIC_LIST_URL, payload, headers)


def fetch_all_leads(
    env: dict[str, str],
    list_id: str,
    keyword: str = "",
    limit: int = 1000,
) -> dict[str, Any]:
    all_items: list[dict[str, Any]] = []
    offset = 0

    while True:
        page = fetch_list(
            env=env,
            list_id=list_id,
            offset=offset,
            keyword=keyword,
            limit=limit,
        )
        items = page.get("items", [])
        if not isinstance(items, list):
            raise HeyreachError("Lead list response did not include a valid items array")

        all_items.extend(items)
        total_count = int(page.get("totalCount", len(all_items)))
        offset += len(items)

        if not items or offset >= total_count:
            return {
                "listId": str(list_id),
                "totalCount": total_count,
                "items": all_items,
                "pagesFetched": max(1, (len(all_items) + limit - 1) // limit)
                if total_count
                else 1,
            }


def fetch_paginated_lists(
    token: str,
    org_unit_id: str = DEFAULT_ORG_UNIT_ID,
    page_number: int = 0,
    search_term: str = "",
) -> dict[str, Any]:
    params = urlencode(
        {
            "pageNumber": str(page_number),
            "searchTerm": search_term,
        }
    )
    headers = {
        "Accept": "application/json",
        "Authorization": f"Bearer {token}",
        "Cache-Control": "no-cache",
        "Expires": "Sat, 01 Jan 2000 00:00:00 GMT",
        "Origin": "https://app.heyreach.io",
        "Pragma": "no-cache",
        "Referer": "https://app.heyreach.io/",
        "User-Agent": "Mozilla/5.0",
        "X-Organization-Units": org_unit_id,
        "X-Requested-With": "XMLHttpRequest",
    }
    response = get_json(f"{LISTS_URL}?{params}", headers)
    raise_for_api_error(response, "LinkedIn user list lookup")
    return response


def fetch_list_status(
    token: str,
    list_id: str,
    org_unit_id: str = DEFAULT_ORG_UNIT_ID,
    max_pages: int = DEFAULT_LIST_STATUS_MAX_PAGES,
    search_term: str = "",
) -> dict[str, Any]:
    latest_total_count: int | None = None
    wanted_list_id = str(list_id)

    for page_number in range(max_pages):
        response = fetch_paginated_lists(
            token=token,
            org_unit_id=org_unit_id,
            page_number=page_number,
            search_term=search_term,
        )
        result = response.get("result", {})
        items = result.get("items", [])
        latest_total_count = to_int(result.get("totalCount"), latest_total_count)

        if not isinstance(items, list) or not items:
            break

        for item in items:
            if str(item.get("id")) == wanted_list_id:
                return normalize_list_status(
                    list_id=wanted_list_id,
                    item=item,
                    page_number=page_number,
                    total_count=latest_total_count,
                )

    return normalize_list_status(
        list_id=wanted_list_id,
        total_count=latest_total_count,
    )


def poll_list_until_finalized(
    env: dict[str, str],
    list_id: str,
    poll_interval: int,
    on_update: Any | None = None,
    token: str | None = None,
    org_unit_id: str = DEFAULT_ORG_UNIT_ID,
    token_path: Path = TOKEN_FILE,
) -> dict[str, Any]:
    observations: list[dict[str, Any]] = []
    started_at = time.monotonic()
    access_token = token or ensure_access_token(env, token_path)[0]

    while True:
        observation = fetch_list_status(
            token=access_token,
            list_id=list_id,
            org_unit_id=org_unit_id,
        )
        now = time.monotonic()
        observation["elapsedSeconds"] = round(now - started_at, 1)
        observation["pollCount"] = len(observations) + 1
        observations.append(observation)

        if callable(on_update):
            on_update(
                {
                    "listId": str(list_id),
                    "observation": observation,
                    "observations": observations.copy(),
                    "response": observation,
                }
            )

        if not observation["isRunning"]:
            return {
                "listId": str(list_id),
                "finalizedBecause": observation["finalizedBecause"],
                "observations": observations,
                "response": observation,
            }

        time.sleep(poll_interval)


def finalize_list(
    env: dict[str, str],
    list_id: str,
    poll_interval: int,
    token: str | None = None,
    org_unit_id: str = DEFAULT_ORG_UNIT_ID,
) -> dict[str, Any]:
    return poll_list_until_finalized(
        env=env,
        list_id=list_id,
        poll_interval=poll_interval,
        token=token,
        org_unit_id=org_unit_id,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="CLI for Heyreach auth, scraping, and list polling.",
    )
    parser.add_argument(
        "--env-file",
        default=str(ENV_FILE),
        help="Path to the .env file. Default: .env",
    )
    parser.add_argument(
        "--token-file",
        default=str(TOKEN_FILE),
        help="Where to read/write the access token. Default: access_token.txt",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    auth_parser = subparsers.add_parser(
        "auth",
        help="Ensure access_token.txt contains a fresh Heyreach access token.",
    )
    scrape_parser = subparsers.add_parser(
        "scrape",
        help="Authenticate if needed, run a scrape, then poll the list until it settles.",
    )
    scrape_parser.add_argument("linkedin_account_id", type=int)
    scrape_parser.add_argument("search_url")
    scrape_parser.add_argument("product_name")
    scrape_parser.add_argument(
        "--org-unit-id",
        default=DEFAULT_ORG_UNIT_ID,
        help="Heyreach X-Organization-Units header value. Default: 89701",
    )
    scrape_parser.add_argument(
        "--poll-interval",
        type=int,
        default=5,
        help="Seconds between list status checks. Default: 5",
    )
    scrape_parser.add_argument(
        "--no-wait",
        action="store_true",
        help="Create the scrape list and return immediately without polling.",
    )

    status_parser = subparsers.add_parser(
        "status",
        help="Check a Heyreach list and optionally keep polling until it settles.",
    )
    status_parser.add_argument("list_id")
    status_parser.add_argument(
        "--poll-interval",
        type=int,
        default=5,
        help="Seconds between list status checks. Default: 5",
    )
    status_parser.add_argument(
        "--watch",
        action="store_true",
        help="Keep polling using the lead-count settling rules.",
    )

    return parser


def print_json(data: dict[str, Any]) -> None:
    print(json.dumps(data, indent=2, ensure_ascii=True))


def handle_auth(args: argparse.Namespace, env: dict[str, str]) -> int:
    token_path = Path(args.token_file)
    token = read_token(token_path)
    refreshed = not is_token_valid(token)
    if refreshed:
        response = authenticate(env, token_path)
        token = response["result"]["accessToken"]

    expires_at = get_token_expiry(token)
    print_json(
        {
            "tokenFile": str(token_path),
            "refreshed": refreshed,
            "expiresAtUtc": expires_at.isoformat() if expires_at else None,
        }
    )
    return 0


def handle_scrape(args: argparse.Namespace, env: dict[str, str]) -> int:
    token, refreshed = ensure_access_token(env, Path(args.token_file))
    scrape_response = create_scrape(
        token=token,
        linkedin_account_id=args.linkedin_account_id,
        search_url=args.search_url,
        product_name=args.product_name,
        org_unit_id=args.org_unit_id,
    )
    list_id = extract_list_id(scrape_response)

    if args.no_wait:
        print_json(
            {
                "tokenRefreshed": refreshed,
                "listId": list_id,
                "scrapeResponse": scrape_response,
            }
        )
        return 0

    final_status = finalize_list(
        env=env,
        list_id=list_id,
        poll_interval=args.poll_interval,
        token=token,
        org_unit_id=args.org_unit_id,
    )
    print_json(
        {
            "tokenRefreshed": refreshed,
            "listId": list_id,
            "listName": f"Automated Scraping - {args.product_name}",
            "finalLeadCount": final_status["response"].get("totalCount", 0),
            "scrapeResponse": scrape_response,
            "status": final_status,
        }
    )
    return 0


def handle_status(args: argparse.Namespace, env: dict[str, str]) -> int:
    if args.watch:
        print_json(
            finalize_list(
                env=env,
                list_id=str(args.list_id),
                poll_interval=args.poll_interval,
            )
        )
        return 0

    print_json(fetch_list(env, str(args.list_id)))
    return 0


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    try:
        env = load_env(Path(args.env_file))
        if args.command == "auth":
            return handle_auth(args, env)
        if args.command == "scrape":
            return handle_scrape(args, env)
        if args.command == "status":
            return handle_status(args, env)
    except HeyreachError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
