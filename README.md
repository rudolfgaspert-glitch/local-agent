# Local Agent

Локальный агент-помощник для Windows с окном чата. Работает с любой языковой моделью через OpenAI-совместимый API (`/v1/chat/completions`: llama.cpp server, Ollama, LM Studio и т. п.). Читает и пишет файлы, запускает команды PowerShell, ищет по коду, по желанию работает с серверами по SSH. Внутри ничего ставить не нужно: это один exe (Node.js внутри).

Руководство пользователя: [GUIDE.md](GUIDE.md)

## Установка

1. Скачайте `LocalAgent-Setup.exe` из раздела **Releases** этого репозитория и запустите (права администратора не нужны). Программа ставится в `%LOCALAPPDATA%\Programs\LocalAgent`.
2. Файл не подписан, поэтому Windows SmartScreen может показать предупреждение: «Подробнее» -> «Выполнить в любом случае».
3. При первом запуске откроются Настройки: введите адрес вашего LLM-сервера (например `http://адрес-сервера:порт`), нажмите «Проверить», выберите модель. Ключ API необязателен (нужен только если сервер его требует); он хранится зашифрованным для вашей учётной записи Windows.

## Возможности

- Окно чата, потоковый ответ, карточки инструментов, список сохранённых чатов.
- Режимы прав: «Спрашивать всё», «Безопасное — само» (по умолчанию), «Полный доступ».
- Инструменты: чтение/запись/правка файлов, PowerShell, поиск, фоновые задачи, план задачи, вопросы пользователю, заметки между чатами, SSH (по желанию).
- Интерфейс на 10 языках (ru, en, de, zh, es, pt, it, fr, hi, ja).
- Дежурство (с 1.3.0): фоновые замеры по WATCH.md, оповещения на телефон и в ntfy.
- Два коллеги (с 1.3.0): логик и инженер на любых подключениях работают над задачей по этапам.
- Только локальный сервер `127.0.0.1:8777`, без внешних зависимостей в рантайме.

## Данные

| Что | Где |
|-----|-----|
| Настройки | `%LOCALAPPDATA%\local-agent\settings.json` |
| Ключ API | `%LOCALAPPDATA%\local-agent\api.key` (DPAPI) |
| Чаты, память, логи | `%LOCALAPPDATA%\local-agent\` |

Переменные окружения (необязательно): `LOCAL_AGENT_URL`, `LOCAL_AGENT_MODEL`, `LOCAL_AGENT_API_KEY`.

## Сборка из исходников

Нужны Node.js 26+ и Windows.

```powershell
npm ci
npm run build          # dist\<профиль>\local-agent.exe и LocalAgent-Setup.exe
```

Профиль — json в `profiles/`. `profiles/github.json` — общая сборка (адрес модели пустой, SSH-хостов нет). Свой профиль: скопируйте `profiles/example.local.json.txt` в `profiles/<имя>.local.json` (не попадает в репозиторий) и соберите `node build.mjs --profile <имя>`. Dev-запуск: `node src/gui.js`.

Необязательный центр памяти (внешний сервис долгосрочной памяти) выключен, пока не задан его адрес в файле `~/.local-agent/memcenter.json` (поле `base`) или в профиле (`memBase`, `memConfig`).

## Телефон и планшет (с версии 1.2.0)

Телефон, планшет или Mac с браузером работает только как просмотр и пульт: всё выполняется на ПК.

- Связь идёт через ваш собственный relay (папка `relay/`, Docker или `node relay/server.mjs`, см. `relay/README.md`). Relay нужно поставить за HTTPS (WebCrypto работает только по HTTPS), например `https://relay.example.com`.
- Настройка:
  1. Запустите relay с переменной `AGENT_TOKEN`.
  2. В программе: Настройки → Телефон: адрес relay, ключ relay, включите опцию.
  3. Нажмите «Подключить телефон» и отсканируйте QR-код камерой телефона.
  4. В меню Chrome выберите «Установить приложение» (Install app), в Safari — «На экран «Домой»» (Add to Home Screen).
- Шифрование сквозное: AES-256-GCM. Ключ находится только во фрагменте QR-ссылки; relay видит лишь метаданные.
- Секреты хранятся на ПК (DPAPI). В задачах используются по имени `{{secret:name}}`; на телефон и в модель в ходе телефонных задач не передаются, показываются как `***`.
- Задачи с телефона выполняются в ограниченном режиме «phone»: чтение и запись только в рабочей папке для телефона, короткий список команд только для чтения; всё остальное требует подтверждения на ПК. Опасные команды с телефона подтвердить нельзя.
- Задачи попадают только в чат «📱 Телефон» или в новый чат. Если агент занят, запросы ставятся в очередь.
- Нативного APK нет: приложение собирает сам Chrome при установке.

## Внимание бригадира (с версии 1.2.1)

Переключатель в шапке чата, для каждого чата отдельно: Обычно / Усиленное / Непрерывное.

- Работает только для подключений, отмеченных флажком «Местная модель (без расходов)» в Настройки → Подключения.
- Когда работа завершена, бригадир сам запускает круги проверки: результаты исполнителей, тесты, логи, код, безопасность, дизайн, документация.
- Мелкие правки (ошибки в коде, отступы, опечатки; до 30 строк, только существующие файлы, не тесты, не конфиги, не ключи, не .ssh и не AppData) он вносит сам: копия в `.la-review-backup`, проверка через `node --check` и `node --test`.
- Всё крупнее и все остальные действия уходят в «На утро» на решение владельца.
- Непрерывный режим останавливается после 2 пустых кругов, 120 минут или 20 кругов (настраивается в Настройки → Агент).
- Сообщение владельца, «Стоп» или задача с телефона прерывают работу.
- Плановые проверки исполнителей больше не показываются в чате; готовые отчёты исполнителей выводятся одной свёрнутой строкой.

## Окно: чаты и работа (с версии 1.2.2)

- Слева в окне только чаты; у каждого счётчики: ⚙ работают / ⚠ ждут вас / ✓ готово сегодня.
- Справа панель «Работа» с вкладками Исполнители / Задачи / На утро для текущего чата. Панель сворачивается; в узком окне открывается поверх чата.
- Завершённые исполнители в 00:00 переходят в «Архив». Завершённые задачи скрываются через 1 час.
- Фоновые задачи принадлежат чату, который их запустил, и имеют короткое название.
- 🔔 в шапке показывает всё, что ждёт владельца, по всем чатам.
- Точки состояния: синяя пульсирующая — работает; оранжевая — ждёт вас; серая ✓ — готово; красная — ошибка.

## 1.2.3

- Более безопасные проверки команд в режиме «safe»: изменяющие команды больше не проходят как «безопасные».

## Дежурство (с версии 1.3.0)

Режим «Непрерывное (дежурство)»: агент по расписанию снимает замеры, описанные в файле `WATCH.md`, только читает и сообщает вам, когда состояние меняется. Сам ничего не чинит: всё, что требует действий, уходит в «На утро» на ваше решение.

**Как включить**

1. Подключение чата должно быть отмечено флажком «Местная модель (без расходов)» (Настройки → Подключения), чат не должен быть телефонным. В программе может быть только один чат дежурства.
2. В шапке чата переключите уровень внимания на «Непрерывное (дежурство)». Папка чата становится папкой дежурства.
3. Если в папке нет `WATCH.md`, программа создаст его из шаблона и откроет на правку. Пока в файле есть первая строка `<!-- шаблон -->`, дежурство ждёт. Впишите свои замеры, удалите эту строку и сохраните файл.
4. Остановить: смените уровень на любой другой или нажмите «Остановить дежурство» (вкладка «Дежурство»). «Стоп» останавливает только текущий ход, не само дежурство. Пауза и «Проверить сейчас» тоже во вкладке «Дежурство».

**Формат `WATCH.md`.** Замеры — таблица в блоке `checks`: `id | вид | цель | норма | важность`. Виды: `ping`, `port` (цель `хост:порт`), `http` (адрес `http(s)://…`), `ssh` и `ps` (цель `хост :: команда`). Важность: `crit` или `warn`. Пример из шаблона:

```checks
id          | вид   | цель                                   | норма                       | важность
router      | ping  | 192.168.1.1                            | потери 0, ≤50 мс            | crit
nas-web     | port  | 192.168.1.10:443                       | открыт                      | warn
panel       | http  | http://192.168.1.20:8080               | 200, ≤3000 мс               | warn
server-zfs  | ssh   | server1 :: zpool status -x             | содержит "all pools are healthy" | crit
```

Нормы: `открыт`, `потери N`, `≤N мс`, код ответа (`200`), `код выхода N`, `число строк ≤ N`, `содержит "…"`, `не содержит "…"`; несколько условий через запятую. Ошибки разбора показываются во вкладке «Дежурство». Ниже можно добавить свободный текст для модели: раздел «Что смотреть глазами» (модель проверит это сама, только чтением) и «Не трогать / не тревожить».

**Что делает и чего не делает модель**

- Замеры `ping`, `port`, `http` программа снимает сама. Команды `ssh` и `ps` выполняются, только если они из безопасного (читающего) набора; остальные ждут вашего решения в разделе «Нужны разрешения» («Разрешить эту команду»).
- Модель получает `WATCH.md`, сводку состояния и результаты замеров (а не историю чата) и отчитывается инструментами `duty_report` (наблюдения), `duty_propose` (предложение в «На утро», с доказательством), `duty_fact` (долгий факт в память).
- Модель не меняет, не перезапускает и не пишет ничего на хостах.
- Замеры связаны с AD (id с `ad-`, команды `Get-AD*`, `repadmin`, `dcdiag`, `nltest`): подробности в уведомления не попадают, только «плохо / в порядке».

**Уведомления.** Только при смене состояния (с подтверждением несколькими замерами подряд), плюс ежедневная сводка (по умолчанию в 09:00). Каналы: телефон и ntfy (оба включены по умолчанию). Настройка ntfy: Настройки → Дежурство → «Адрес ntfy» (например `https://ntfy.sh`), «Тема ntfy (свой топик)» (например `your-topic`; тема работает как пароль, придумайте длинную), при необходимости «Токен ntfy (секрет)» и «Сохранить токен». Кнопка «Отправить пробное» проверяет связь. Ночью (по умолчанию 23:00-07:00) приходят только crit-тревоги. Есть лимит тревог в час.

**Ограничения и периоды.** Замеры идут каждые «Период тика» (по умолчанию 10 мин); модель при тихом состоянии и при открытой тревоге ходит по своим интервалам (настройки «Ход модели в тихом режиме» и «Ход модели при тревоге»). Когда окно модели заполнено (по умолчанию 70%) или кончился период (по умолчанию сутки), агент сохраняет журнал в папку `журнал-дежурства`, пишет сводку периода и открывает новый чат «Дежурство · <дата>»; открытые тревоги переходят в него. Если в настройках чата задан коллега-инженер с местным подключением, у дежурного появляется `ask_colleague` (подсказка коллеги, он ничего не выполняет).

## Два коллеги (с версии 1.3.0)

Вместо одной модели над задачей работают два «коллеги» без начальника: **Логик** (понять задачу, составить план, проверить результат) и **Инженер** (код, файлы, команды, SSH, экран). Это могут быть любые подключения: например, облачный API и местная модель.

**Как включить.** В шапке чата в списке «Коллега-инженер» выберите второе подключение (подключение самого чата — Логик). Пустой выбор — режим одной модели.

**Как идёт задача** (для ваших обычных сообщений в чате):

1. Каждый коллега коротко оценивает, насколько задача подходит ему; ведущим становится тот, кому она подходит заметно лучше, иначе выбор делается автоматически. Если инструменты не нужны обоим (простое сообщение), ведущий просто отвечает, этапов нет.
2. Изучение: оба одновременно изучают задачу, только читая (без изменений).
3. Обсуждение: ведущий предлагает план, второй соглашается или правит (до 2 обменов).
4. Выполнение: инженер выполняет план, права и подтверждения как обычно. Он может спросить коллегу через `ask_colleague`; логик только подсказывает.
5. Проверка: логик проверяет результат; инженер может возразить.
6. Доработка: до 2 кругов по списку замечаний, затем итоговый ответ (с пометкой, что осталось, если что-то не закрыто).

В ленте этапы подписаны: «[Логик · изучение]», «[Инженер · изучение]», «[План]», «[Логик · проверка]», «[Инженер · возражение]».

Расход: обычная задача — примерно 6–10 запросов к моделям вместо 1–3; с платными API это стоит денег.

## Прочее в 1.3.0

- Новые языки интерфейса: французский, хинди, японский (всего 10: ru, de, en, zh, es, pt, it, fr, hi, ja).
- «Выход» в трее теперь закрывает и окно программы.

## Контекст и передача (с версии 1.3.1)

- В окне видно, сколько контекста занято: «Контекст: Xk / Yk».
- Когда чат разросся, агент предлагает передать суть в новую сессию (handoff): краткая сводка уходит в свежий чат, старый остаётся как есть.

## Долгие задачи, значок, коллеги (с версии 1.3.1)

- Долгие задачи на несколько дней с дневной нормой: агент делает свою часть каждый день и продолжает на следующий.
- Новый белый значок программы; закрепление на панели задач теперь держится за нужным значком.
- Коллеги: простые задачи идут без лишних этапов, подтверждение «да» нужно только при РИСК в полном режиме.

## Дерево чатов и очередь (с версии 1.3.2)

- Продолжения чатов показываются деревом со сворачиванием.
- Сообщения, отправленные во время хода агента, встают в очередь («ждёт»); агент читает их между шагами.
- Окно само перезагружается, когда версия программы изменилась.

## Передача сессии (с версии 1.3.3)

- Передача в новый чат больше не теряется при перезапуске: свежий чат сохраняется сразу.
- Карточку передачи можно закрыть крестиком.

## English

Local Agent is a Windows desktop chat agent for any OpenAI-compatible LLM server (llama.cpp, Ollama, LM Studio, ...). It reads and edits files, runs PowerShell commands, searches code and can optionally use SSH.

- Download `LocalAgent-Setup.exe` from **Releases** and run it (no admin rights). The exe is unsigned, so SmartScreen may warn: "More info" -> "Run anyway".
- On first run the Settings dialog asks for your LLM server address (for example `http://your-server:port`); the API key is optional and stored DPAPI-encrypted.
- Build from source: `npm ci && npm run build` (Node.js 26+, Windows). Custom defaults: copy `profiles/example.local.json.txt` to `profiles/<name>.local.json`.

## Phone and tablet (since 1.2.0)

A phone, tablet or Mac browser is only a viewer and remote control; everything runs on the PC.

- Connection goes through your own relay (folder `relay/`, Docker or `node relay/server.mjs`, see `relay/README.md`) behind HTTPS (WebCrypto requires HTTPS), e.g. `https://relay.example.com`.
- Setup: start the relay with `AGENT_TOKEN` → Settings → Phone: relay address, relay key, enable → «Connect phone» → scan the QR code with the phone camera → Chrome menu «Install app» / Safari «Add to Home Screen».
- End-to-end encryption: AES-256-GCM. The key exists only in the QR code fragment; the relay sees metadata only.
- Secrets are stored on the PC (DPAPI) and used by name `{{secret:name}}`; they are never sent to the phone or to the model during phone turns (shown as `***`).
- Phone turns run in a restricted «phone» mode: reads and writes only in the phone-work folder, a short list of read-only commands; everything else needs approval on the PC. Dangerous commands cannot be approved from the phone.
- Tasks go only to the «📱 Phone» chat or a new chat; requests are queued when the agent is busy.
- No native APK: Chrome builds the app itself on «Install».

## Foreman attention (since 1.2.1)

A switch in the chat header, set per chat: Normal / Enhanced / Continuous.

- Works only for connections marked «Local model (no cost)» in Settings → Connections.
- After the work is done, the foreman runs review rounds by itself: workers' results, tests, logs, code, security, design, docs.
- Small fixes (code bugs, indentation, typos; up to 30 lines, existing files only, not tests, configs, keys, `.ssh` or AppData) it makes itself, with a backup in `.la-review-backup`, and checks them with `node --check` / `node --test`.
- Everything bigger and every other action goes to «Morning» for the owner's decision.
- Continuous mode stops after 2 empty rounds, 120 min or 20 rounds (configurable in Settings → Agent).
- An owner message, Stop or a phone task interrupts it.
- Scheduled worker checks are no longer shown in the chat; finished worker reports are one collapsed line.

## Window: chats and work (since 1.2.2)

- The left column shows only chats, each with counters: ⚙ working / ⚠ waiting for you / ✓ done today.
- The right panel «Work» has tabs Workers / Jobs / Morning for the current chat. It is collapsible; in a narrow window it opens as an overlay.
- Finished workers move to «Archive» at 00:00. Finished jobs hide after 1 hour.
- Background jobs belong to the chat that started them and have a short title.
- 🔔 in the header lists everything waiting for the owner across chats.
- State dots: blue pulsing — working, orange — waiting, grey ✓ — done, red — error.

## 1.2.3

- Safer command checks in «safe» mode: state-changing commands no longer pass as «safe».

## Duty mode (since 1.3.0)

Level «Непрерывное (дежурство)» (Continuous / duty): on a schedule the agent runs the checks listed in `WATCH.md`, only reads, and tells you when a state changes. It fixes nothing itself: anything that needs action goes to «Morning» for your decision.

**How to enable**

1. The chat connection must be marked «Local model (no cost)» (Settings → Connections), and the chat must not be a phone chat. Only one duty chat is allowed in the program.
2. In the chat header switch the attention level to the duty level. The chat folder becomes the duty folder.
3. If the folder has no `WATCH.md`, the program creates it from a template and opens it for editing. While the first line `<!-- шаблон -->` is present, duty waits. Fill in your checks, delete that line, save.
4. To stop: switch the level to any other one or press «Stop duty» («Остановить дежурство», tab «Duty»). The chat «Stop» stops only the current turn, not duty. Pause and «Check now» are in the same tab.

**`WATCH.md` format.** Checks are a table in a `checks` block: `id | kind | target | norm | severity`. Kinds: `ping`, `port` (target `host:port`), `http` (`http(s)://…` URL), `ssh` and `ps` (target `host :: command`). Severity: `crit` or `warn`. Example from the template (the norm keywords are in Russian, as the parser expects: «потери» = loss, «открыт» = open, «содержит» = contains):

```checks
id          | вид   | цель                                   | норма                       | важность
router      | ping  | 192.168.1.1                            | потери 0, ≤50 мс            | crit
nas-web     | port  | 192.168.1.10:443                       | открыт                      | warn
panel       | http  | http://192.168.1.20:8080               | 200, ≤3000 мс               | warn
server-zfs  | ssh   | server1 :: zpool status -x             | содержит "all pools are healthy" | crit
```

Norms: `открыт` (open), `потери N` (loss), `≤N мс` (ms), a response code (`200`), `код выхода N` (exit code), `число строк ≤ N` (line count), `содержит "…"` / `не содержит "…"` (contains / does not contain); several conditions separated by commas. Parse errors are shown in the «Duty» tab. Below the table you can add free text for the model: «Что смотреть глазами» (things to look at; the model checks them itself, read-only) and «Не трогать / не тревожить» (do not touch / do not alert).

**What the model does and does not do**

- `ping`, `port`, `http` checks are run by the program. `ssh` and `ps` commands run only if they belong to the safe (read-only) set; others wait for your decision under «Нужны разрешения» (Permissions needed → «Разрешить эту команду»).
- The model gets `WATCH.md`, a state summary and the check results (not the chat history) and reports with `duty_report` (observations), `duty_propose` (a proposal for «Morning», with evidence) and `duty_fact` (a long-lived fact into memory).
- The model does not change, restart or write anything on hosts.
- AD-related checks (id starting with `ad-`, commands `Get-AD*`, `repadmin`, `dcdiag`, `nltest`): details are kept out of notifications, only «bad / ok» is sent.

**Alerts.** Only on a state change (confirmed by several consecutive checks), plus a daily digest (09:00 by default). Channels: phone and ntfy (both on by default). ntfy setup: Settings → Duty → «ntfy address» (e.g. `https://ntfy.sh`), «ntfy topic» (e.g. `your-topic`; the topic works like a password, pick a long one), optionally «ntfy token (secret)» and «Save token». «Send test» checks the link. At night (23:00-07:00 by default) only crit alerts are sent. There is an alerts-per-hour limit.

**Limits and periods.** Checks run every «tick period» (10 min by default); the model takes its turns on its own intervals when quiet and when an alert is open (settings «Model turn in quiet mode» and «Model turn on alert»). When the model window is full (70% by default) or the period ends (one day by default), the agent saves the log to the `журнал-дежурства` folder, writes a period summary and opens a new chat «Дежурство · <date>»; open alerts carry over. If a colleague engineer with a local connection is set for the chat, the duty model gets `ask_colleague` (a hint from the colleague, who executes nothing).

## Two colleagues (since 1.3.0)

Instead of one model, two «colleagues» with no boss work on the task: **Logic** (understand the task, plan, review the result) and **Engineer** (code, files, commands, SSH, screen). They can be any connections, e.g. a cloud API and a local model.

**How to enable.** In the chat header pick the second connection in the «Colleague engineer» list («Коллега-инженер»); the chat's own connection is the Logic colleague. Empty means single-model mode.

**How a task runs** (for your ordinary chat messages):

1. Each colleague briefly rates how well the task fits them; the better fit leads, otherwise the leader is chosen automatically. If neither needs tools (a simple message), the leader just answers, no stages.
2. Study: both study the task at the same time, read-only.
3. Discussion: the leader proposes a plan, the other agrees or amends (up to 2 exchanges).
4. Execution: the engineer carries out the plan, with the usual permissions and confirmations. They may ask the colleague via `ask_colleague`; the logic colleague only advises.
5. Review: the logic colleague checks the result; the engineer may object.
6. Rework: up to 2 rounds on the list of remarks, then the final answer (noting what is left, if anything).

Stages are labelled in the chat: «[Логик · изучение]», «[Инженер · изучение]», «[План]», «[Логик · проверка]», «[Инженер · возражение]».

Cost: an ordinary task takes roughly 6-10 model requests instead of 1-3; with paid APIs that costs money.

## Other changes in 1.3.0

- New interface languages: French, Hindi, Japanese (10 in total: ru, de, en, zh, es, pt, it, fr, hi, ja).
- Tray «Quit» now closes the window too.

## Context and handoff (since 1.3.1)

- The window shows how much context is used: "Context: Xk / Yk".
- When a chat grows large, the agent offers a handoff: a short summary goes into a fresh session, the old chat stays untouched.

## Long tasks, icon, colleagues (since 1.3.1)

- Long tasks over several days with a daily norm: the agent does its share each day and continues the next.
- New white app icon; taskbar pinning now sticks to the right icon.
- Colleagues: simple tasks skip extra stages; the "yes" gate is only needed for RISK in full mode.

## Chat tree and queue (since 1.3.2)

- Chat continuations are shown as a tree with folding.
- Messages sent during a turn queue as "waiting"; the agent reads them between steps.
- The window reloads itself when the program version changes.

## Session handoff (since 1.3.3)

- A handoff to a new chat is no longer lost on restart: the fresh chat is saved at once.
- The handoff card can be closed with ×.

## Лицензия / License

MIT, см. [LICENSE](LICENSE).
