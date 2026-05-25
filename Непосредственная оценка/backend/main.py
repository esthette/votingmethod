from __future__ import annotations

import random
import string
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field


BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

app = FastAPI(title="Direct Assessment Web App", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


sessions: dict[str, dict[str, Any]] = {}


class CriterionInput(BaseModel):
    name: str
    weight: float = Field(gt=0)


class CreateSessionRequest(BaseModel):
    title: str
    max_experts: int = Field(ge=1)
    objects: list[str]
    criteria: list[CriterionInput]


class JoinSessionRequest(BaseModel):
    nickname: str


class StartSessionRequest(BaseModel):
    admin_token: str


class VoteRequest(BaseModel):
    expert_id: str
    object: str
    criterion: str
    value: int = Field(ge=0, le=10)


class ConfirmRequest(BaseModel):
    expert_id: str


class WsConnection:
    def __init__(
        self,
        websocket: WebSocket,
        role: str,
        admin_token: str | None = None,
        expert_id: str | None = None,
    ) -> None:
        self.websocket = websocket
        self.role = role
        self.admin_token = admin_token
        self.expert_id = expert_id


class ConnectionManager:
    def __init__(self) -> None:
        self.connections: dict[str, list[WsConnection]] = {}

    async def connect(self, code: str, connection: WsConnection) -> None:
        await connection.websocket.accept()
        self.connections.setdefault(code, []).append(connection)

    def disconnect(self, code: str, connection: WsConnection) -> None:
        if code not in self.connections:
            return
        self.connections[code] = [
            existing for existing in self.connections[code] if existing is not connection
        ]
        if not self.connections[code]:
            del self.connections[code]

    async def broadcast_state(self, code: str) -> None:
        if code not in self.connections or code not in sessions:
            return

        stale: list[WsConnection] = []
        for connection in list(self.connections[code]):
            try:
                await connection.websocket.send_json(
                    {
                        "type": "state",
                        "session": serialize_session(
                            code=code,
                            role=connection.role,
                            admin_token=connection.admin_token,
                            expert_id=connection.expert_id,
                        ),
                    }
                )
            except RuntimeError:
                stale.append(connection)

        for connection in stale:
            self.disconnect(code, connection)


manager = ConnectionManager()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def gen_code() -> str:
    for _ in range(100):
        code = "".join(random.choices(string.digits, k=6))
        if code not in sessions:
            return code
    return str(random.randint(100000, 999999))


def clean_names(values: list[str], field_name: str) -> list[str]:
    cleaned = [value.strip() for value in values if value and value.strip()]
    if not cleaned:
        raise HTTPException(status_code=400, detail=f"{field_name}: укажите хотя бы одно значение")
    if len(set(cleaned)) != len(cleaned):
        raise HTTPException(status_code=400, detail=f"{field_name}: значения не должны повторяться")
    return cleaned


def validate_create_payload(payload: CreateSessionRequest) -> tuple[list[str], list[dict[str, Any]]]:
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="Название сессии не может быть пустым")

    objects = clean_names(payload.objects, "Объекты")
    criteria_names = clean_names([criterion.name for criterion in payload.criteria], "Критерии")

    criteria: list[dict[str, Any]] = []
    total_weight = 0.0
    for index, criterion in enumerate(payload.criteria):
        name = criteria_names[index]
        criteria.append({"name": name, "weight": float(criterion.weight)})
        total_weight += float(criterion.weight)

    if abs(total_weight - 100.0) > 0.1:
        raise HTTPException(
            status_code=400,
            detail=f"Сумма процентов = {round(total_weight, 2)}, должна быть 100",
        )

    return objects, criteria


def get_session_or_404(code: str) -> dict[str, Any]:
    session = sessions.get(code)
    if not session:
        raise HTTPException(status_code=404, detail="Сессия не найдена")
    return session


def ensure_admin(session: dict[str, Any], admin_token: str | None) -> None:
    if not admin_token or admin_token != session["admin_token"]:
        raise HTTPException(status_code=403, detail="Неверный токен администратора")


def get_expert_or_404(session: dict[str, Any], expert_id: str) -> dict[str, Any]:
    expert = session["experts"].get(expert_id)
    if not expert:
        raise HTTPException(status_code=404, detail="Эксперт не найден в этой сессии")
    return expert


def criterion_names(session: dict[str, Any]) -> list[str]:
    return [criterion["name"] for criterion in session["criteria"]]


def missing_votes(session: dict[str, Any], expert: dict[str, Any]) -> list[dict[str, str]]:
    missing: list[dict[str, str]] = []
    votes = expert["votes"]
    for obj in session["objects"]:
        for criterion in criterion_names(session):
            if votes.get(obj, {}).get(criterion) is None:
                missing.append({"object": obj, "criterion": criterion})
    return missing


def weighted_total(
    criteria: list[dict[str, Any]],
    values: dict[str, int | float | None],
) -> float | None:
    total = 0.0
    for criterion in criteria:
        value = values.get(criterion["name"])
        if value is None:
            return None
        total += float(value) * float(criterion["weight"]) / 100.0
    return round(total, 2)


def compute_results(session: dict[str, Any]) -> dict[str, Any]:
    criteria = session["criteria"]
    confirmed_experts = [
        expert for expert in session["experts"].values() if expert.get("voted") is True
    ]

    summary: list[dict[str, Any]] = []
    for obj in session["objects"]:
        averages: dict[str, float | None] = {}
        for criterion in criteria:
            name = criterion["name"]
            values = [
                expert["votes"].get(obj, {}).get(name)
                for expert in confirmed_experts
                if expert["votes"].get(obj, {}).get(name) is not None
            ]
            averages[name] = round(sum(values) / len(values), 2) if values else None

        summary.append(
            {
                "object": obj,
                "criteria": averages,
                "total": weighted_total(criteria, averages),
            }
        )

    expert_rows: list[dict[str, Any]] = []
    for expert in session["experts"].values():
        for obj in session["objects"]:
            values = {
                criterion["name"]: expert["votes"].get(obj, {}).get(criterion["name"])
                for criterion in criteria
            }
            expert_rows.append(
                {
                    "expert_id": expert["id"],
                    "expert": expert["nick"],
                    "confirmed": expert["voted"],
                    "object": obj,
                    "criteria": values,
                    "total": weighted_total(criteria, values),
                }
            )

    ranked = sorted(
        [row for row in summary if row["total"] is not None],
        key=lambda row: row["total"],
        reverse=True,
    )

    return {
        "confirmed_experts": len(confirmed_experts),
        "total_experts": len(session["experts"]),
        "summary": summary,
        "expert_rows": expert_rows,
        "ranking": ranked,
    }


def serialize_expert(
    expert: dict[str, Any],
    include_votes: bool = False,
) -> dict[str, Any]:
    data = {
        "id": expert["id"],
        "nick": expert["nick"],
        "voted": expert["voted"],
        "joined_at": expert["joined_at"],
    }
    if include_votes:
        data["votes"] = expert["votes"]
    return data


def serialize_session(
    code: str,
    role: str = "public",
    admin_token: str | None = None,
    expert_id: str | None = None,
) -> dict[str, Any]:
    session = get_session_or_404(code)
    is_admin = role == "admin" and admin_token == session["admin_token"]
    is_expert = expert_id in session["experts"]

    data: dict[str, Any] = {
        "code": code,
        "title": session["title"],
        "max_experts": session["max_experts"],
        "objects": session["objects"],
        "criteria": session["criteria"],
        "started": session["started"],
        "created_at": session["created_at"],
        "updated_at": session["updated_at"],
        "experts": [
            serialize_expert(expert, include_votes=is_admin)
            for expert in session["experts"].values()
        ],
    }

    if is_admin:
        data["role"] = "admin"
        data["results"] = compute_results(session)
    elif is_expert:
        expert = session["experts"][expert_id]
        data["role"] = "expert"
        data["current_expert"] = {
            **serialize_expert(expert, include_votes=True),
            "missing_votes": missing_votes(session, expert),
        }
    else:
        data["role"] = "public"

    return data


@app.post("/api/sessions")
async def create_session(payload: CreateSessionRequest) -> dict[str, Any]:
    objects, criteria = validate_create_payload(payload)
    code = gen_code()
    admin_token = str(uuid4())
    sessions[code] = {
        "code": code,
        "title": payload.title.strip(),
        "admin_token": admin_token,
        "max_experts": payload.max_experts,
        "objects": objects,
        "criteria": criteria,
        "experts": {},
        "started": False,
        "created_at": now_iso(),
        "updated_at": now_iso(),
    }

    return {
        "code": code,
        "admin_token": admin_token,
        "session": serialize_session(code, role="admin", admin_token=admin_token),
    }


@app.get("/api/sessions/{code}")
async def get_session(
    code: str,
    role: str = Query(default="public"),
    admin_token: str | None = Query(default=None),
    expert_id: str | None = Query(default=None),
) -> dict[str, Any]:
    return serialize_session(code, role=role, admin_token=admin_token, expert_id=expert_id)


@app.post("/api/sessions/{code}/experts")
async def join_session(code: str, payload: JoinSessionRequest) -> dict[str, Any]:
    session = get_session_or_404(code)
    nickname = payload.nickname.strip()
    if not nickname:
        raise HTTPException(status_code=400, detail="Ник не может быть пустым")
    if len(session["experts"]) >= session["max_experts"]:
        raise HTTPException(status_code=400, detail="Сессия уже заполнена экспертами")

    expert_id = str(uuid4())
    session["experts"][expert_id] = {
        "id": expert_id,
        "nick": nickname,
        "voted": False,
        "votes": {},
        "joined_at": now_iso(),
    }
    session["updated_at"] = now_iso()
    await manager.broadcast_state(code)

    return {
        "code": code,
        "expert_id": expert_id,
        "session": serialize_session(code, role="expert", expert_id=expert_id),
    }


@app.post("/api/sessions/{code}/start")
async def start_session(code: str, payload: StartSessionRequest) -> dict[str, Any]:
    session = get_session_or_404(code)
    ensure_admin(session, payload.admin_token)
    session["started"] = True
    session["updated_at"] = now_iso()
    await manager.broadcast_state(code)
    return {"ok": True, "session": serialize_session(code, role="admin", admin_token=payload.admin_token)}


@app.post("/api/sessions/{code}/votes")
async def save_vote(code: str, payload: VoteRequest) -> dict[str, Any]:
    session = get_session_or_404(code)
    expert = get_expert_or_404(session, payload.expert_id)

    if not session["started"]:
        raise HTTPException(status_code=400, detail="Сессия еще не начата")
    if expert["voted"]:
        raise HTTPException(status_code=400, detail="Оценки уже подтверждены")
    if payload.object not in session["objects"]:
        raise HTTPException(status_code=400, detail="Объект не найден")
    if payload.criterion not in criterion_names(session):
        raise HTTPException(status_code=400, detail="Критерий не найден")

    expert["votes"].setdefault(payload.object, {})[payload.criterion] = payload.value
    session["updated_at"] = now_iso()
    await manager.broadcast_state(code)
    return {
        "ok": True,
        "session": serialize_session(code, role="expert", expert_id=payload.expert_id),
    }


@app.post("/api/sessions/{code}/confirm")
async def confirm_votes(code: str, payload: ConfirmRequest) -> dict[str, Any]:
    session = get_session_or_404(code)
    expert = get_expert_or_404(session, payload.expert_id)

    if not session["started"]:
        raise HTTPException(status_code=400, detail="Сессия еще не начата")

    missing = missing_votes(session, expert)
    if missing:
        raise HTTPException(
            status_code=400,
            detail={"message": "Заполните все оценки перед отправкой", "missing": missing},
        )

    expert["voted"] = True
    session["updated_at"] = now_iso()
    await manager.broadcast_state(code)
    return {
        "ok": True,
        "session": serialize_session(code, role="expert", expert_id=payload.expert_id),
    }


@app.get("/api/sessions/{code}/results")
async def get_results(
    code: str,
    admin_token: str = Query(...),
) -> dict[str, Any]:
    session = get_session_or_404(code)
    ensure_admin(session, admin_token)
    return {
        "code": code,
        "title": session["title"],
        "objects": session["objects"],
        "criteria": session["criteria"],
        "results": compute_results(session),
    }


@app.websocket("/ws/{code}")
async def session_websocket(
    websocket: WebSocket,
    code: str,
    role: str = Query(default="public"),
    admin_token: str | None = Query(default=None),
    expert_id: str | None = Query(default=None),
) -> None:
    if code not in sessions:
        await websocket.accept()
        await websocket.send_json({"type": "error", "message": "Сессия не найдена"})
        await websocket.close()
        return

    connection = WsConnection(
        websocket=websocket,
        role=role,
        admin_token=admin_token,
        expert_id=expert_id,
    )
    await manager.connect(code, connection)
    await websocket.send_json(
        {
            "type": "state",
            "session": serialize_session(
                code=code,
                role=role,
                admin_token=admin_token,
                expert_id=expert_id,
            ),
        }
    )

    try:
        while True:
            await websocket.receive_text()
            await websocket.send_json(
                {
                    "type": "state",
                    "session": serialize_session(
                        code=code,
                        role=role,
                        admin_token=admin_token,
                        expert_id=expert_id,
                    ),
                }
            )
    except WebSocketDisconnect:
        manager.disconnect(code, connection)


app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/{path:path}")
async def spa_fallback(path: str) -> FileResponse:
    requested = FRONTEND_DIR / path
    if requested.is_file():
        return FileResponse(requested)
    return FileResponse(FRONTEND_DIR / "index.html")
