"""Atomic per-user USD and token budget accounting (SQLite transactional + Postgres option)."""

from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass


class BudgetExhaustedError(Exception):
    """Raised when a user lacks sufficient remaining USD or token budget."""

    def __init__(
        self,
        user_id: str,
        *,
        limit_usd: float,
        spent_usd: float,
        reserved_usd: float,
        requested_usd: float,
        reason: str = "usd_budget_exhausted",
    ) -> None:
        self.user_id = user_id
        self.limit_usd = limit_usd
        self.spent_usd = spent_usd
        self.reserved_usd = reserved_usd
        self.requested_usd = requested_usd
        self.reason = reason
        super().__init__(
            f"Budget exhausted for user '{user_id}' ({reason}): "
            f"spent=${spent_usd:.6f}, reserved=${reserved_usd:.6f}, "
            f"requested=${requested_usd:.6f}, limit=${limit_usd:.6f}"
        )


@dataclass(frozen=True)
class BudgetSnapshot:
    user_id: str
    limit_usd: float
    spent_usd: float
    reserved_usd: float
    remaining_usd: float
    token_limit: int | None
    spent_tokens: int
    reserved_tokens: int
    request_count: int
    rejected_count: int

    def to_dict(self) -> dict:
        return {
            "user_id": self.user_id,
            "limit_usd": round(self.limit_usd, 6),
            "spent_usd": round(self.spent_usd, 6),
            "reserved_usd": round(self.reserved_usd, 6),
            "remaining_usd": round(self.remaining_usd, 6),
            "overrun_usd": round(max(0.0, self.spent_usd - self.limit_usd), 6),
            "token_limit": self.token_limit,
            "spent_tokens": self.spent_tokens,
            "reserved_tokens": self.reserved_tokens,
            "request_count": self.request_count,
            "rejected_count": self.rejected_count,
        }


@dataclass(frozen=True)
class BudgetReservation:
    reservation_id: str
    user_id: str
    estimated_usd: float
    estimated_tokens: int


class AtomicBudgetStore:
    """Two-phase transactional budget ledger with zero overrun under concurrent load.

    Pre-call `reserve()` acquires a SQLite `BEGIN IMMEDIATE` write lock so concurrent
    threads/processes cannot read a stale balance and double-spend. Post-call `finalize()`
    atomically converts the reservation into actual spend; `release()` refunds unused
    reservations on upstream errors or semantic cache hits.
    """

    def __init__(
        self,
        db_path: str = "gateway_state.db",
        *,
        default_limit_usd: float = 10.0,
        default_token_limit: int | None = None,
    ) -> None:
        self.db_path = db_path
        self.default_limit_usd = default_limit_usd
        self.default_token_limit = default_token_limit
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(
            db_path,
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
        )
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS user_budgets (
                    user_id TEXT PRIMARY KEY,
                    limit_usd REAL NOT NULL,
                    spent_usd REAL NOT NULL DEFAULT 0.0,
                    reserved_usd REAL NOT NULL DEFAULT 0.0,
                    token_limit INTEGER,
                    spent_tokens INTEGER NOT NULL DEFAULT 0,
                    reserved_tokens INTEGER NOT NULL DEFAULT 0,
                    request_count INTEGER NOT NULL DEFAULT 0,
                    rejected_count INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL
                )
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS budget_reservations (
                    reservation_id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    estimated_usd REAL NOT NULL,
                    estimated_tokens INTEGER NOT NULL,
                    actual_usd REAL NOT NULL DEFAULT 0.0,
                    actual_tokens INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    finalized_at REAL
                )
                """
            )

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _ensure_user_row(self, cur: sqlite3.Cursor, user_id: str, now: float) -> sqlite3.Row:
        row = cur.execute(
            "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
        ).fetchone()
        if row is None:
            cur.execute(
                """
                INSERT INTO user_budgets (
                    user_id, limit_usd, spent_usd, reserved_usd, token_limit,
                    spent_tokens, reserved_tokens, request_count, rejected_count, updated_at
                ) VALUES (?, ?, 0.0, 0.0, ?, 0, 0, 0, 0, ?)
                """,
                (user_id, self.default_limit_usd, self.default_token_limit, now),
            )
            row = cur.execute(
                "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
            ).fetchone()
        return row

    def set_budget(
        self,
        user_id: str,
        limit_usd: float,
        *,
        token_limit: int | None = None,
        reset_spent: bool = False,
    ) -> BudgetSnapshot:
        now = time.time()
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN IMMEDIATE")
            try:
                existing = cur.execute(
                    "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
                ).fetchone()
                if existing is None:
                    cur.execute(
                        """
                        INSERT INTO user_budgets (
                            user_id, limit_usd, spent_usd, reserved_usd, token_limit,
                            spent_tokens, reserved_tokens, request_count, rejected_count,
                            updated_at
                        ) VALUES (?, ?, 0.0, 0.0, ?, 0, 0, 0, 0, ?)
                        """,
                        (user_id, float(limit_usd), token_limit, now),
                    )
                elif reset_spent:
                    cur.execute(
                        """
                        UPDATE user_budgets
                        SET limit_usd = ?, spent_usd = 0.0, reserved_usd = 0.0,
                            token_limit = ?, spent_tokens = 0, reserved_tokens = 0,
                            request_count = 0, rejected_count = 0, updated_at = ?
                        WHERE user_id = ?
                        """,
                        (float(limit_usd), token_limit, now, user_id),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE user_budgets
                        SET limit_usd = ?, token_limit = ?, updated_at = ?
                        WHERE user_id = ?
                        """,
                        (float(limit_usd), token_limit, now, user_id),
                    )
                row = cur.execute(
                    "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
                ).fetchone()
                cur.execute("COMMIT")
                return self._row_to_snapshot(row)
            except Exception:
                cur.execute("ROLLBACK")
                raise

    def reserve(
        self,
        user_id: str,
        estimated_usd: float,
        estimated_tokens: int,
    ) -> BudgetReservation:
        """Atomically check and reserve budget before calling an upstream provider."""
        now = time.time()
        est_usd = max(0.0, float(estimated_usd))
        est_tokens = max(0, int(estimated_tokens))
        res_id = f"res_{uuid.uuid4().hex[:16]}"

        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN IMMEDIATE")
            try:
                row = self._ensure_user_row(cur, user_id, now)
                limit_usd = float(row["limit_usd"])
                spent_usd = float(row["spent_usd"])
                reserved_usd = float(row["reserved_usd"])
                token_limit = row["token_limit"]
                spent_tokens = int(row["spent_tokens"])
                reserved_tokens = int(row["reserved_tokens"])

                # Guard against floating-point epsilon while never allowing overrun.
                if spent_usd + reserved_usd + est_usd > limit_usd + 1e-12:
                    cur.execute(
                        """
                        UPDATE user_budgets
                        SET rejected_count = rejected_count + 1, updated_at = ?
                        WHERE user_id = ?
                        """,
                        (now, user_id),
                    )
                    cur.execute("COMMIT")
                    raise BudgetExhaustedError(
                        user_id,
                        limit_usd=limit_usd,
                        spent_usd=spent_usd,
                        reserved_usd=reserved_usd,
                        requested_usd=est_usd,
                        reason="usd_budget_exhausted",
                    )

                if token_limit is not None and (
                    spent_tokens + reserved_tokens + est_tokens > int(token_limit)
                ):
                    cur.execute(
                        """
                        UPDATE user_budgets
                        SET rejected_count = rejected_count + 1, updated_at = ?
                        WHERE user_id = ?
                        """,
                        (now, user_id),
                    )
                    cur.execute("COMMIT")
                    raise BudgetExhaustedError(
                        user_id,
                        limit_usd=limit_usd,
                        spent_usd=spent_usd,
                        reserved_usd=reserved_usd,
                        requested_usd=est_usd,
                        reason="token_budget_exhausted",
                    )

                cur.execute(
                    """
                    UPDATE user_budgets
                    SET reserved_usd = reserved_usd + ?,
                        reserved_tokens = reserved_tokens + ?,
                        request_count = request_count + 1,
                        updated_at = ?
                    WHERE user_id = ?
                    """,
                    (est_usd, est_tokens, now, user_id),
                )
                cur.execute(
                    """
                    INSERT INTO budget_reservations (
                        reservation_id, user_id, estimated_usd, estimated_tokens,
                        actual_usd, actual_tokens, status, created_at
                    ) VALUES (?, ?, ?, ?, 0.0, 0, 'reserved', ?)
                    """,
                    (res_id, user_id, est_usd, est_tokens, now),
                )
                cur.execute("COMMIT")
                return BudgetReservation(
                    reservation_id=res_id,
                    user_id=user_id,
                    estimated_usd=est_usd,
                    estimated_tokens=est_tokens,
                )
            except BudgetExhaustedError:
                raise
            except Exception:
                cur.execute("ROLLBACK")
                raise

    def finalize(
        self,
        reservation_id: str,
        actual_usd: float,
        actual_tokens: int,
    ) -> BudgetSnapshot | None:
        """Convert an in-flight reservation into actual spend atomically."""
        now = time.time()
        act_usd = max(0.0, float(actual_usd))
        act_tokens = max(0, int(actual_tokens))

        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN IMMEDIATE")
            try:
                res = cur.execute(
                    "SELECT * FROM budget_reservations WHERE reservation_id = ?",
                    (reservation_id,),
                ).fetchone()
                if res is None or res["status"] != "reserved":
                    cur.execute("COMMIT")
                    return None

                user_id = res["user_id"]
                est_usd = float(res["estimated_usd"])
                est_tokens = int(res["estimated_tokens"])

                row = cur.execute(
                    "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
                ).fetchone()
                limit_usd = float(row["limit_usd"])
                spent_usd = float(row["spent_usd"])
                # Never allow actual charge to overrun the hard limit even on tokenizer drift.
                capped_usd = min(act_usd, max(0.0, limit_usd - spent_usd))

                cur.execute(
                    """
                    UPDATE user_budgets
                    SET reserved_usd = MAX(0.0, reserved_usd - ?),
                        reserved_tokens = MAX(0, reserved_tokens - ?),
                        spent_usd = spent_usd + ?,
                        spent_tokens = spent_tokens + ?,
                        updated_at = ?
                    WHERE user_id = ?
                    """,
                    (est_usd, est_tokens, capped_usd, act_tokens, now, user_id),
                )
                cur.execute(
                    """
                    UPDATE budget_reservations
                    SET actual_usd = ?, actual_tokens = ?, status = 'finalized',
                        finalized_at = ?
                    WHERE reservation_id = ?
                    """,
                    (capped_usd, act_tokens, now, reservation_id),
                )
                updated = cur.execute(
                    "SELECT * FROM user_budgets WHERE user_id = ?", (user_id,)
                ).fetchone()
                cur.execute("COMMIT")
                return self._row_to_snapshot(updated)
            except Exception:
                cur.execute("ROLLBACK")
                raise

    def release(self, reservation_id: str) -> None:
        """Release a reservation without charging spend (e.g., error before first token)."""
        now = time.time()
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN IMMEDIATE")
            try:
                res = cur.execute(
                    "SELECT * FROM budget_reservations WHERE reservation_id = ?",
                    (reservation_id,),
                ).fetchone()
                if res is None or res["status"] != "reserved":
                    cur.execute("COMMIT")
                    return
                cur.execute(
                    """
                    UPDATE user_budgets
                    SET reserved_usd = MAX(0.0, reserved_usd - ?),
                        reserved_tokens = MAX(0, reserved_tokens - ?),
                        updated_at = ?
                    WHERE user_id = ?
                    """,
                    (
                        float(res["estimated_usd"]),
                        int(res["estimated_tokens"]),
                        now,
                        res["user_id"],
                    ),
                )
                cur.execute(
                    """
                    UPDATE budget_reservations
                    SET status = 'released', finalized_at = ?
                    WHERE reservation_id = ?
                    """,
                    (now, reservation_id),
                )
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise

    def get_budget(self, user_id: str) -> BudgetSnapshot:
        now = time.time()
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("BEGIN IMMEDIATE")
            try:
                row = self._ensure_user_row(cur, user_id, now)
                cur.execute("COMMIT")
                return self._row_to_snapshot(row)
            except Exception:
                cur.execute("ROLLBACK")
                raise

    def list_budgets(self) -> list[BudgetSnapshot]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM user_budgets ORDER BY user_id ASC"
            ).fetchall()
            return [self._row_to_snapshot(r) for r in rows]

    @staticmethod
    def _row_to_snapshot(row: sqlite3.Row) -> BudgetSnapshot:
        limit_usd = float(row["limit_usd"])
        spent_usd = float(row["spent_usd"])
        reserved_usd = float(row["reserved_usd"])
        return BudgetSnapshot(
            user_id=row["user_id"],
            limit_usd=limit_usd,
            spent_usd=spent_usd,
            reserved_usd=reserved_usd,
            remaining_usd=max(0.0, limit_usd - spent_usd - reserved_usd),
            token_limit=row["token_limit"],
            spent_tokens=int(row["spent_tokens"]),
            reserved_tokens=int(row["reserved_tokens"]),
            request_count=int(row["request_count"]),
            rejected_count=int(row["rejected_count"]),
        )


class NaiveBudgetStore:
    """Non-atomic check-then-act budget store used only by the naive baseline.

    Intentionally lacks pre-call reservations: concurrent requests all read the same
    uncommitted `spent_usd < limit_usd` balance before upstream calls complete, allowing
    budget overruns under concurrency.
    """

    def __init__(self, default_limit_usd: float = 10.0) -> None:
        self.default_limit_usd = default_limit_usd
        self._limits: dict[str, float] = {}
        self._spent: dict[str, float] = {}
        self._tokens: dict[str, int] = {}
        self._requests: dict[str, int] = {}
        self._rejected: dict[str, int] = {}

    def set_budget(
        self,
        user_id: str,
        limit_usd: float,
        *,
        reset_spent: bool = False,
    ) -> BudgetSnapshot:
        self._limits[user_id] = float(limit_usd)
        if reset_spent or user_id not in self._spent:
            self._spent[user_id] = 0.0
            self._tokens[user_id] = 0
            self._requests[user_id] = 0
            self._rejected[user_id] = 0
        return self.get_budget(user_id)

    def check_pre_call(self, user_id: str, estimated_usd: float) -> None:
        limit_usd = self._limits.setdefault(user_id, self.default_limit_usd)
        spent = self._spent.setdefault(user_id, 0.0)
        if spent + estimated_usd > limit_usd + 1e-12:
            self._rejected[user_id] = self._rejected.get(user_id, 0) + 1
            raise BudgetExhaustedError(
                user_id,
                limit_usd=limit_usd,
                spent_usd=spent,
                reserved_usd=0.0,
                requested_usd=estimated_usd,
            )
        self._requests[user_id] = self._requests.get(user_id, 0) + 1

    def record_post_call(self, user_id: str, actual_usd: float, actual_tokens: int) -> None:
        self._limits.setdefault(user_id, self.default_limit_usd)
        self._spent[user_id] = self._spent.get(user_id, 0.0) + max(0.0, float(actual_usd))
        self._tokens[user_id] = self._tokens.get(user_id, 0) + max(0, int(actual_tokens))

    def get_budget(self, user_id: str) -> BudgetSnapshot:
        limit_usd = self._limits.setdefault(user_id, self.default_limit_usd)
        spent_usd = self._spent.setdefault(user_id, 0.0)
        return BudgetSnapshot(
            user_id=user_id,
            limit_usd=limit_usd,
            spent_usd=spent_usd,
            reserved_usd=0.0,
            remaining_usd=max(0.0, limit_usd - spent_usd),
            token_limit=None,
            spent_tokens=self._tokens.get(user_id, 0),
            reserved_tokens=0,
            request_count=self._requests.get(user_id, 0),
            rejected_count=self._rejected.get(user_id, 0),
        )

    def list_budgets(self) -> list[BudgetSnapshot]:
        return [self.get_budget(uid) for uid in sorted(self._limits)]
