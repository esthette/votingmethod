const app = document.querySelector("#app");

const state = {
  session: null,
  ws: null,
  wsKey: "",
  route: null,
};

function routeInfo() {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const url = new URL(raw, window.location.origin);
  return { path: url.pathname, params: url.searchParams };
}

function shell(content, actions = "") {
  return `
    <main class="app-shell">
      <header class="topbar">
        <a class="brand" href="#/">
          <strong>Непосредственная оценка</strong>
          <span>сессии, эксперты, итоговые баллы</span>
        </a>
        <nav class="nav-actions">
          ${actions || `<a class="btn secondary" href="#/create">Создать</a><a class="btn secondary" href="#/join">Присоединиться</a>`}
        </nav>
      </header>
      ${content}
    </main>
    <div id="toast" class="toast hidden"></div>
  `;
}

function showToast(message, type = "") {
  const toast = document.querySelector("#toast");
  if (!toast) return;
  toast.textContent = message;
  toast.className = `toast ${type}`.trim();
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => {
    toast.classList.add("hidden");
  }, 3600);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(formatApiError(payload.detail || "Ошибка запроса"));
  }
  return payload;
}

function formatApiError(detail) {
  if (typeof detail === "string") return detail;
  if (detail && typeof detail.message === "string") return detail.message;
  if (Array.isArray(detail)) return detail.map((item) => item.msg || item.message).join("; ");
  return "Ошибка запроса";
}

function closeSocket() {
  if (state.ws) {
    state.ws.close();
    state.ws = null;
    state.wsKey = "";
  }
}

function connectSocket(code, role, params = {}) {
  const search = new URLSearchParams({ role, ...params });
  const key = `${code}:${role}:${search.toString()}`;
  if (state.ws && state.wsKey === key) return;
  closeSocket();

  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${protocol}://${window.location.host}/ws/${code}?${search}`);
  state.ws = ws;
  state.wsKey = key;

  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "state") {
      state.session = message.session;
      refreshLiveView();
    }
    if (message.type === "error") {
      showToast(message.message, "error");
    }
  };

  ws.onclose = () => {
    if (state.ws === ws) {
      state.ws = null;
      state.wsKey = "";
    }
  };
}

function refreshLiveView() {
  if (!state.route) return;
  if (state.route.path === "/admin") updateAdminView();
  if (state.route.path === "/vote") updateVoteView();
  if (state.route.path === "/results") updateResultsView();
}

function parseCsv(value) {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCriteria(value) {
  return parseCsv(value).map((item) => {
    const [name, rawWeight] = item.split(":");
    if (!name || rawWeight === undefined) {
      throw new Error("Критерии вводятся в формате Название:Процент");
    }
    const weight = Number(rawWeight.trim().replace(",", "."));
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new Error("Процент критерия должен быть числом больше 0");
    }
    return { name: name.trim(), weight };
  });
}

function renderHome() {
  closeSocket();
  app.innerHTML = shell(`
    <section class="hero">
      <div class="panel">
        <h1>Метод непосредственной оценки в веб-приложении</h1>
        <p class="lead">
          Администратор создает сессию, эксперты подключаются по коду,
          выставляют оценки от 0 до 10, а итоговая таблица считается с учетом весов критериев.
        </p>
        <div class="grid two">
          <a class="card choice" href="#/create">
            <span>
              <h2>Создать сессию</h2>
              <p>Настройте объекты, критерии и количество экспертов.</p>
            </span>
            <span class="btn primary">Перейти к созданию</span>
          </a>
          <a class="card choice" href="#/join">
            <span>
              <h2>Подключиться</h2>
              <p>Введите ник и шестизначный код, полученный от администратора.</p>
            </span>
            <span class="btn secondary">Войти как эксперт</span>
          </a>
        </div>
      </div>
      <aside class="card stack">
        <h2>Как идет сессия</h2>
        <div class="stack">
          <span class="pill primary">1. Админ создает код</span>
          <span class="pill">2. Эксперты подключаются</span>
          <span class="pill">3. Админ запускает голосование</span>
          <span class="pill success">4. Итоги обновляются онлайн</span>
        </div>
      </aside>
    </section>
  `);
}

function renderCreate() {
  closeSocket();
  app.innerHTML = shell(
    `
      <section class="panel">
        <div class="between">
          <div>
            <h1>Создание сессии</h1>
            <p class="lead">Заполните параметры оценки. Сумма весов критериев должна быть равна 100.</p>
          </div>
        </div>
        <form id="createForm" class="stack">
          <div class="grid two">
            <div class="field">
              <label for="title">Название сессии</label>
              <input id="title" required placeholder="Например: Оценка поставщиков" />
            </div>
            <div class="field">
              <label for="maxExperts">Количество экспертов</label>
              <input id="maxExperts" type="number" min="1" value="3" required />
            </div>
          </div>
          <div class="field">
            <label for="objects">Объекты через запятую</label>
            <textarea id="objects" required placeholder="Объект 1, Объект 2, Объект 3"></textarea>
            <span class="hint">Названия не должны повторяться.</span>
          </div>
          <div class="field">
            <label for="criteria">Критерии и проценты через запятую</label>
            <textarea id="criteria" required placeholder="Качество:40, Обслуживание:25, Цена:25, Парковка:10"></textarea>
            <span class="hint">Формат соответствует исходному Telegram-боту.</span>
          </div>
          <div class="row wrap">
            <button class="btn primary" type="submit">Создать сессию</button>
            <a class="btn secondary" href="#/">Назад</a>
          </div>
        </form>
      </section>
    `,
    `<a class="btn secondary" href="#/">Главная</a><a class="btn secondary" href="#/join">Присоединиться</a>`,
  );

  document.querySelector("#createForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = document.querySelector("#title").value.trim();
    const maxExperts = Number(document.querySelector("#maxExperts").value);
    const objects = parseCsv(document.querySelector("#objects").value);

    try {
      const criteria = parseCriteria(document.querySelector("#criteria").value);
      const weightSum = criteria.reduce((sum, item) => sum + item.weight, 0);
      if (Math.abs(weightSum - 100) > 0.1) {
        throw new Error(`Сумма процентов = ${weightSum.toFixed(2)}, должна быть 100`);
      }
      const payload = await api("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          title,
          max_experts: maxExperts,
          objects,
          criteria,
        }),
      });
      localStorage.setItem(`admin:${payload.code}`, payload.admin_token);
      window.location.hash = `/admin?code=${payload.code}&admin_token=${payload.admin_token}`;
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

function renderJoin() {
  closeSocket();
  app.innerHTML = shell(
    `
      <section class="panel">
        <h1>Подключение эксперта</h1>
        <p class="lead">Введите ник и код сессии. После старта сессии откроется форма оценки.</p>
        <form id="joinForm" class="stack">
          <div class="grid two">
            <div class="field">
              <label for="nick">Ник</label>
              <input id="nick" required placeholder="Например: Иван" />
            </div>
            <div class="field">
              <label for="code">Код сессии</label>
              <input id="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="123456" />
            </div>
          </div>
          <div class="row wrap">
            <button class="btn primary" type="submit">Присоединиться</button>
            <a class="btn secondary" href="#/">Назад</a>
          </div>
        </form>
      </section>
    `,
    `<a class="btn secondary" href="#/">Главная</a><a class="btn secondary" href="#/create">Создать</a>`,
  );

  document.querySelector("#joinForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const nickname = document.querySelector("#nick").value.trim();
    const code = document.querySelector("#code").value.trim();
    try {
      const payload = await api(`/api/sessions/${code}/experts`, {
        method: "POST",
        body: JSON.stringify({ nickname }),
      });
      localStorage.setItem(`expert:${code}`, payload.expert_id);
      window.location.hash = `/vote?code=${code}&expert_id=${payload.expert_id}`;
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

async function renderAdmin() {
  const code = state.route.params.get("code");
  const token = state.route.params.get("admin_token") || localStorage.getItem(`admin:${code}`);
  if (!code || !token) {
    closeSocket();
    app.innerHTML = shell(`<section class="empty">Не найден код сессии или токен администратора.</section>`);
    return;
  }

  app.innerHTML = shell(
    `
      <section class="panel stack">
        <div id="adminView" class="stack">
          <div class="empty">Загрузка сессии...</div>
        </div>
      </section>
    `,
    `<a class="btn secondary" href="#/">Главная</a><a class="btn secondary" href="#/results?code=${code}&admin_token=${token}">Результаты</a>`,
  );

  try {
    const payload = await api(
      `/api/sessions/${code}?role=admin&admin_token=${encodeURIComponent(token)}`,
    );
    state.session = payload;
    updateAdminView();
    connectSocket(code, "admin", { admin_token: token });
  } catch (error) {
    document.querySelector("#adminView").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function updateAdminView() {
  const container = document.querySelector("#adminView");
  const session = state.session;
  if (!container || !session) return;
  const code = session.code;
  const token = state.route.params.get("admin_token") || localStorage.getItem(`admin:${code}`);
  const expertCount = session.experts.length;
  const readyCount = session.experts.filter((expert) => expert.voted).length;
  const progress = session.max_experts ? Math.round((expertCount / session.max_experts) * 100) : 0;

  container.innerHTML = `
    <div class="between">
      <div>
        <h1>${escapeHtml(session.title)}</h1>
        <p class="lead">Код для подключения экспертов:</p>
        <div class="row wrap">
          <span class="session-code">${escapeHtml(code)}</span>
          <button id="copyCode" class="btn secondary" type="button">Скопировать код</button>
        </div>
      </div>
      <div class="stack">
        <span class="pill ${session.started ? "success" : "warning"}">${session.started ? "Сессия начата" : "Ожидает старта"}</span>
        <button id="startSession" class="btn primary" type="button" ${session.started ? "disabled" : ""}>Начать сессию</button>
      </div>
    </div>

    <div class="grid three">
      <div class="card">
        <h3>Эксперты</h3>
        <strong>${expertCount}/${session.max_experts}</strong>
        <div class="progress-bar" aria-hidden="true"><span style="width:${Math.min(progress, 100)}%"></span></div>
      </div>
      <div class="card">
        <h3>Объекты</h3>
        <strong>${session.objects.length}</strong>
      </div>
      <div class="card">
        <h3>Отправили оценки</h3>
        <strong>${readyCount}/${expertCount}</strong>
      </div>
    </div>

    <div class="card stack">
      <div class="between">
        <h2>Подключенные эксперты</h2>
        <span class="small">Обновляется через WebSocket</span>
      </div>
      ${
        expertCount
          ? `<div class="expert-list">${session.experts
              .map(
                (expert) => `
                  <div class="expert-item">
                    <strong>${escapeHtml(expert.nick)}</strong>
                    <span class="pill ${expert.voted ? "success" : "warning"}">${expert.voted ? "Готово" : "В работе"}</span>
                  </div>
                `,
              )
              .join("")}</div>`
          : `<div class="empty">Эксперты еще не подключились.</div>`
      }
    </div>

    <div class="card stack">
      <div class="between">
        <h2>Итоги</h2>
        <a class="btn secondary" href="#/results?code=${code}&admin_token=${token}">Открыть страницу результатов</a>
      </div>
      ${renderSummaryTable(session.results)}
    </div>
  `;

  document.querySelector("#copyCode")?.addEventListener("click", async () => {
    await navigator.clipboard.writeText(code).catch(() => null);
    showToast("Код скопирован", "success");
  });

  document.querySelector("#startSession")?.addEventListener("click", async () => {
    try {
      const payload = await api(`/api/sessions/${code}/start`, {
        method: "POST",
        body: JSON.stringify({ admin_token: token }),
      });
      state.session = payload.session;
      updateAdminView();
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

async function renderVote() {
  const code = state.route.params.get("code");
  const expertId = state.route.params.get("expert_id") || localStorage.getItem(`expert:${code}`);
  if (!code || !expertId) {
    closeSocket();
    app.innerHTML = shell(`<section class="empty">Не найден код сессии или идентификатор эксперта.</section>`);
    return;
  }

  app.innerHTML = shell(
    `
      <section class="panel stack">
        <div id="voteView" class="stack">
          <div class="empty">Загрузка формы оценки...</div>
        </div>
      </section>
    `,
    `<a class="btn secondary" href="#/">Главная</a>`,
  );

  try {
    const payload = await api(
      `/api/sessions/${code}?role=expert&expert_id=${encodeURIComponent(expertId)}`,
    );
    state.session = payload;
    updateVoteView();
    connectSocket(code, "expert", { expert_id: expertId });
  } catch (error) {
    document.querySelector("#voteView").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function updateVoteView() {
  const container = document.querySelector("#voteView");
  const session = state.session;
  if (!container || !session) return;

  const expert = session.current_expert;
  if (!expert) {
    container.innerHTML = `<div class="empty">Эксперт не найден в этой сессии.</div>`;
    return;
  }

  const totalPairs = session.objects.length * session.criteria.length;
  const donePairs = totalPairs - expert.missing_votes.length;
  const progress = totalPairs ? Math.round((donePairs / totalPairs) * 100) : 0;

  if (!session.started) {
    container.innerHTML = `
      <div class="between">
        <div>
          <h1>${escapeHtml(session.title)}</h1>
          <p class="lead">Вы подключены как ${escapeHtml(expert.nick)}. Ожидайте старта сессии администратором.</p>
        </div>
        <span class="pill warning">Ожидание</span>
      </div>
      <div class="card">
        <h3>Код сессии</h3>
        <span class="session-code">${escapeHtml(session.code)}</span>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="between">
      <div>
        <h1>${escapeHtml(session.title)}</h1>
        <p class="lead">Оцените каждый объект по каждому критерию от 0 до 10.</p>
      </div>
      <span class="pill ${expert.voted ? "success" : "primary"}">${expert.voted ? "Отправлено" : `${donePairs}/${totalPairs}`}</span>
    </div>
    <div class="progress-bar" aria-hidden="true"><span style="width:${progress}%"></span></div>
    <div class="vote-section">
      ${session.objects
        .map(
          (objectName) => `
          <div class="vote-card">
            <h3>${escapeHtml(objectName)}</h3>
            ${session.criteria
              .map((criterion) => {
                const selected = expert.votes?.[objectName]?.[criterion.name];
                return `
                  <div class="criterion-row">
                    <div>
                      <strong>${escapeHtml(criterion.name)}</strong>
                      <div class="hint">Вес: ${escapeHtml(criterion.weight)}%</div>
                    </div>
                    <div class="scale" role="group" aria-label="${escapeHtml(criterion.name)}">
                      ${Array.from({ length: 11 }, (_, value) => {
                        const isSelected = selected === value;
                        return `<button class="score-btn ${isSelected ? "selected" : ""}" type="button"
                          data-object="${escapeHtml(objectName)}"
                          data-criterion="${escapeHtml(criterion.name)}"
                          data-value="${value}"
                          ${expert.voted ? "disabled" : ""}>${value}</button>`;
                      }).join("")}
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        `,
        )
        .join("")}
    </div>
    <div class="card between">
      <div>
        <h2>Подтверждение</h2>
        <p class="small">${expert.voted ? "Оценки отправлены администратору." : "Отправка доступна после заполнения всех оценок."}</p>
      </div>
      <button id="confirmVotes" class="btn success" type="button" ${expert.voted || expert.missing_votes.length ? "disabled" : ""}>
        Подтвердить и отправить
      </button>
    </div>
  `;

  document.querySelectorAll(".score-btn").forEach((button) => {
    button.addEventListener("click", async () => {
      try {
        const payload = await api(`/api/sessions/${session.code}/votes`, {
          method: "POST",
          body: JSON.stringify({
            expert_id: expert.id,
            object: button.dataset.object,
            criterion: button.dataset.criterion,
            value: Number(button.dataset.value),
          }),
        });
        state.session = payload.session;
        updateVoteView();
      } catch (error) {
        showToast(error.message, "error");
      }
    });
  });

  document.querySelector("#confirmVotes")?.addEventListener("click", async () => {
    try {
      const payload = await api(`/api/sessions/${session.code}/confirm`, {
        method: "POST",
        body: JSON.stringify({ expert_id: expert.id }),
      });
      state.session = payload.session;
      updateVoteView();
      showToast("Оценки отправлены", "success");
    } catch (error) {
      showToast(error.message, "error");
    }
  });
}

async function renderResults() {
  const code = state.route.params.get("code");
  const token = state.route.params.get("admin_token") || localStorage.getItem(`admin:${code}`);
  if (!code || !token) {
    closeSocket();
    app.innerHTML = shell(`<section class="empty">Не найден код сессии или токен администратора.</section>`);
    return;
  }

  app.innerHTML = shell(
    `
      <section class="panel stack">
        <div id="resultsView" class="stack">
          <div class="empty">Загрузка результатов...</div>
        </div>
      </section>
    `,
    `<a class="btn secondary" href="#/admin?code=${code}&admin_token=${token}">Админ</a><a class="btn secondary" href="#/">Главная</a>`,
  );

  try {
    const payload = await api(
      `/api/sessions/${code}?role=admin&admin_token=${encodeURIComponent(token)}`,
    );
    state.session = payload;
    updateResultsView();
    connectSocket(code, "admin", { admin_token: token });
  } catch (error) {
    document.querySelector("#resultsView").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
  }
}

function updateResultsView() {
  const container = document.querySelector("#resultsView");
  const session = state.session;
  if (!container || !session) return;

  container.innerHTML = `
    <div class="between">
      <div>
        <h1>Результаты</h1>
        <p class="lead">${escapeHtml(session.title)}. Итоговый балл считается как сумма оценок по критериям с учетом веса.</p>
      </div>
      <span class="pill primary">Подтверждено: ${session.results.confirmed_experts}/${session.results.total_experts}</span>
    </div>
    <div class="card stack">
      <h2>Сводная таблица</h2>
      ${renderSummaryTable(session.results)}
    </div>
    <div class="card stack">
      <h2>Оценки экспертов</h2>
      ${renderExpertRowsTable(session.results, session.criteria)}
    </div>
  `;
}

function renderSummaryTable(results) {
  if (!results || !results.summary?.length) {
    return `<div class="empty">Пока нет данных для расчета.</div>`;
  }
  const criteria = Object.keys(results.summary[0].criteria || {});
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Объект</th>
            ${criteria.map((name) => `<th>${escapeHtml(name)}</th>`).join("")}
            <th>Итоговый балл</th>
          </tr>
        </thead>
        <tbody>
          ${results.summary
            .map(
              (row) => `
              <tr>
                <td><strong>${escapeHtml(row.object)}</strong></td>
                ${criteria.map((name) => `<td>${formatNumber(row.criteria[name])}</td>`).join("")}
                <td class="total-cell">${formatNumber(row.total)}</td>
              </tr>
            `,
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderExpertRowsTable(results, criteria) {
  if (!results || !results.expert_rows?.length) {
    return `<div class="empty">Эксперты еще не отправили оценки.</div>`;
  }
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Эксперт</th>
            <th>Статус</th>
            <th>Объект</th>
            ${criteria.map((criterion) => `<th>${escapeHtml(criterion.name)}</th>`).join("")}
            <th>Итоговый балл</th>
          </tr>
        </thead>
        <tbody>
          ${results.expert_rows
            .map(
              (row) => `
              <tr>
                <td><strong>${escapeHtml(row.expert)}</strong></td>
                <td><span class="pill ${row.confirmed ? "success" : "warning"}">${row.confirmed ? "Отправлено" : "В работе"}</span></td>
                <td>${escapeHtml(row.object)}</td>
                ${criteria.map((criterion) => `<td>${formatNumber(row.criteria[criterion.name])}</td>`).join("")}
                <td class="total-cell">${formatNumber(row.total)}</td>
              </tr>
            `,
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

function formatNumber(value) {
  if (value === null || value === undefined) return "—";
  return Number(value).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
}

async function navigate() {
  state.route = routeInfo();
  state.session = null;

  if (state.route.path === "/") return renderHome();
  if (state.route.path === "/create") return renderCreate();
  if (state.route.path === "/join") return renderJoin();
  if (state.route.path === "/admin") return renderAdmin();
  if (state.route.path === "/vote") return renderVote();
  if (state.route.path === "/results") return renderResults();

  closeSocket();
  app.innerHTML = shell(`<section class="empty">Страница не найдена.</section>`);
}

window.addEventListener("hashchange", navigate);
window.addEventListener("DOMContentLoaded", navigate);
